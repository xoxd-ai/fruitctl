// SPDX-License-Identifier: MIT
// A field that an action does not use (TIN-5385). key_tap {key: "r", keys: ["cmd"]}
// answered OK and pressed a plain r, which is Record in Logic Pro. These tests
// send each call through the real MCP server and the real executors, to a mock
// Host and to a recording stand-in for the VNC daemon. Neither is a desktop.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createNativeExecutor } from '../index.js';
import { nativeFactory } from '../lib/broker/server.mjs';
import { isPreAdmissionRefusal } from '../lib/mcp/capabilities.js';
import { createMcpServer } from '../lib/mcp/server.js';
import { ANTHROPIC_ACTIONS, OPENAI_ACTIONS } from '../tools/computer-alias.js';
import { hostOnlyProfile, hostSequence, snapshot } from './host-mock.mjs';

const LOGIC = 'com.apple.logic10';
const GROUP = 'ax:77:0.0', SLIDER = `${GROUP}.0`, READOUT = `${GROUP}.1`;
const at = { x: 1, y: 2 };
const box = { ...at, width: 30, height: 40 };
const target = ['app', 'window'];
const timing = { max_dimension: 640, cursor_crop_radius: 60, click_hold_ms: 5, double_click_gap_ms: 5, hover_settle_ms: 5,
  drag_position_ms: 5, drag_press_ms: 5, drag_step_ms: 5, drag_settle_ms: 5, drag_pixels_per_step: 5, drag_min_steps: 5,
  scroll_press_ms: 5, scroll_tick_ms: 5, key_hold_ms: 5, combo_mod_ms: 5, type_key_ms: 5, type_inter_key_ms: 5,
  type_shift_ms: 5, paste_settle_ms: 5, paste_restore_ms: 5 };

// Each action: a valid call, then every field it uses. Written out here and not
// read from lib/mcp/action-fields.js, so a wrong row there fails.
const ACTIONS = {
  screenshot: [{}, ['format']], cursor_crop: [{}, []], diff_check: [{}, ['regions', 'ignore']], set_baseline: [{}, []],
  zoom: [box, ['x', 'y', 'width', 'height', 'max_dimension']],
  wait_for_stable: [{ stable_ms: 100, timeout_ms: 500 }, ['stable_ms', 'timeout_ms', 'regions', 'ignore']],
  mouse_click: [at, ['x', 'y', 'button', 'modifiers', ...target]],
  mouse_double_click: [at, ['x', 'y', 'button', ...target]], triple_click: [at, ['x', 'y', 'button', ...target]],
  mouse_move: [at, ['x', 'y', ...target]], hover: [at, ['x', 'y', ...target]], nudge: [{ dx: 1, dy: 1 }, ['dx', 'dy']],
  mouse_drag: [{ ...at, toX: 3, toY: 4 }, ['x', 'y', 'toX', 'toY', 'fine_dx', 'fine_dy', 'button', 'modifiers', ...target]],
  scroll: [{ ...at, direction: 'down' }, ['x', 'y', 'direction', 'amount', ...target]],
  mouse_down: [at, ['x', 'y', 'button']], mouse_up: [{}, ['x', 'y', 'button']],
  key_tap: [{ key: 'r' }, ['key', ...target]], key_combo: [{ key: 'cmd+s' }, ['key', 'keys', ...target]],
  hold_key: [{ key: 'r', duration_ms: 50 }, ['key', 'duration_ms']], key_type: [{ text: 'r' }, ['text', ...target]],
  paste: [{ text: 'r' }, ['text']], type_secret: [{ ref: 'canary' }, ['ref', 'x', 'y']],
  clipboard_read: [{}, []], detect_elements: [{}, []], cursor_position: [{}, []],
  ax_snapshot: [{}, ['depth', 'focused_app', 'menu_extras', 'root', 'max_nodes']],
  click_element: [{ ref: SLIDER }, ['ref']], focus_element: [{ ref: SLIDER }, ['ref']],
  show_menu_element: [{ ref: SLIDER }, ['ref']], activate_app: [{}, ['app']],
  set_element_value: [{ ref: SLIDER, value: 18 }, ['ref', 'value', 'app']],
  step_element: [{ ref: SLIDER, steps: 2 }, ['ref', 'steps', 'app']],
  enter_element_value: [{ ref: READOUT, value: 1 }, ['ref', 'value', 'app']],
  configure: [{ click_hold_ms: 5 }, ['reset', ...Object.keys(timing)]], get_timing: [{}, []],
  wait: [{ ms: 50 }, ['ms']], health: [{}, []], shutdown: [{}, []],
};
// One legal value for every published field.
const VALUES = { ...box, toX: 50, toY: 60, dx: 3, dy: 4, button: 'right', fine_dx: 2, fine_dy: 3, modifiers: ['shift'],
  duration_ms: 100, key: 'shift', keys: ['cmd'], text: 'shift', ref: 'canary', app: LOGIC, window: 'W', value: '1',
  steps: 1, direction: 'up', amount: 2, ms: 60, regions: [box], ignore: [box], stable_ms: 100, timeout_ms: 500, depth: 2,
  focused_app: false, root: 'menu', max_nodes: 10, menu_extras: true, format: 'png', reset: true, ...timing };

async function connect(t, executor) {
  const { server } = createMcpServer({ executor });
  const client = new Client({ name: 'offline-dropped-field-fixture', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close(); await server.close();
    await executor.close({ graceful: false }).catch(() => {});
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, call: (name, args) => client.callTool({ name, arguments: args }) };
}

const node = (ref, role, extra) => ({ ref, parent: GROUP, depth: 1, role,
  frame: { x: 200, y: 60, width: 40, height: 20 }, ...extra });

/** The Host input route. `sent()` is every request but the lease renewals. */
async function hostRoute(t) {
  let entered = false;
  const hosts = hostSequence({ capabilities: ['input', 'capture_scope', 'ax_value'], health: { input_enabled: true,
    input_post_permission: true, operator_input_monitor: 'event_tap' }, alter({ action, params }, response) {
    if (!response.success) return response;
    if (action === 'input') {
      entered = params.kind === 'key';
      response.result.input = { kind: params.kind, posted_events: 3, released_events: 0, completed: true,
        operator_input_events: 0, operator_input_monitor: 'event_tap', target_bundle_id: params.target.bundle_id };
    }
    if (action === 'ax_value') {
      const set = params.operation === 'set', steps = set ? 1 : params.steps;
      response.result.ax_value = { ref: params.ref, generation: params.generation, operation: params.operation,
        owner: 'target', role: 'AXSlider', value_before: '18', value_after: set ? String(params.value) : '20', steps,
        steps_performed: steps, verified: true, ax_result: 'performed', target_bundle_id: params.target.bundle_id };
    }
    if (action === 'ax_action') {
      response.result.ax_action.path = { press: 'ax_press', focus: 'ax_focus', show_menu: 'ax_show_menu' }[params.action];
    }
    if (action === 'ax_snapshot') {
      const nodes = [{ ref: GROUP, parent: null, depth: 0, role: 'AXGroup', frame: null },
        node(SLIDER, 'AXSlider', { label: 'volume fader', value: entered ? '113' : '90' }),
        node(READOUT, 'AXTextField', { label: `volume fader level, ${entered ? '1.0' : '0.0'} dB` })];
      entered = false;
      response.result.ax_snapshot = snapshot({ generation: 77, node_count: nodes.length, nodes,
        applications: [{ pid: 77, ref: 'ax:77:0', bundle_id: LOGIC, name: 'Logic Pro' }] });
    }
    return response;
  } });
  const executor = await nativeFactory(hostOnlyProfile({ hostInput: { applications: [LOGIC] } }),
    { hostSpawn: hosts.spawnImpl });
  const { client, call } = await connect(t, executor);
  // Element refs and `root` need a snapshot, as in a real session.
  const look = () => executor.execute([{ action: 'ax_snapshot' }]);
  await look();
  const { requests } = hosts.attachments[0];
  let mark = requests.length;
  return { client, call, executor, look, reset() { mark = requests.length; },
    sent: () => requests.slice(mark).filter(({ action }) => !['renew_activity', 'begin_activity', 'release_activity']
      .includes(action)).map(({ action, params: { kind, keys, modifiers, text, button } }) =>
      JSON.parse(JSON.stringify({ action, kind, keys, modifiers, text, button }))) };
}

const DAEMON = `const fs = require('node:fs'), readline = require('node:readline');
(async () => {
  for await (const _ of fs.createReadStream(null, { fd: 3, autoClose: true }));
  const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
  emit({ method: 'ready', params: { scaledWidth: 1280, scaledHeight: 640, capabilities: JSON.parse(process.env.ACTIONS) } });
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    fs.appendFileSync(process.env.LOG, JSON.stringify({ action: method, ...params }) + '\\n');
    emit({ id, result: { detail: 'OK',
      ...(method === 'clipboard_read' ? { clipboard: { text: 'x', encoding: 'utf8', age_ms: 0, fresh: true } } : {}) } });
    if (method === 'shutdown') process.exit(0);
  }
})()`;
const HOST_ONLY = ['ax_snapshot', 'click_element', 'focus_element', 'show_menu_element', 'activate_app',
  'set_element_value', 'step_element', 'enter_element_value'];
const VNC_ACTIONS = [...Object.keys(ACTIONS).filter(action => !HOST_ONLY.includes(action)), 'expect_baseline',
  'expect_change', 'release_holds'];

/** The VNC route with the real native executor. `sent()` is what the daemon got. */
async function vncRoute(t, actions = VNC_ACTIONS) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dropped-fields-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const daemonPath = path.join(directory, 'daemon.cjs'), log = path.join(directory, 'log');
  fs.writeFileSync(daemonPath, `#!${process.execPath}\n${DAEMON}`, { mode: 0o700 });
  fs.writeFileSync(log, '');
  const executor = await createNativeExecutor({ env: { VNC_PASSWORD: 'offline-fixture', LOG: log,
    ACTIONS: JSON.stringify(actions) }, daemonPath, log() {}, textPolicy: { clipboardRead: true, secrets: [] } });
  const { client, call } = await connect(t, executor);
  let mark = 0;
  const all = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { client, call, executor, look: async () => {}, reset() { mark = all().length; },
    sent: () => all().slice(mark).map(({ deadline_ms, hold_scope, ...sent }) => sent) };
}

const calls = step => [['vnc_command', step], ['action_queue', { actions: [{ action: 'wait', ms: 50 }, step] }]];

/** The call is refused by name and neither a Host nor a daemon got a request. */
async function refused(route, tool, args, fields, code = 'invalid_arguments') {
  const label = `${tool} ${JSON.stringify(args)}`;
  route.reset();
  const result = await route.call(tool, args);
  assert.equal(result.isError, true, label);
  const { text } = result.content[0];
  for (const field of fields) assert.ok(text.includes(`"${field}"`), `${label}: ${text}`);
  assert.match(text, /Nothing was sent\./, label);
  const { error, completed, failedIndex } = result.structuredContent;
  assert.equal(error.code, code, label);
  if (tool === 'action_queue') assert.deepEqual([completed, failedIndex], [0, args.actions.length], label);
  assert.deepEqual(route.sent(), [], label);
  return result;
}

// The table of the review, row by row, then the cases beside it.
const REPORTED = [
  ['key_tap with keys', { action: 'key_tap', key: 'r', keys: ['cmd'] }, ['keys']],
  ['key_combo with a modifier in key and the key in keys', { action: 'key_combo', key: 'cmd', keys: ['r'] }, ['key', 'keys']],
  ['key_combo with a combo in key and the key in keys', { action: 'key_combo', key: 'cmd+shift+s', keys: ['s'] }, ['key', 'keys']],
  ['mouse_click with keys', { action: 'mouse_click', ...at, keys: ['cmd'] }, ['keys']],
  ['mouse_click with key', { action: 'mouse_click', ...at, key: 'shift' }, ['key']],
  ['mouse_click with text', { action: 'mouse_click', ...at, text: 'shift' }, ['text']],
  ['mouse_drag with key', { action: 'mouse_drag', ...at, toX: 3, toY: 4, key: 'shift' }, ['key']],
  ['scroll with key', { action: 'scroll', ...at, direction: 'down', key: 'shift' }, ['key']],
  ['key_type with keys', { action: 'key_type', text: 'r', keys: ['cmd'] }, ['keys']],
  ['a combo with its key before a modifier', { action: 'key_combo', keys: ['r', 'cmd'] }, ['keys']],
  ['a combo string with its key before a modifier', { action: 'key_combo', key: 'r+cmd' }, ['key']],
  ['two dropped fields', { action: 'hold_key', key: 'r', duration_ms: 50, modifiers: ['cmd'], text: 'x' }, ['modifiers', 'text']],
];
for (const [name, open] of [['Host', hostRoute], ['VNC', vncRoute]]) {
  for (const [row, step, fields] of REPORTED) {
    test(`${name} route: ${row} is refused by name and sends nothing`, async (t) => {
      const route = await open(t);
      for (const [tool, args] of calls(step)) {
        await refused(route, tool, args, fields);
      }
    });
  }

  test(`${name} route: every field that an action does not use is refused by name and sends nothing`, async (t) => {
    const route = await open(t);
    const { tools } = await route.client.listTools();
    const command = tools.find(tool => tool.name === 'vnc_command').inputSchema.properties;
    const step = tools.find(tool => tool.name === 'action_queue').inputSchema.properties.actions.items.properties;
    // A new action or field has to be added here with the fields it uses.
    assert.deepEqual(Object.keys(ACTIONS).sort(), [...command.action.enum].sort());
    assert.deepEqual(['action', ...Object.keys(VALUES)].sort(), Object.keys(command).sort());
    assert.deepEqual(Object.keys(step).filter(field => !(field in command)), ['expect']);
    let count = 0;
    for (const [tool, schema] of [['vnc_command', command], ['action_queue', step]]) {
      for (const action of schema.action.enum) {
        const [own, used] = ACTIONS[action];
        // vnc_command refuses a hold outside a queue before it reads a field.
        if (tool === 'vnc_command' && ['mouse_down', 'mouse_up'].includes(action)) continue;
        for (const field of Object.keys(VALUES).filter(field => field in schema && !used.includes(field))) {
          for (const fields of Object.keys(own).length ? [own, {}] : [own]) {
            const sent = { action, ...fields, [field]: VALUES[field] };
            const args = tool === 'vnc_command' ? sent : { actions: [{ action: 'wait', ms: 50 }, sent] };
            await refused(route, tool, args, [field]);
            count += 1;
          }
        }
      }
    }
    // Both tools, each unused field alone and beside the action's own fields.
    assert.equal(count, 3792);
  });
}

test('a refused step stops the whole queue before its first step and is named by its own index', async (t) => {
  for (const open of [hostRoute, vncRoute]) {
    const route = await open(t);
    const good = { action: 'mouse_click', ...at };
    const actions = [good, { action: 'key_type', text: 'a' }, { action: 'key_tap', key: 'r', keys: ['cmd'] }, good];
    route.reset();
    const result = await route.call('action_queue', { actions });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /^\[3\] key_tap: ERROR — Nothing was sent\. key_tap does not use field "keys"/);
    assert.match(result.content[1].text, /^code: invalid_arguments\n/);
    assert.deepEqual([result.structuredContent.completed, result.structuredContent.failedIndex], [0, 3]);
    assert.deepEqual(route.sent(), []);
    // An expect bound with nothing to check would pass unseen.
    await refused(route, 'action_queue', { actions: [good, { ...good, expect: { timeout_ms: 500 } }] }, ['timeout_ms']);
  }
});

test('configure with reset names the parameters it would drop', async (t) => {
  const route = await vncRoute(t);
  await refused(route, 'vnc_command', { action: 'configure', reset: true, click_hold_ms: 5, key_hold_ms: 5 },
    ['click_hold_ms', 'key_hold_ms']);
  assert.equal((await route.call('vnc_command', { action: 'configure', reset: false, click_hold_ms: 5 })).isError, undefined);
});

test('an empty field asks for nothing and is still accepted', async (t) => {
  for (const open of [hostRoute, vncRoute]) {
    const route = await open(t);
    for (const step of [{ action: 'mouse_click', ...at, keys: [], text: '', key: '' },
      { action: 'key_combo', key: 'cmd+s', keys: [] }, { action: 'key_type', text: 'a', keys: [] }]) {
      const result = await route.call('vnc_command', step);
      assert.equal(result.isError, undefined, `${step.action} ${result.content[0].text}`);
    }
    // An empty key is a key. The VNC daemon would read it and drop keys.
    await refused(route, 'vnc_command', { action: 'key_combo', key: '', keys: ['cmd', 's'] }, ['key', 'keys']);
  }
});

test('an executor refuses a dropped field from a caller that skips the MCP server', async (t) => {
  for (const open of [hostRoute, vncRoute]) {
    const route = await open(t);
    for (const [, step, fields] of REPORTED) {
      route.reset();
      await assert.rejects(route.executor.execute([{ action: 'wait', ms: 50 }, step]), error => {
        assert.equal(isPreAdmissionRefusal(error), true, JSON.stringify(step));
        for (const field of fields) assert.ok(error.message.includes(`"${field}"`), error.message);
        return error.code === 'invalid_input';
      });
      // A field that no action has is dropped the same way.
      await assert.rejects(route.executor.execute([{ action: 'mouse_click', ...at, clicks: 2 }]), /field "clicks"/);
      assert.deepEqual(route.sent(), []);
    }
    // Only this caller can send a `key` that is not text. keys won and a plain r went out.
    for (const key of [['cmd'], [], { modifier: 'cmd' }, true, false, 0, '']) {
      const step = { action: 'key_combo', key, keys: ['r'] };
      await assert.rejects(route.executor.execute([{ action: 'wait', ms: 50 }, step]), error =>
        isPreAdmissionRefusal(error) && error.code === 'invalid_input' && /"key" or field "keys"/.test(error.message),
      JSON.stringify(step));
      assert.deepEqual(route.sent(), [], JSON.stringify(step));
    }
    // An absent or null key names nothing, so keys stand alone.
    for (const step of [{ keys: ['cmd', 's'] }, { key: null, keys: ['cmd', 's'] }]) {
      await route.executor.execute([{ action: 'key_combo', ...step }]);
    }
    assert.deepEqual(route.sent().flatMap(({ keys }) => keys ? [keys] : []), [['cmd', 's'], ['cmd', 's']]);
    // The refusal is made before admission, so the lane still works.
    assert.equal((await route.call('vnc_command', { action: 'key_tap', key: 'escape' })).isError, undefined);
  }
});

// The computer tool: a valid call of each Anthropic action, then every field it
// uses. app and window go on any call. Written out here, as ACTIONS is above.
const point = [1, 2];
const COMPUTER = {
  screenshot: [{}, []], cursor_position: [{}, []], wait: [{ duration: 0.05 }, ['duration']],
  left_click: [{ coordinate: point }, ['coordinate', 'text']], right_click: [{ coordinate: point }, ['coordinate', 'text']],
  middle_click: [{ coordinate: point }, ['coordinate', 'text']],
  // These four refuse `text` as unsupported_action: test/fruitctl-computer-alias.
  double_click: [{ coordinate: point }, ['coordinate', 'text']], triple_click: [{ coordinate: point }, ['coordinate', 'text']],
  mouse_move: [{ coordinate: point }, ['coordinate', 'text']],
  scroll: [{ coordinate: point, scroll_direction: 'down' }, ['coordinate', 'text', 'scroll_direction', 'scroll_amount']],
  left_click_drag: [{ start_coordinate: point, coordinate: [3, 4] }, ['start_coordinate', 'coordinate', 'text']],
  key: [{ text: 'r' }, ['text']], type: [{ text: 'r' }, ['text']],
  hold_key: [{ text: 'r', duration: 0.05 }, ['text', 'duration']], zoom: [{ region: [0, 0, 30, 40] }, ['region']],
};
const COMPUTER_VALUES = { coordinate: [50, 60], start_coordinate: [50, 60], text: 'shift', scroll_direction: 'up',
  scroll_amount: 2, duration: 1, region: [0, 0, 9, 9] };
const OPENAI = [{ type: 'click', ...at, button: 'left' }, { type: 'double_click', ...at }, { type: 'move', ...at },
  { type: 'drag', path: [at, { x: 3, y: 4 }] }, { type: 'scroll', ...at, scroll_y: 100 }, { type: 'keypress', keys: ['r'] },
  { type: 'type', text: 'r' }, { type: 'screenshot' }, { type: 'wait' }];

for (const [name, open] of [['Host', hostRoute], ['VNC', vncRoute]]) {
  test(`${name} route: computer refuses every field that an action does not use, by name, and sends nothing`, async (t) => {
    const route = await open(t);
    const { properties } = (await route.client.listTools()).tools.find(tool => tool.name === 'computer').inputSchema;
    // A new action or field has to be added here with the fields it uses.
    assert.deepEqual(['action', ...target, ...Object.keys(COMPUTER_VALUES)].sort(), Object.keys(properties).sort());
    assert.deepEqual([...Object.keys(COMPUTER), 'left_mouse_down', 'left_mouse_up'].sort(), [...ANTHROPIC_ACTIONS].sort());
    assert.deepEqual(OPENAI.map(({ type }) => type).sort(), [...OPENAI_ACTIONS].sort());
    const refuses = async (args, fields) => {
      const label = JSON.stringify(args);
      route.reset();
      const result = await route.call('computer', args);
      assert.equal(result.isError, true, label);
      const { text } = result.content[0];
      assert.match(text, /Nothing was sent\./, label);
      for (const field of fields) assert.ok(text.includes(`"${field}"`), `${label}: ${text}`);
      assert.equal(result.structuredContent.code, 'invalid_arguments', label);
      assert.equal(result.structuredContent.alias.action, args.action.type ?? args.action, label);
      assert.deepEqual(route.sent(), [], label);
    };
    let count = 0;
    for (const [field, value] of Object.entries(COMPUTER_VALUES)) {
      for (const [action, [own, used]] of Object.entries(COMPUTER)) {
        if (used.includes(field)) continue;
        for (const fields of [own, { ...own, app: LOGIC, window: 'W' }]) {
          await refuses({ action, ...fields, [field]: value }, [field]);
          count += 1;
        }
      }
      for (const action of OPENAI) {
        await refuses({ action, [field]: value }, [field]);
        count += 1;
      }
    }
    // 80 unused fields of Anthropic actions, each with and without app and window, and 7 beside each of 9 objects.
    assert.equal(count, 223);
    await refuses({ action: 'type', text: 'r', coordinate: [5, 6], duration: 1 }, ['coordinate', 'duration']);
    await refuses({ action: OPENAI[0], coordinate: [50, 60], text: 'shift' }, ['coordinate', 'text']);
  });
}

test('computer still accepts every documented shape, and an empty unused field asks for nothing', async (t) => {
  for (const [open, refuses] of [[hostRoute, ['cursor_position', 'hold_key', 'zoom']], [vncRoute, []]]) {
    const route = await open(t);
    const passes = async (args) => {
      const result = await route.call('computer', args);
      assert.equal(result.isError, undefined, `${JSON.stringify(args)}: ${result.content[0].text}`);
    };
    for (const [action, [own, used]] of Object.entries(COMPUTER).filter(([action]) => !refuses.includes(action))) {
      const unused = Object.fromEntries(['coordinate', 'start_coordinate', 'region', 'text']
        .filter(field => !used.includes(field)).map(field => [field, field === 'text' ? '' : []]));
      const named = action === 'hold_key' ? {} : { app: LOGIC, window: 'W' };
      for (const fields of [own, { ...own, ...named, ...unused }]) await passes({ action, ...fields });
    }
    await passes({ action: 'scroll', coordinate: point, scroll_direction: 'up', scroll_amount: 2 });
    // A Host-only target does not advertise hold_key, so computer refuses a modified click there.
    if (open === vncRoute) await passes({ action: 'left_click', coordinate: point, text: 'cmd' });
    for (const action of OPENAI) {
      await passes({ action });
      await passes({ action, app: LOGIC, window: 'W', text: '', coordinate: [] });
    }
  }
});

test('the VNC route refuses what its daemon would send as a plainer key or click', async (t) => {
  const vnc = await vncRoute(t);
  const cases = [
    [{ action: 'key_tap', key: 'R' }, /without Shift/, ['R']], [{ action: 'key_tap', key: '?' }, /without Shift/, ['?']],
    [{ action: 'key_combo', key: 'cmd+R' }, /without Shift/, ['cmd', 'R']],
    [{ action: 'key_combo', keys: ['cmd', '+'] }, /without Shift/, ['cmd', '+']],
    [{ action: 'mouse_double_click', ...at, button: 'right' }, /field "button"/],
    [{ action: 'triple_click', ...at, button: 'middle' }, /field "button"/],
    [{ action: 'mouse_drag', ...at, toX: 3, toY: 4, modifiers: ['shift'] }, /modifiers/],
  ];
  for (const [step, named] of cases) {
    vnc.reset();
    for (const [tool, args] of calls(step)) {
      const result = await vnc.call(tool, args);
      assert.equal(result.isError, true, JSON.stringify(step));
      assert.match(result.content[0].text, named);
      assert.equal(result.structuredContent.error.code, 'unsupported_on_route');
    }
    assert.deepEqual(vnc.sent(), [], JSON.stringify(step));
  }
  vnc.reset();
  assert.equal((await vnc.call('vnc_command', { action: 'hold_key', key: 'A', duration_ms: 50 })).isError, true);
  // An older daemon ignores click modifiers. It does not advertise hold_key.
  const older = await vncRoute(t, VNC_ACTIONS.filter(action => action !== 'hold_key'));
  await refused(older, 'vnc_command', { action: 'mouse_click', ...at, modifiers: ['cmd'] }, ['modifiers'], 'unsupported_action');
  assert.equal((await older.call('vnc_command', { action: 'mouse_click', ...at })).isError, undefined);
  // The Host sends each one as asked.
  const host = await hostRoute(t);
  for (const [step, , keys] of cases) {
    host.reset();
    assert.equal((await host.call('vnc_command', step)).isError, undefined, JSON.stringify(step));
    const [sent] = host.sent();
    assert.deepEqual([sent.keys, sent.button, sent.modifiers], [keys, step.button, step.modifiers]);
  }
});

// The right way to send each modified input, by route: operation.md, "To send".
test('a modified key, click and drag reach each route with the modifier', async (t) => {
  for (const [open, drag] of [[hostRoute, true], [vncRoute, false]]) {
    const route = await open(t);
    const sentKeys = ({ keys, key }) => keys ?? key.split('+');
    for (const [step, check] of [
      [{ action: 'key_combo', keys: ['cmd', 's'] }, sent => assert.deepEqual(sentKeys(sent), ['cmd', 's'])],
      [{ action: 'key_combo', key: 'cmd+s' }, sent => assert.deepEqual(sentKeys(sent), ['cmd', 's'])],
      [{ action: 'key_combo', keys: ['shift', 'a'] }, sent => assert.deepEqual(sentKeys(sent), ['shift', 'a'])],
      [{ action: 'key_combo', keys: ['cmd', 'shift', 'A'] }, sent => assert.deepEqual(sentKeys(sent), ['cmd', 'shift', 'A'])],
      [{ action: 'mouse_click', ...at, modifiers: ['cmd'] }, sent => assert.deepEqual(sent.modifiers, ['cmd'])],
      ...(drag ? [[{ action: 'mouse_drag', ...at, toX: 3, toY: 4, modifiers: ['shift'] },
        sent => assert.deepEqual(sent.modifiers, ['shift'])]] : []),
    ]) {
      for (const [tool, args] of [['vnc_command', step], ['action_queue', { actions: [step] }]]) {
        route.reset();
        const result = await route.call(tool, args);
        assert.equal(result.isError, undefined, `${JSON.stringify(step)}: ${result.content[0].text}`);
        check(route.sent()[0]);
      }
    }
  }
});

// Every documented shape of every action, with every field it uses.
const VALID = {
  screenshot: [{}, { format: 'png' }], diff_check: [{}, { regions: [box], ignore: [box] }],
  zoom: [box, { ...box, max_dimension: 640 }],
  wait_for_stable: [{ stable_ms: 100, timeout_ms: 500, regions: [box], ignore: [box] }],
  mouse_click: [at, { ...at, button: 'right', modifiers: ['cmd', 'shift'], app: LOGIC, window: 'W' }],
  mouse_double_click: [at, { ...at, button: 'left', app: LOGIC, window: 'W' }],
  triple_click: [at, { ...at, button: 'left', app: LOGIC, window: 'W' }],
  mouse_move: [at, { ...at, app: LOGIC, window: 'W' }], hover: [at, { ...at, app: LOGIC, window: 'W' }],
  mouse_drag: [{ ...at, toX: 3, toY: 4, button: 'middle', app: LOGIC, window: 'W' }],
  scroll: [{ ...at, direction: 'down', amount: 2, app: LOGIC, window: 'W' }],
  key_tap: [{ key: 'tab', app: LOGIC, window: 'W' }],
  key_combo: [{ key: 'cmd+c', app: LOGIC, window: 'W' }, { keys: ['cmd', 'shift', '3'], app: LOGIC, window: 'W' }],
  key_type: [{ text: 'Az ?', app: LOGIC, window: 'W' }],
  ax_snapshot: [{ depth: 3, focused_app: true, menu_extras: false }, { root: GROUP, max_nodes: 50 }],
  activate_app: [{}, { app: LOGIC }], set_element_value: [{ ref: SLIDER, value: 18, app: LOGIC }],
  step_element: [{ ref: SLIDER, steps: -2, app: LOGIC }], enter_element_value: [{ ref: READOUT, value: 1, app: LOGIC }],
  configure: [timing, { reset: true }],
};
const HOST_DRAG = [{ ...at, fine_dx: 1, fine_dy: 1, modifiers: ['shift'] }];
const HOST_REFUSES = ['cursor_crop', 'diff_check', 'set_baseline', 'zoom', 'wait_for_stable', 'nudge', 'paste', 'type_secret',
  'clipboard_read', 'detect_elements', 'cursor_position', 'hold_key', 'mouse_down', 'mouse_up', 'configure', 'get_timing',
  'shutdown'];

test('every documented shape of every action still passes on the routes that offer it', async (t) => {
  for (const [open, refuses, more] of [[hostRoute, HOST_REFUSES, { mouse_drag: HOST_DRAG }],
    // type_secret needs the broker, and test/fruitctl-type-secret covers it. shutdown ends the daemon, so it is last.
    [vncRoute, [...HOST_ONLY, 'type_secret'], {}]]) {
    const route = await open(t);
    const offered = Object.keys(ACTIONS).filter(action => ![...refuses, 'mouse_down', 'mouse_up'].includes(action));
    for (const action of offered) {
      for (const fields of [...(VALID[action] ?? [ACTIONS[action][0]]), ...(more[action] ?? [])]) {
        await route.look();
        const result = await route.call('vnc_command', { action, ...fields });
        assert.equal(result.isError, undefined, `${action} ${JSON.stringify(fields)}: ${result.content[0].text}`);
      }
    }
  }
  const vnc = await vncRoute(t);
  const actions = [{ action: 'mouse_down', ...at, button: 'right' }, { action: 'mouse_move', x: 5, y: 6 },
    { action: 'mouse_up', x: 5, y: 6, button: 'right' }, { action: 'paste', text: 'a' }, { action: 'nudge', dx: 1, dy: 1 },
    { action: 'hold_key', key: 'shift', duration_ms: 50 }, { action: 'mouse_click', ...at, expect: {} },
    { action: 'key_tap', key: 'tab', expect: { change_in: box, stable_ms: 100, timeout_ms: 500 } }];
  const result = await vnc.call('action_queue', { actions });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.equal(result.structuredContent.completed, actions.length);
});
