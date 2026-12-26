// SPDX-License-Identifier: MIT
// TIN-5385: the exact fields each action uses. A field that an action did not
// use was dropped and the call answered OK, so key_tap {key: "r", keys: ["cmd"]}
// pressed a plain r. The tool layer and both executors refuse such a call by
// name with this one table. A new field goes in the schema and in this table.

const point = ['x', 'y'];
const target = ['app', 'window'];
const box = [...point, 'width', 'height'];
const TIMING = ['max_dimension', 'cursor_crop_radius', 'click_hold_ms', 'double_click_gap_ms', 'hover_settle_ms',
  'drag_position_ms', 'drag_press_ms', 'drag_step_ms', 'drag_settle_ms', 'drag_pixels_per_step', 'drag_min_steps',
  'scroll_press_ms', 'scroll_tick_ms', 'key_hold_ms', 'combo_mod_ms', 'type_key_ms', 'type_inter_key_ms',
  'type_shift_ms', 'paste_settle_ms', 'paste_restore_ms'];

/** Every action of vnc_command and action_queue with the fields it uses. */
export const ACTION_FIELDS = new Map(Object.entries({
  screenshot: ['format'], cursor_crop: [], diff_check: ['regions', 'ignore'], set_baseline: [],
  zoom: [...box, 'max_dimension'], wait_for_stable: ['stable_ms', 'timeout_ms', 'regions', 'ignore'],
  mouse_click: [...point, 'button', 'modifiers', ...target],
  mouse_double_click: [...point, 'button', ...target], triple_click: [...point, 'button', ...target],
  mouse_move: [...point, ...target], hover: [...point, ...target], nudge: ['dx', 'dy'],
  mouse_drag: [...point, 'toX', 'toY', 'fine_dx', 'fine_dy', 'button', 'modifiers', ...target],
  scroll: [...point, 'direction', 'amount', ...target],
  mouse_down: [...point, 'button'], mouse_up: [...point, 'button'],
  key_tap: ['key', ...target], key_combo: ['key', 'keys', ...target], hold_key: ['key', 'duration_ms'],
  key_type: ['text', ...target], paste: ['text'], type_secret: ['ref', ...point],
  clipboard_read: [], detect_elements: [], cursor_position: [],
  ax_snapshot: ['depth', 'focused_app', 'menu_extras', 'root', 'max_nodes'],
  click_element: ['ref'], focus_element: ['ref'], show_menu_element: ['ref'], activate_app: ['app'],
  set_element_value: ['ref', 'value', 'app'], step_element: ['ref', 'steps', 'app'],
  enter_element_value: ['ref', 'value', 'app'],
  configure: ['reset', ...TIMING], get_timing: [], wait: ['ms'], health: [], shutdown: [],
}).map(([action, fields]) => [action, new Set(fields)]));

// Fields only the broker and the native executor add. They are never published.
// The executor strips these from a caller. The broker alone resolves a
// type_secret ref to its `secret`.
const PRIVATE_FIELDS = new Set(['deadline_ms', 'unmappable', 'hold_scope']);
const RESET_ONLY = new Set(['reset']);
const KEY_ACTIONS = new Set(['key_tap', 'key_combo', 'hold_key', 'key_type', 'paste']);
const KEY_FIELDS = new Set(['key', 'keys', 'modifiers', 'text']);
export const MODIFIER_KEYS = new Set(['shift', 'lshift', 'rshift', 'ctrl', 'control', 'rctrl', 'alt', 'option', 'opt',
  'ralt', 'cmd', 'command', 'meta', 'super', 'rcmd']);

// An absent or empty value asks for nothing, so nothing is dropped.
export const empty = value => value === undefined || value === null || value === '' ||
  (Array.isArray(value) && !value.length);
export const quoted = names => names.map(name => JSON.stringify(name)).join(', ');

// The right way to send what the first dropped field asked for.
function advice(action, [field]) {
  if (action === 'type_secret' && field === 'text') return '. type_secret takes a ref, never text';
  if (KEY_FIELDS.has(field)) {
    if (KEY_ACTIONS.has(action)) return '. Send a modified key as key_combo, for example keys ["cmd", "s"]';
    if (ACTION_FIELDS.get(action).has('x')) return '. Held keys go in modifiers, only on mouse_click and mouse_drag';
  }
  const users = [...ACTION_FIELDS.keys()].filter(name => ACTION_FIELDS.get(name).has(field));
  return users.length && users.length < 3 ? `. It is a field of ${users.join(' and ')}` : '';
}

/** The key names of a key_combo in press order. The last one is the key. */
export function comboKeys(action) {
  if (!empty(action.keys)) return Array.isArray(action.keys) ? action.keys : [];
  if (typeof action.key !== 'string') return [];
  return action.key.length > 1 ? action.key.split('+').map(part => part.trim()) : [action.key];
}

/** Why this action would drop a field it carries, or undefined. `internal`
 * is an executor's own call, which may carry private fields. Values are never
 * in the message. */
export function fieldRefusal(action, { internal = false } = {}) {
  const used = action?.action === 'configure' && action.reset === true ? RESET_ONLY : ACTION_FIELDS.get(action?.action);
  // An action with no row is the executor's own, for example release_holds.
  if (!used) return undefined;
  const dropped = Object.keys(action).filter(name => name !== 'action' && !used.has(name) && !empty(action[name]) &&
    !(internal && (PRIVATE_FIELDS.has(name) || (name === 'secret' && action.action === 'type_secret'))));
  if (dropped.length) {
    return used === RESET_ONLY ? `Nothing was sent. configure with reset does not use field ${quoted(dropped)}`
      : `Nothing was sent. ${action.action} does not use field ${quoted(dropped)}${advice(action.action, dropped)}`;
  }
  // The Host took keys and the VNC controller took key, even an empty one. A
  // caller past the MCP server can send a `key` of any type, so any type counts.
  if (action.action === 'key_combo' && action.key !== undefined && action.key !== null && !empty(action.keys)) {
    return 'Nothing was sent. key_combo takes field "key" or field "keys", never both';
  }
  return undefined;
}

/** A key before the last one of a combo is held. If it is not a modifier, the
 * VNC controller presses it alone first and the Host refuses the combo. */
export function comboOrderRefusal(action) {
  if (action?.action !== 'key_combo') return undefined;
  if (comboKeys(action).slice(0, -1).every(name => MODIFIER_KEYS.has(String(name).toLowerCase()))) return undefined;
  const field = empty(action.keys) ? 'key' : 'keys';
  return `Nothing was sent. key_combo field "${field}" must name modifiers first and one key last`;
}
