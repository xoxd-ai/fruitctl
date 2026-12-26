// SPDX-License-Identifier: MIT
// Computer-use alias layer. Agents trained on the Anthropic `computer` tool or
// the OpenAI `computer_call` action shapes can drive Fruitctl without learning
// `vnc_command`. Every alias call is translated into ordinary Fruitctl actions
// and executed as one bounded batch through the same session, deadline,
// ownership and D7 labelling as `action_queue`; it is not a second input path.
//
// A translation never invents behaviour the backend lacks. Each Fruitctl
// action a plan needs must be supported: the shipped baseline when capability
// metadata is unknown, otherwise exactly the advertised list. Anything else is
// refused before input with a typed `unsupported_action` error naming the alias
// action, so newer backend methods (hold_key, triple_click, zoom, ...) light up
// here as soon as a backend advertises them, with no alias change.

import { z } from 'zod';
import { unknownField } from './index.js';
import { empty, quoted } from '../lib/mcp/action-fields.js';
import { MODIFIER_CLICK_REQUIRES } from '../lib/mcp/capabilities.js';

export const COMPUTER_TOOL_NAME = 'computer';

// Fruitctl methods every backend shipped before capability metadata. An older
// backend without capability metadata is assumed to support only these; newer
// vnc_command methods (triple_click, hold_key, ...) must be advertised.
export const BASELINE_ACTIONS = Object.freeze(new Set([
  'screenshot', 'cursor_crop', 'diff_check', 'set_baseline',
  'mouse_click', 'mouse_double_click', 'mouse_move', 'hover', 'nudge',
  'mouse_drag', 'scroll', 'key_tap', 'key_combo', 'key_type', 'paste',
  'detect_elements', 'configure', 'get_timing', 'wait', 'health', 'shutdown',
]));

// Same bound as action_queue: one alias call stays a short, deadline-bounded batch.
export const MAX_ALIAS_STEPS = 20;
const MAX_COORDINATE = 0x7fffffff;
// OpenAI scroll deltas are pixels; Fruitctl scrolls in wheel ticks.
export const SCROLL_PIXELS_PER_TICK = 100;

export const ANTHROPIC_ACTIONS = Object.freeze([
  'screenshot', 'left_click', 'right_click', 'middle_click', 'double_click', 'triple_click',
  'mouse_move', 'left_click_drag', 'left_mouse_down', 'left_mouse_up', 'key', 'hold_key',
  'type', 'scroll', 'cursor_position', 'zoom', 'wait',
]);
export const OPENAI_ACTIONS = Object.freeze([
  'click', 'double_click', 'drag', 'keypress', 'type', 'scroll', 'move', 'screenshot', 'wait',
]);

export class ComputerAliasError extends Error {
  constructor(code, action, message) {
    super(message);
    this.code = code;
    this.action = action;
  }
}

const unsupported = (action, message) => new ComputerAliasError('unsupported_action', action,
  `Unsupported computer action ${action}: ${message}`);
const invalid = (action, message) => new ComputerAliasError('invalid_arguments', action,
  `Invalid arguments for computer action ${action}: ${message}`);

// ── Keys ────────────────────────────────────────────────────────────────────
// xdotool (Anthropic) and DOM-style (OpenAI) names → names KeySymbols.swift
// resolves. Modifiers keep their literal meaning: ctrl is Control, not Command;
// super/meta/win/cmd are Command, matching namedKeyToKeysym.
const KEY_NAMES = new Map(Object.entries({
  ctrl: 'ctrl', control: 'ctrl', control_l: 'ctrl', ctrl_l: 'ctrl', control_r: 'rctrl', ctrl_r: 'rctrl',
  shift: 'shift', shift_l: 'shift', shift_r: 'rshift',
  alt: 'alt', alt_l: 'alt', option: 'alt', opt: 'alt', alt_r: 'ralt', option_r: 'ralt',
  super: 'cmd', super_l: 'cmd', meta: 'cmd', meta_l: 'cmd', cmd: 'cmd', command: 'cmd',
  win: 'cmd', windows: 'cmd', os: 'cmd', super_r: 'rcmd', meta_r: 'rcmd', cmd_r: 'rcmd',
  return: 'return', enter: 'return', kp_enter: 'return', ret: 'return',
  escape: 'escape', esc: 'escape', tab: 'tab', space: 'space', spacebar: 'space',
  backspace: 'backspace', back_space: 'backspace', delete: 'delete', del: 'delete',
  insert: 'insert', ins: 'insert', home: 'home', end: 'end',
  page_up: 'pageup', pageup: 'pageup', prior: 'pageup', pgup: 'pageup',
  page_down: 'pagedown', pagedown: 'pagedown', next: 'pagedown', pgdn: 'pagedown',
  up: 'up', down: 'down', left: 'left', right: 'right',
  arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right',
  caps_lock: 'capslock', capslock: 'capslock', num_lock: 'numlock', numlock: 'numlock',
  scroll_lock: 'scrolllock', scrolllock: 'scrolllock', print: 'printscreen',
  printscreen: 'printscreen', pause: 'pause', break: 'pause', menu: 'menu', contextmenu: 'menu',
  // xdotool keysym names for punctuation resolve to their single characters.
  minus: '-', plus: '+', equal: '=', comma: ',', period: '.', slash: '/', backslash: '\\',
  semicolon: ';', colon: ':', apostrophe: "'", quotedbl: '"', grave: '`', asciitilde: '~',
  bracketleft: '[', bracketright: ']', braceleft: '{', braceright: '}', parenleft: '(',
  parenright: ')', less: '<', greater: '>', question: '?', exclam: '!', at: '@',
  numbersign: '#', dollar: '$', percent: '%', asciicircum: '^', ampersand: '&',
  asterisk: '*', underscore: '_', bar: '|',
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, `f${i + 1}`])),
}));

/** Translate one key name to Fruitctl key syntax, or throw unsupported_key. */
export function translateKey(name, action) {
  if (typeof name !== 'string' || !name.length) throw invalid(action, 'empty key name');
  const mapped = KEY_NAMES.get(name.toLowerCase());
  if (mapped) return mapped;
  // A single printable scalar resolves directly. Letters are lowercased so a
  // chord such as ["CTRL","A"] sends a plain a; use `type` for case-sensitive text.
  if ([...name].length === 1 && name.codePointAt(0) >= 0x20 && name.codePointAt(0) !== 0x7f) {
    return /^[A-Z]$/.test(name) ? name.toLowerCase() : name;
  }
  throw new ComputerAliasError('unsupported_key', action, `Unsupported key for computer action ${action}: ${name}`);
}

// "ctrl+shift+t" → ["ctrl","shift","t"]; a trailing "++" means the plus key.
function chordKeys(chord, action) {
  if (/[^+]\+$/.test(chord)) throw invalid(action, `malformed chord ${chord}`);
  const parts = chord.split(/\+(?=.)/);
  if (parts.length > 16 || parts.some(part => !part.length)) throw invalid(action, `malformed chord ${chord}`);
  return parts.map(part => translateKey(part, action));
}

function chordStep(keys) {
  return keys.length === 1 ? { action: 'key_tap', key: keys[0] } : { action: 'key_combo', keys };
}

// ── Argument checks ──────────────────────────────────────────────────────────

function coordinateValue(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_COORDINATE;
}

function point(value, action, field) {
  if (!Array.isArray(value) || value.length !== 2 || !value.every(coordinateValue)) {
    throw invalid(action, `${field} must be [x, y] non-negative integers`);
  }
  return { x: value[0], y: value[1] };
}

function xy(input, action) {
  if (!coordinateValue(input.x) || !coordinateValue(input.y)) {
    throw invalid(action, 'x and y must be non-negative integers');
  }
  return { x: input.x, y: input.y };
}

function text(value, action, field = 'text') {
  if (typeof value !== 'string' || !value.length) throw invalid(action, `${field} is required`);
  return value;
}

function secondsToMs(value, action, { min = 50 } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(action, 'duration must be a number of seconds');
  const ms = Math.round(value * 1000);
  if (ms < min || ms > 10000) throw invalid(action, 'duration must be between 0.05 and 10 seconds');
  return ms;
}

// Anthropic click modifiers ("shift", "ctrl+shift") map onto mouse_click's
// native `modifiers`, which the controller holds around the click and releases
// in the same call (#101). They shipped with hold_key in that input-parity
// controller; an older controller ignores the field and would click unmodified,
// so a modifier click also requires hold_key to be advertised. Double/triple
// clicks, scrolls and moves with modifiers are refused rather than emulated.
const MODIFIER_KEYS = new Set(['shift', 'rshift', 'ctrl', 'rctrl', 'alt', 'ralt', 'cmd', 'rcmd']);
// A drag holds Shift only, and only on the Host input route (#180). The Host
// presses it before the button, lifts it after and lifts it first on a stop.
// Only that route advertises activate_app. An older raw controller ignores the
// field and would drag unmodified.
const DRAG_MODIFIER_KEYS = new Set(['shift', 'rshift']);
export const MODIFIER_DRAG_REQUIRES = 'activate_app';

function namedModifiers(value, action) {
  const keys = chordKeys(text(value, action, 'text (modifiers)'), action);
  if (!keys.every(key => MODIFIER_KEYS.has(key))) {
    throw invalid(action, `modifiers must be shift, ctrl, alt or cmd keys, not ${value}`);
  }
  if (new Set(keys).size !== keys.length) throw invalid(action, `modifiers must name distinct keys: ${value}`);
  return keys;
}

function withoutModifiers(steps, modifiers, action) {
  if (modifiers === undefined || modifiers === '') return steps;
  throw modifierRefusal(action, 'text holds modifiers only for a single left, right or middle click, ' +
    'and shift for left_click_drag');
}

function modifierRefusal(action, message) {
  const error = unsupported(`${action} with modifiers`, `Nothing was sent. ${message}`);
  error.action = action;
  return error;
}

function dragModifiers(value, action) {
  const keys = namedModifiers(value, action);
  if (!keys.every(key => DRAG_MODIFIER_KEYS.has(key))) {
    throw modifierRefusal(action, `A drag holds only shift, not ${value}`);
  }
  return keys;
}

// ── Anthropic computer tool ──────────────────────────────────────────────────

// app and window go beside any action of either shape (see inputTarget).
const TARGET_FIELDS = ['action', 'app', 'window'];
const CLICK_FIELDS = ['coordinate', 'text'];
// The fields each action takes beside those (TIN-5385). Any other field was
// dropped and the call answered OK, so type {text, coordinate} typed at whatever
// had focus. `text` on a double click, triple click, move or scroll asks for a
// modifier, and withoutModifiers refuses it. left_mouse_down and left_mouse_up
// are always refused, so they have no row.
const ANTHROPIC_FIELDS = new Map(Object.entries({
  screenshot: [], left_click: CLICK_FIELDS, right_click: CLICK_FIELDS, middle_click: CLICK_FIELDS,
  double_click: CLICK_FIELDS, triple_click: CLICK_FIELDS, mouse_move: CLICK_FIELDS,
  left_click_drag: ['start_coordinate', 'coordinate', 'text'], key: ['text'], hold_key: ['text', 'duration'],
  type: ['text'], scroll: ['coordinate', 'scroll_direction', 'scroll_amount', 'text'], cursor_position: [],
  zoom: ['region'], wait: ['duration'],
}));

// The fields of a call that nothing would read. An empty one asks for nothing.
const unusedFields = (input, fields) => Object.keys(input)
  .filter(name => !TARGET_FIELDS.includes(name) && !fields.includes(name) && !empty(input[name]));

function checkAnthropicFields(input) {
  const { action } = input;
  const fields = ANTHROPIC_FIELDS.get(action);
  if (!fields) return; // anthropicSteps refuses the action itself.
  const unused = unusedFields(input, fields);
  if (unused.length) throw invalid(action, `Nothing was sent. ${action} does not use field ${quoted(unused)}`);
}

function anthropicSteps(input) {
  const action = input.action;
  checkAnthropicFields(input);
  const at = () => point(input.coordinate, action, 'coordinate');
  switch (action) {
    case 'screenshot': return [{ action: 'screenshot' }];
    case 'left_click': case 'right_click': case 'middle_click': {
      const click = { action: 'mouse_click', ...at(), button: action.split('_')[0] };
      if (input.text === undefined || input.text === '') return [click];
      return [{ ...click, modifiers: namedModifiers(input.text, action) }];
    }
    case 'double_click': return withoutModifiers([{ action: 'mouse_double_click', ...at() }], input.text, action);
    case 'triple_click': return withoutModifiers([{ action: 'triple_click', ...at() }], input.text, action);
    case 'mouse_move': return withoutModifiers([{ action: 'mouse_move', ...at() }], input.text, action);
    case 'left_click_drag': {
      if (input.start_coordinate === undefined) throw invalid(action, 'start_coordinate is required');
      const from = point(input.start_coordinate, action, 'start_coordinate');
      const to = at();
      const drag = { action: 'mouse_drag', x: from.x, y: from.y, toX: to.x, toY: to.y };
      if (input.text === undefined || input.text === '') return [drag];
      return [{ ...drag, modifiers: dragModifiers(input.text, action) }];
    }
    case 'left_mouse_down': case 'left_mouse_up':
      // D27: a mouse hold lives within one batch and is force-released at its
      // end, so a press cannot wait for a later tool call to release it.
      throw unsupported(action, 'a mouse hold cannot span tool calls; use left_click_drag');
    case 'key': {
      const chords = text(input.text, action).trim().split(/\s+/);
      if (chords.length > MAX_ALIAS_STEPS) throw invalid(action, `at most ${MAX_ALIAS_STEPS} chords`);
      return chords.map(chord => chordStep(chordKeys(chord, action)));
    }
    case 'hold_key': {
      // Native hold_key presses one key for duration_ms and releases it before
      // the call returns; a chord would need held keys that never cross calls.
      const keys = chordKeys(text(input.text, action), action);
      const duration_ms = secondsToMs(input.duration, action);
      if (keys.length !== 1) throw unsupported(action, 'hold_key holds exactly one key; send a chord with key');
      return [{ action: 'hold_key', key: keys[0], duration_ms }];
    }
    case 'type': return [{ action: 'key_type', text: text(input.text, action) }];
    case 'scroll': {
      const direction = input.scroll_direction;
      if (!['up', 'down', 'left', 'right'].includes(direction)) {
        throw invalid(action, 'scroll_direction must be up, down, left or right');
      }
      const amount = input.scroll_amount ?? 3;
      if (!Number.isInteger(amount) || amount < 1 || amount > 20) {
        throw invalid(action, 'scroll_amount must be an integer from 1 to 20');
      }
      return withoutModifiers([{ action: 'scroll', ...at(), direction, amount }], input.text, action);
    }
    case 'cursor_position': return [{ action: 'cursor_position' }];
    case 'zoom': {
      const region = input.region;
      if (!Array.isArray(region) || region.length !== 4 || !region.every(coordinateValue) ||
          region[2] <= region[0] || region[3] <= region[1]) {
        throw invalid(action, 'region must be [x0, y0, x1, y1] with x1 > x0 and y1 > y0');
      }
      // Zoom must be a fresh capture of the region; it is never a crop of an
      // earlier screenshot, so only a backend zoom method can serve it.
      // The backend zoom takes an origin and extent in scaled display space.
      return [{ action: 'zoom', x: region[0], y: region[1], width: region[2] - region[0],
        height: region[3] - region[1] }];
    }
    case 'wait':
      return [input.duration === undefined ? { action: 'wait' } : { action: 'wait', ms: secondsToMs(input.duration, action) }];
    default:
      throw unsupported(String(action), 'not an Anthropic computer action');
  }
}

// ── OpenAI computer_call ─────────────────────────────────────────────────────

// The fields each action takes beside `type`. The schema passes the action
// object through, so a field that is not here is refused here (TIN-5385).
const OPENAI_FIELDS = new Map(Object.entries({
  screenshot: [], click: ['button', 'x', 'y'], double_click: ['x', 'y'], move: ['x', 'y'], drag: ['path'],
  keypress: ['keys'], type: ['text'], scroll: ['x', 'y', 'scroll_x', 'scroll_y'], wait: [],
}));
// OpenAI also publishes `keys` on these actions: keys held during the action.
const OPENAI_HELD_KEYS = new Set(['click', 'double_click', 'move', 'drag', 'scroll']);
const MODIFIER_ACTIONS = 'For a click with modifiers use left_click, right_click or middle_click with text, ' +
  'and for a drag with shift use left_click_drag with text';

function onlyFields(input, fields, action, at) {
  const unknown = Object.keys(input).filter(name => !fields.includes(name));
  if (unknown.length) throw invalid(action, `${unknownField(unknown)} at ${at}`);
}

function checkOpenaiFields(input) {
  const action = input.type;
  const fields = OPENAI_FIELDS.get(action);
  if (!fields) return; // openaiSteps names the unknown action.
  // A null or empty `keys` asks for nothing, so it passes.
  const noKeys = input.keys === null || (Array.isArray(input.keys) && !input.keys.length);
  const held = OPENAI_HELD_KEYS.has(action);
  onlyFields(input, ['type', ...fields, ...(noKeys || held ? ['keys'] : [])], action, 'action');
  if (held && input.keys !== undefined && !noKeys) {
    const error = unsupported(`${action} with keys`, `Nothing was sent. ${MODIFIER_ACTIONS}`);
    error.action = action;
    throw error;
  }
}

function openaiSteps(input) {
  const action = input.type;
  checkOpenaiFields(input);
  switch (action) {
    case 'screenshot': return [{ action: 'screenshot' }];
    case 'click': {
      const button = { left: 'left', right: 'right', wheel: 'middle', middle: 'middle' }[input.button ?? 'left'];
      if (!button) throw unsupported(action, `button ${input.button} does not exist; use left, right or wheel`);
      return [{ action: 'mouse_click', ...xy(input, action), button }];
    }
    case 'double_click': return [{ action: 'mouse_double_click', ...xy(input, action) }];
    case 'move': return [{ action: 'mouse_move', ...xy(input, action) }];
    case 'drag': {
      const path = input.path;
      if (!Array.isArray(path) || path.length < 2 || path.length > MAX_ALIAS_STEPS - 2) {
        throw invalid(action, `path must hold 2 to ${MAX_ALIAS_STEPS - 2} points`);
      }
      const points = path.map((entry, i) => {
        const at = xy(entry ?? {}, action);
        onlyFields(entry, ['x', 'y'], action, `action.path[${i}]`);
        return at;
      });
      if (points.length === 2) {
        return [{ action: 'mouse_drag', ...points[0], toX: points[1].x, toY: points[1].y }];
      }
      // A multi-point path needs a held button across moves, inside this batch.
      return [{ action: 'mouse_move', ...points[0] }, { action: 'mouse_down', ...points[0], button: 'left' },
        ...points.slice(1).map(p => ({ action: 'mouse_move', ...p })),
        { action: 'mouse_up', ...points.at(-1), button: 'left' }];
    }
    case 'keypress': {
      const keys = input.keys;
      if (!Array.isArray(keys) || !keys.length || keys.length > 16) throw invalid(action, 'keys must list 1 to 16 keys');
      return [chordStep(keys.map(key => translateKey(key, action)))];
    }
    case 'type': return [{ action: 'key_type', text: text(input.text, action) }];
    case 'scroll': {
      const at = xy(input, action);
      const steps = [];
      for (const [delta, positive, negative] of [[input.scroll_y ?? 0, 'down', 'up'], [input.scroll_x ?? 0, 'right', 'left']]) {
        if (typeof delta !== 'number' || !Number.isFinite(delta)) throw invalid(action, 'scroll_x and scroll_y must be numbers');
        if (delta === 0) continue;
        const amount = Math.min(20, Math.max(1, Math.round(Math.abs(delta) / SCROLL_PIXELS_PER_TICK)));
        steps.push({ action: 'scroll', ...at, direction: delta > 0 ? positive : negative, amount });
      }
      if (!steps.length) throw invalid(action, 'scroll_x or scroll_y must be nonzero');
      return steps;
    }
    case 'wait': return [{ action: 'wait' }];
    default:
      throw unsupported(String(action), 'not an OpenAI computer_call action');
  }
}

// ── Host input target ────────────────────────────────────────────────────────
// A Host target with several hostInput applications needs `app` on each input
// step, and `window` gates the focused window. The alias copies both onto the
// steps that take them, as vnc_command would, and adds no default. The broker
// alone decides whether that app is allowed.
const APP_BUNDLE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/;
// Fruitctl input steps that take app and window (tools/index.js HOST_APP_ACTIONS).
const TARGETED_STEPS = new Set(['mouse_click', 'mouse_double_click', 'triple_click', 'mouse_move',
  'mouse_drag', 'scroll', 'key_tap', 'key_combo', 'key_type']);
// Steps that send no input, so they need no target.
const UNTARGETED_STEPS = new Set(['screenshot', 'wait', 'zoom', 'cursor_position']);

function inputTarget(input, action) {
  const target = {};
  if (input.app !== undefined) {
    if (typeof input.app !== 'string' || input.app.length > 255 || !APP_BUNDLE.test(input.app)) {
      throw invalid(action, 'app must be an application bundle identifier');
    }
    target.app = input.app;
  }
  if (input.window !== undefined) {
    if (typeof input.window !== 'string' || !input.window.length || input.window.length > 256) {
      throw invalid(action, 'window must be a window title of 1 to 256 characters');
    }
    target.window = input.window;
  }
  return target;
}

function targetSteps(plan, target) {
  if (!Object.keys(target).length) return;
  const untargetable = plan.steps.find(step => !TARGETED_STEPS.has(step.action) && !UNTARGETED_STEPS.has(step.action));
  if (untargetable) {
    throw invalid(plan.action, `app and window do not apply to ${untargetable.action}, which this action needs`);
  }
  plan.steps = plan.steps.map(step => TARGETED_STEPS.has(step.action) ? { ...step, ...target } : step);
}

/**
 * Translate one alias call into a Fruitctl plan without executing anything.
 * Returns {shape, action, steps}; throws ComputerAliasError for refusals.
 */
export function translateComputerAction(input) {
  const raw = input?.action;
  let plan;
  if (typeof raw === 'string') {
    plan = { shape: 'anthropic', action: raw, steps: anthropicSteps(input) };
    // A refusal names what the caller asked for, including modifiers.
    if (plan.steps.some(step => step.modifiers)) plan.label = `${raw} with modifiers`;
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.type === 'string') {
    // The other fields belong to the Anthropic shape. An OpenAI action never reads them.
    const unused = unusedFields(input, []);
    if (unused.length) {
      throw invalid(raw.type, `Nothing was sent. Field ${quoted(unused)} beside an OpenAI action object is not used. ` +
        (unused.includes('text') ? `Typed text goes inside it. ${MODIFIER_ACTIONS}` : 'Its fields go inside it'));
    }
    plan = { shape: 'openai', action: raw.type, steps: openaiSteps(raw) };
    if (raw.type === 'drag' && plan.steps.length > 1) plan.label = 'drag with a multi-point path';
  } else {
    throw invalid('unknown', 'action must be an Anthropic action name or an OpenAI action object with type');
  }
  if (plan.steps.length > MAX_ALIAS_STEPS) throw invalid(plan.action, `translation exceeds ${MAX_ALIAS_STEPS} steps`);
  targetSteps(plan, inputTarget(input, plan.action));
  return plan;
}

// Advertised methods one translated step needs.
const requiredMethods = step => step.modifiers
  ? [step.action, step.action === 'mouse_drag' ? MODIFIER_DRAG_REQUIRES : MODIFIER_CLICK_REQUIRES] : [step.action];

/** Fruitctl methods a plan needs that are not in the shipped baseline. */
export function extendedActions(plan) {
  return [...new Set(plan.steps.flatMap(requiredMethods).filter(action => !BASELINE_ACTIONS.has(action)))];
}

/**
 * Admit a plan against capability metadata ({known, actions}) or refuse it
 * before any input. Unknown or missing metadata grants only the baseline.
 */
export function admitComputerPlan(plan, capabilities) {
  const supported = capabilities?.known === true
    ? new Set(capabilities.actions) : BASELINE_ACTIONS;
  const missing = [...new Set(plan.steps.flatMap(requiredMethods).filter(action => !supported.has(action)))];
  if (missing.length) {
    const drag = missing.includes(MODIFIER_DRAG_REQUIRES)
      ? '. Nothing was sent. Only the Host input route holds shift for a drag' : '';
    const error = unsupported(plan.label ?? plan.action, `backend does not advertise ${missing.join(', ')}${drag}`);
    error.action = plan.action;
    error.missing = missing;
    throw error;
  }
  return plan;
}

/** Stable `computer` MCP tool definition. The MCP server refuses an unknown
 * field beside `action`. Translation checks the rest, so its refusals are typed. */
export function computerTool() {
  return {
    name: COMPUTER_TOOL_NAME,
    description: [
      'Computer-use alias for the configured remote desktop, accepting Anthropic computer tool',
      'and OpenAI computer_call action shapes. Each call runs as one bounded Fruitctl batch.',
      'Coordinates use the current scaled display space returned by screenshot.',
      '',
      `Anthropic: action is a name (${ANTHROPIC_ACTIONS.join(', ')}) with`,
      '  coordinate [x,y], start_coordinate, text (keys, typed text, click modifiers or shift for a drag),',
      '  scroll_direction, scroll_amount, duration (seconds) or region [x0,y0,x1,y1].',
      `OpenAI: action is an object {type: ${OPENAI_ACTIONS.join('|')}, ...}, e.g.`,
      '  {type:"click",button,x,y}, {type:"drag",path:[{x,y},...]}, {type:"keypress",keys:[...]},',
      '  {type:"scroll",x,y,scroll_x,scroll_y}.',
      'Both shapes: optional app (bundle ID) and window (focused window title) name the Host',
      '  route input target. A target with several hostInput applications needs app.',
      'A field that the action does not use is refused by name as invalid_arguments. Nothing is sent.',
      '',
      'Actions the connected backend does not advertise fail with code unsupported_action.',
      'Results carry route and indicator labels. Verify input with a new screenshot.',
    ].join('\n'),
    inputSchema: {
      action: z.union([
        z.string().describe('Anthropic computer action name'),
        z.object({ type: z.string() }).passthrough().describe('OpenAI computer_call action object'),
      ]).describe('Anthropic action name, or OpenAI computer_call action object'),
      coordinate: z.array(z.number()).optional().describe('Anthropic [x, y] in the current scaled display'),
      start_coordinate: z.array(z.number()).optional().describe('Anthropic left_click_drag start [x, y]'),
      text: z.string().optional()
        .describe('Keys (xdotool syntax), typed text, single-click modifiers, or shift for left_click_drag'),
      scroll_direction: z.string().optional().describe('Anthropic scroll direction: up, down, left or right'),
      scroll_amount: z.number().optional().describe('Anthropic scroll ticks (1-20, default 3)'),
      duration: z.number().optional().describe('Seconds for wait or hold_key (0.05-10)'),
      region: z.array(z.number()).optional().describe('Anthropic zoom region [x0, y0, x1, y1]'),
      app: z.string().optional()
        .describe('Host route input: target application bundle ID (default: the only hostInput application)'),
      window: z.string().optional().describe('Host route input: the focused window title the action requires'),
    },
  };
}
