// SPDX-License-Identifier: MIT
// TIN-5509 desktop-state sentinel. The base fixture was captured read-only
// from PZM; variants replace single sections with the shapes the same script
// prints for a dialog, a lock, the login window or a sleeping display. Owned
// fakes only: no SSH, no VNC endpoint and no desktop is contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { evaluateDesktopState, desktopRefusal, desktopStateOptions, DesktopSentinel, withSecureInputCase, DIALOG_OWNERS,
  DESKTOP_STATE_SCRIPT, DESKTOP_STATE_SECTIONS } from '../lib/broker/desktop-state.mjs';
import { parseProbeOutput } from '../lib/install/macos-preflight.mjs';
import { createBroker, TargetLane } from '../lib/broker/server.mjs';
import { BrokerExecutor } from '../lib/broker/client.mjs';
import { McpSession } from '../lib/mcp/server.js';
import { isPreAdmissionRefusal, HUMAN_CONSENT_REQUIRED_CODE, TARGET_LOCKED_CODE, CLIPBOARD_UNAVAILABLE_CODE,
  desktopRefusalData } from '../lib/mcp/capabilities.js';
import { virtualTime } from './support/virtual-time.mjs';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
const base = await fs.readFile(new URL('./fixtures/desktop-state/pzm-26.7.1-crd-session.txt', import.meta.url), 'utf8');

/** The PZM capture with whole sections replaced, as probe stdout. */
function variant(replacements = {}) {
  let text = base;
  for (const [name, body] of Object.entries(replacements)) {
    const pattern = new RegExp(`@@fruitctl-probe ${name}@@\\n[\\s\\S]*?\\n@@fruitctl-status ${name} ([0-9]+)@@`);
    assert.match(text, pattern, name);
    text = text.replace(pattern, `@@fruitctl-probe ${name}@@\n${body}\n@@fruitctl-status ${name} 0@@`);
  }
  return text;
}
const state = replacements => evaluateDesktopState(parseProbeOutput(variant(replacements), DESKTOP_STATE_SECTIONS));
const windows = (...lines) => ['scope=console_user', 'displays=ok', 'display|2|0|1', 'windows=ok', ...lines].join('\n');
const UNC_ALERT = 'window|1925|8|420|184|1';
const LOCKED = '      "IOConsoleLocked" = Yes\n      "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSessionLoginDoneKey"=Yes,"CGSSessionScreenIsLocked"=Yes,"kCGSSessionUserIDKey"=501})';

test('PZM capture: running dialog owners without windows are not a dialog; CRD is the other input owner', () => {
  const result = state();
  assert.deepEqual(result, {
    sentinel: 'ok', console: 'user', locked: false, display_asleep: false, consent_dialog: null,
    screen_saver: false, secure_input_holder: null, secure_input_case: null,
    other_input_owner: { owner: 'Chrome Remote Desktop', evidence: ['process', 'assertion', 'input'] },
  });
  assert.equal(desktopRefusal(result), null, 'another input owner is reported, never refused');
});

test('an on-screen consent window is human_consent_required naming its owner', () => {
  const alert = state({ desktop_windows: windows(UNC_ALERT) });
  assert.deepEqual(alert.consent_dialog, { owner: 'UserNotificationCenter', kind: 'system_alert' });
  const refusal = desktopRefusal(alert);
  assert.equal(refusal.code, HUMAN_CONSENT_REQUIRED_CODE);
  assert.deepEqual(refusal.data, { reason: 'human_consent_required', owner: 'UserNotificationCenter', kind: 'system_alert' });
  assert.ok(isPreAdmissionRefusal(refusal), 'nothing was admitted, so the lease survives');
  // The native controller's -32014 is clipboard_unavailable, never a dialog.
  assert.equal(desktopRefusalData({ code: CLIPBOARD_UNAVAILABLE_CODE, data: { reason: 'clipboard_unavailable' } }), undefined);
  assert.deepEqual(refusal.responses, []);
  assert.deepEqual(state({ desktop_windows: windows('window|824|8|500|300|1') }).consent_dialog,
    { owner: 'CoreServicesUIAgent', kind: 'gatekeeper' });
  // Status-item sized or transparent windows are not dialogs.
  for (const line of ['window|1925|8|20|20|1', 'window|1925|8|420|184|0']) {
    assert.equal(state({ desktop_windows: windows(line) }).consent_dialog, null, line);
  }
  // A window owned by a PID outside the watched list never counts.
  assert.equal(state({ desktop_windows: windows('window|861|8|580|385|1') }).consent_dialog, null);
});

test('lock and login window refuse first, then an asleep display, then a dialog', () => {
  const locked = state({ ioreg_console: LOCKED, desktop_windows: windows(UNC_ALERT) });
  assert.equal(locked.locked, true);
  assert.deepEqual([desktopRefusal(locked).code, desktopRefusal(locked).data],
    [TARGET_LOCKED_CODE, { reason: 'target_locked', console: 'locked' }]);
  const login = state({ console: 'root', desktop_windows: 'scope=no_console_user' });
  assert.deepEqual([login.console, login.locked, login.display_asleep, login.consent_dialog],
    ['loginwindow', true, 'unknown', 'unknown']);
  assert.deepEqual(desktopRefusal(login).data, { reason: 'target_locked', console: 'loginwindow' });
  const asleep = state({ desktop_windows: ['scope=console_user', 'displays=ok', 'display|2|1|1', 'windows=ok', UNC_ALERT].join('\n') });
  assert.equal(asleep.display_asleep, true);
  assert.deepEqual([desktopRefusal(asleep).code, desktopRefusal(asleep).data],
    ['display_asleep', { reason: 'display_asleep' }]);
});

test('unreadable parts are unknown and never refuse', () => {
  const other = state({ desktop_windows: 'scope=other_user' });
  assert.deepEqual([other.display_asleep, other.consent_dialog, other.screen_saver], ['unknown', 'unknown', 'unknown']);
  assert.equal(other.locked, false, 'the lock comes from IOConsoleUsers, readable by any account');
  assert.equal(desktopRefusal(other), null);
  assert.equal(state({ dialog_owners: 'read=failed', desktop_windows: windows(UNC_ALERT) }).consent_dialog, 'unknown');
  assert.equal(state({ desktop_windows: ['scope=console_user', 'displays=failed', 'windows=failed'].join('\n') }).display_asleep, 'unknown');
  const blank = evaluateDesktopState(parseProbeOutput('', DESKTOP_STATE_SECTIONS));
  assert.deepEqual([blank.locked, blank.display_asleep, blank.consent_dialog, blank.secure_input_holder, blank.other_input_owner],
    ['unknown', 'unknown', 'unknown', 'unknown', 'unknown']);
  assert.equal(desktopRefusal(blank), null);
});

test('Secure Input and the screen saver are reported, not refused', () => {
  const secure = state({
    ioreg_console: '      "IOConsoleLocked" = No\n      "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSSessionSecureInputPID"=912,"kCGSSessionUserIDKey"=501})',
    secure_input_process: 'pid=912|/Applications/1Password.app/Contents/MacOS/1Password',
    dialog_owners: ['read=ok', ' 4410 /System/Library/CoreServices/ScreenSaverEngine.app/Contents/MacOS/ScreenSaverEngine'].join('\n'),
    desktop_windows: windows('window|4410|1000|1920|1080|1'),
  });
  assert.equal(secure.secure_input_holder, '1Password');
  assert.equal(secure.secure_input_case, 'app');
  assert.equal(secure.screen_saver, true);
  assert.equal(secure.consent_dialog, null);
  assert.equal(desktopRefusal(secure), null);
});

// #209: the shapes macOS 26.7.4 printed on an unlocked desktop while Secure
// Input was on and pid 189, the system login window, was named as its holder.
const LOGIN_WINDOW = '/System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow';
const COREAUTHA = '/System/Library/Frameworks/LocalAuthentication.framework/Support/coreautha.bundle/Contents/MacOS/coreautha';
const SAVER = '/System/Library/CoreServices/ScreenSaverEngine.app/Contents/MacOS/ScreenSaverEngine';
const session = ({ locked = '"IOConsoleLocked" = No', done = '"kCGSessionLoginDoneKey"=Yes,', extra = '', pid = 189 } = {}) =>
  `      ${locked}\n      "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,${done}${extra}` +
  `${pid === null ? '' : `"kCGSSessionSecureInputPID"=${pid},`}"kCGSSessionUserIDKey"=501})`;
const watched = (...lines) => ['read=ok', `  189 ${LOGIN_WINDOW}`, `  642 ${COREAUTHA}`,
  ' 1925 /System/Library/CoreServices/UserNotificationCenter.app/Contents/MacOS/UserNotificationCenter',
  ` 4410 ${SAVER}`, ...lines].join('\n');
const HELD = Object.freeze({ ioreg_console: session(), secure_input_process: `pid=189|${LOGIN_WINDOW}`,
  dialog_owners: watched(), desktop_windows: windows() });

test('#209: loginwindow named on a desktop shown to be unlocked is login_window_unlocked', () => {
  const result = state(HELD);
  assert.deepEqual([result.secure_input_holder, result.secure_input_case, result.locked],
    ['loginwindow', 'login_window_unlocked', false]);
  assert.equal(desktopRefusal(result), null, 'the broker reports it; FruitctlHost makes its own check');
});

test('#209: any false or unreadable fact is login_window, never login_window_unlocked', () => {
  const doubts = {
    'the console is locked': { ioreg_console: session({ locked: '"IOConsoleLocked" = Yes' }) },
    'the console lock was not read': { ioreg_console: session({ locked: '"IOConsoleBusy" = No' }) },
    'the session reports a locked screen': { ioreg_console: session({ extra: '"CGSSessionScreenIsLocked"=Yes,' }) },
    'the login has not finished': { ioreg_console: session({ done: '"kCGSessionLoginDoneKey"=No,' }) },
    'the login state was not read': { ioreg_console: session({ done: '' }) },
    'the console is at the login window': { console: 'root' },
    'the console user was not read': { console: '' },
    'another program is named loginwindow': { secure_input_process: 'pid=189|/Applications/loginwindow.app/Contents/MacOS/loginwindow' },
    'the holder has no path': { secure_input_process: 'pid=189|loginwindow' },
    'the login window was not among the watched processes': { dialog_owners: watched().replace(`  189 ${LOGIN_WINDOW}\n`, '') },
    'the holder is not the watched login window': { dialog_owners: watched().replace('  189 ', '  190 ') },
    'the process list was not read': { dialog_owners: 'read=failed' },
    'the windows were not read': { desktop_windows: ['scope=console_user', 'displays=ok', 'display|2|0|1', 'windows=failed'].join('\n') },
    'one window line did not parse': { desktop_windows: windows('window|642|8|260|300|0.8999999761581421') },
    'more windows were on screen than the script prints': { desktop_windows: windows('window|more') },
    'the windows belong to another user': { desktop_windows: 'scope=other_user' },
    'the login window is on screen': { desktop_windows: windows('window|189|2000|1440|900|1') },
    'a system alert is on screen': { desktop_windows: windows(UNC_ALERT) },
    'an authentication prompt is on screen': { desktop_windows: windows('window|642|8|260|300|1') },
    'the screen saver is on screen': { desktop_windows: windows('window|4410|1000|1440|900|1') },
  };
  for (const [doubt, change] of Object.entries(doubts)) {
    const result = state({ ...HELD, ...change });
    assert.deepEqual([result.secure_input_holder, result.secure_input_case], ['loginwindow', 'login_window'], doubt);
  }
});

// The broker's own refusals must not lapse because Secure Input is held, by
// the login window or by any app: that is when a real prompt can be up.
test('#209: a Secure Input hold lifts no refusal for a lock, the login window, display sleep or a dialog', () => {
  const asleep = ['scope=console_user', 'displays=ok', 'display|2|1|1', 'windows=ok'].join('\n');
  const blocked = [
    ['the console is locked', { ioreg_console: session({ locked: '"IOConsoleLocked" = Yes' }) },
      TARGET_LOCKED_CODE, { reason: 'target_locked', console: 'locked' }],
    ['the session reports a locked screen', { ioreg_console: session({ extra: '"CGSSessionScreenIsLocked"=Yes,' }) },
      TARGET_LOCKED_CODE, { reason: 'target_locked', console: 'locked' }],
    ['the login window is up', { console: 'root', desktop_windows: 'scope=no_console_user' },
      TARGET_LOCKED_CODE, { reason: 'target_locked', console: 'loginwindow' }],
    ['the display is asleep', { desktop_windows: asleep }, 'display_asleep', { reason: 'display_asleep' }],
    ...DIALOG_OWNERS.map(({ process: owner, kind }) => [`a ${owner} dialog is up`,
      { dialog_owners: watched(` 7001 /System/Library/CoreServices/${owner}`), desktop_windows: windows('window|7001|8|420|184|1') },
      HUMAN_CONSENT_REQUIRED_CODE, { reason: 'human_consent_required', owner, kind }]),
  ];
  for (const [holder, path] of [['loginwindow', LOGIN_WINDOW], ['Messages', '/System/Applications/Messages.app/Contents/MacOS/Messages']]) {
    const held = { ...HELD, secure_input_process: `pid=189|${path}` };
    assert.equal(desktopRefusal(state(held)), null, holder);
    for (const [name, change, code, data] of blocked) {
      const result = state({ ...held, ...change });
      assert.equal(result.secure_input_holder, holder, name);
      const refused = desktopRefusal(result);
      assert.deepEqual([refused?.code, refused?.data], [code, data], `${holder}: ${name}`);
      assert.ok(isPreAdmissionRefusal(refused), name);
    }
  }
});

test('a window line that does not parse makes "no dialog" unknown and hides no other window', () => {
  const PROMPT = ' 7001 /System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent';
  const seen = (...lines) => state({ ...HELD, dialog_owners: watched(PROMPT), desktop_windows: windows(...lines) });
  for (const line of ['window|7001|8|420|184|0.8999999761581421', 'window|7001|8|420|184|NaN', 'window|7001|8|-1|184|1',
    'window|7001', 'window|more']) {
    const lost = seen(line);
    assert.deepEqual([lost.consent_dialog, lost.screen_saver, lost.secure_input_case], ['unknown', 'unknown', 'login_window'], line);
    // Windows that did parse still count, before and after it.
    for (const lines of [[line, 'window|7001|8|420|184|0.9'], ['window|7001|8|420|184|0.9', line]]) {
      const kept = seen(...lines);
      assert.deepEqual(kept.consent_dialog, { owner: 'SecurityAgent', kind: 'authorization' }, line);
      assert.equal(desktopRefusal(kept).code, HUMAN_CONSENT_REQUIRED_CODE, line);
    }
    assert.equal(seen(line, 'window|4410|1000|1440|900|1').screen_saver, true, line);
  }
});

/** The probe's window script, run with macOS stubbed: its own printed lines. */
function windowLines(list, pids = ['7001']) {
  const source = /osascript -l JavaScript -e '([^']+)' /.exec(DESKTOP_STATE_SCRIPT)[1];
  const bridge = { CGGetOnlineDisplayList: (_max, ids, count) => { ids[0] = 2; count[0] = 1; return 0; },
    CGDisplayIsAsleep: () => false, CGDisplayIsMain: () => true, CGWindowListCopyWindowInfo: () => list };
  const run = vm.runInNewContext(`${source}\nrun`, { $: bridge, Ref: () => [],
    ObjC: { import() {}, castRefToObject: value => value, deepUnwrap: value => vm.runInNewContext('[]').concat(value) } });
  return run(pids).split('\n');
}

test('the window script prints a translucent window so that it parses, and says when it left some out', () => {
  const win = alpha => ({ kCGWindowOwnerPID: 7001, kCGWindowLayer: 8, kCGWindowBounds: { Width: 420, Height: 184 },
    ...(alpha === undefined ? {} : { kCGWindowAlpha: alpha }) });
  // macOS returns alpha as a 32-bit float: 0.9 arrives as 0.8999999761581421.
  for (const [alpha, printed] of [[Math.fround(0.9), '0.9'], [Math.fround(1 / 3), '0.334'], [1e-9, '0.001'], [1, '1'], [0, '0'], [undefined, '1']]) {
    const lines = windowLines([win(alpha), { ...win(1), kCGWindowOwnerPID: 861 }]);
    assert.deepEqual(lines, ['displays=ok', 'display|2|0|1', 'windows=ok', `window|7001|8|420|184|${printed}`]);
    const result = state({ ...HELD, dialog_owners: watched(' 7001 /System/Library/CoreServices/SecurityAgent'),
      desktop_windows: ['scope=console_user', ...lines].join('\n') });
    assert.deepEqual([result.consent_dialog?.owner ?? result.consent_dialog, result.secure_input_case],
      alpha === 0 ? [null, 'login_window_unlocked'] : ['SecurityAgent', 'login_window'], String(alpha));
  }
  assert.equal(windowLines(Array(64).fill(win(1))).includes('window|more'), false);
  const many = windowLines(Array(65).fill(win(1)));
  assert.ok(many.includes('window|more') && many.length === 68);
});

// #209 added the login window and coreautha to the watched list. They must
// never use up the room a dialog needs, in the process list or the windows.
test('login window and coreautha processes and windows never push a dialog out of the lists', () => {
  const tools = ['awk', 'grep', 'head', 'sed', 'sort'].map(name => {
    const found = process.env.PATH.split(path.delimiter).map(dir => path.join(dir, name)).find(file => existsSync(file));
    assert.ok(found, `${name} is not on PATH`);
    return `${name}() { '${found}' "$@"; }`;
  });
  const processes = [`189 ${LOGIN_WINDOW}`, ...Array.from({ length: 40 }, (_, index) => `${600 + index} ${COREAUTHA}`),
    '7001 /System/Library/CoreServices/SecurityAgent'];
  // Shell functions stand in for macOS, even after the script resets PATH.
  const shell = spawnSync('/bin/sh', ['-c', [...tools, "stat() { printf 'operator\\n'; }", "id() { printf 'operator\\n'; }",
    'ioreg() { return 1; }', 'pmset() { return 1; }', `ps() { printf '%s\\n' ${processes.map(line => `'${line}'`).join(' ')}; }`,
    'osascript() { shift 4; printf \'%s\\n\' "$@"; }', DESKTOP_STATE_SCRIPT].join('\n')]);
  const sections = parseProbeOutput(shell.stdout.toString(), DESKTOP_STATE_SECTIONS);
  const [scope, ...pids] = sections.get('desktop_windows').output.split('\n');
  assert.equal(scope, 'scope=console_user');
  assert.deepEqual([pids.slice(0, 3), pids.length], [['7001', 'also', '189'], 34]);

  const at = (pid, layer) => ({ kCGWindowOwnerPID: pid, kCGWindowLayer: layer, kCGWindowBounds: { Width: 420, Height: 184 } });
  const lines = windowLines([...Array(70).fill(at(189, 2000)), at(7001, 8)], pids);
  assert.ok(lines.includes('window|7001|8|420|184|1') && lines.includes('window|more'));
  sections.set('desktop_windows', { status: 0, output: [scope, ...lines].join('\n') });
  const result = evaluateDesktopState(sections);
  assert.deepEqual(result.consent_dialog, { owner: 'SecurityAgent', kind: 'authorization' });
  assert.equal(desktopRefusal(result).code, HUMAN_CONSENT_REQUIRED_CODE);
});

test('#209: another holder is never the login window case, whatever else is true', () => {
  for (const [name, path] of [['1Password', '/Applications/1Password.app/Contents/MacOS/1Password'],
    ['KeePassXC', '/Applications/KeePassXC.app/Contents/MacOS/KeePassXC'],
    ['SecurityAgent', '/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent']]) {
    const result = state({ ...HELD, secure_input_process: `pid=189|${path}` });
    assert.deepEqual([result.secure_input_holder, result.secure_input_case], [name, 'app']);
  }
  const gone = state({ ...HELD, secure_input_process: 'pid=189|' });
  assert.deepEqual([gone.secure_input_holder, gone.secure_input_case], ['unknown_process', 'unknown']);
  const none = state({ ...HELD, ioreg_console: session({ pid: null }), secure_input_process: '' });
  assert.deepEqual([none.secure_input_holder, none.secure_input_case], [null, null]);
  const unread = state({ ...HELD, ioreg_console: '' });
  assert.deepEqual([unread.secure_input_holder, unread.secure_input_case], ['unknown', 'unknown']);
});

test('the fixed script is valid sh, reads no stdin past itself and never sends input', () => {
  const checked = spawnSync('/bin/sh', ['-n'], { input: DESKTOP_STATE_SCRIPT });
  assert.equal(checked.status, 0, checked.stderr.toString());
  // osascript would otherwise read the rest of the script from sh's stdin.
  assert.match(DESKTOP_STATE_SCRIPT, /2>\/dev\/null <\/dev\/null\n/);
  assert.doesNotMatch(DESKTOP_STATE_SCRIPT, /System Events|CGEventPost|keystroke|click|CGWindowListCreateImage|kCGWindowName/);
});

test('profile destination: explicit, then wake, then the Host helper; off when disabled or absent', () => {
  assert.deepEqual(desktopStateOptions({ desktopState: { ssh: 'op@mac' }, wake: { ssh: 'w@mac' } }), { ssh: 'op@mac' });
  assert.deepEqual(desktopStateOptions({ wake: { ssh: 'w@mac', enabled: false } }), { ssh: 'w@mac' });
  assert.deepEqual(desktopStateOptions({ hostHelper: { sshHost: 'mac-host' } }), { ssh: 'mac-host' });
  assert.equal(desktopStateOptions({ desktopState: { enabled: false }, wake: { ssh: 'w@mac' } }), null);
  assert.equal(desktopStateOptions({}), null);
  assert.equal(desktopStateOptions({ hostHelper: { sshHost: '-oProxyCommand=x' } }), null);
  assert.throws(() => desktopStateOptions({ desktopState: { ssh: '-oProxyCommand=x' } }), /desktopState/);
  assert.throws(() => desktopStateOptions({ desktopState: { enabled: 'yes' } }), /desktopState/);
});

function sentinelProbe(outputs) {
  const calls = [];
  const probe = async (destination, options) => {
    calls.push({ destination, options });
    const next = outputs.length > 1 ? outputs.shift() : outputs[0];
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next();
    return next;
  };
  return { probe, calls };
}

function recordingFactory() {
  const sent = [];
  const factory = async () => ({
    async execute(actions, { onResponse }) {
      const responses = actions.map(action => {
        sent.push(action.action);
        return { result: action.action === 'screenshot' ? { image: PNG, scaledWidth: 2, scaledHeight: 1 }
          : action.action === 'health' ? { detail: 'connected' } : { detail: `${action.action} done` } };
      });
      for (const response of responses) onResponse?.(response);
      return responses;
    },
    async close() {},
  });
  return { factory, sent };
}

test('lane refuses input under a consent dialog before connecting, keeps the lease, and still observes', async t => {
  const { probe, calls } = sentinelProbe([variant({ desktop_windows: windows(UNC_ALERT) })]);
  const { factory, sent } = recordingFactory();
  let started = 0;
  const lane = new TargetLane({ wake: { ssh: 'op@mac', enabled: false } },
    (...args) => { started++; return factory(...args); }, { desktopProbe: probe, name: 'mac' });
  t.after(() => lane.close());
  lane.acquire('owner');
  await assert.rejects(lane.execute([{ action: 'screenshot' }, { action: 'mouse_click', x: 1, y: 1 }]), error =>
    error.code === HUMAN_CONSENT_REQUIRED_CODE && error.data.owner === 'UserNotificationCenter' &&
    isPreAdmissionRefusal(error));
  assert.equal(started, 0, 'no VNC session was opened for a refused batch');
  assert.deepEqual(sent, []);
  assert.equal(lane.owner, 'owner');
  assert.ok(!lane.releasing);
  assert.equal(calls[0].destination, 'op@mac');
  assert.equal(calls[0].options.script, DESKTOP_STATE_SCRIPT);
  const [shot] = await lane.execute([{ action: 'screenshot' }]);
  assert.equal(shot.result.image, PNG);
  assert.deepEqual(shot.result.desktop_state.consent_dialog, { owner: 'UserNotificationCenter', kind: 'system_alert' });
  assert.deepEqual(sent, ['screenshot']);
  assert.equal(calls.length, 1, 'the ~2 s cache answered the screenshot');
});

test('D16: type_secret is never typed into a consent dialog', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fruitctl-desk-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const secret = 'correct horse battery staple';
  // The provider records each run: a refused batch never resolves its ref.
  const marker = path.join(dir, 'runs');
  const login = { provider: 'command', argv: [process.execPath, '-e',
    `require('fs').appendFileSync(${JSON.stringify(marker)}, 'x'); process.stdout.write(${JSON.stringify(secret)})`] };
  const { probe } = sentinelProbe([variant({ desktop_windows: windows('window|824|8|500|300|1') })]);
  const { factory, sent } = recordingFactory();
  let started = 0;
  const lane = new TargetLane({ desktopState: { ssh: 'op@mac' },
    secrets: { login } },
  (...args) => { started++; return factory(...args); }, { desktopProbe: probe });
  t.after(() => lane.close());
  await assert.rejects(lane.execute([{ action: 'type_secret', ref: 'login' }]), error => {
    assert.equal(error.code, HUMAN_CONSENT_REQUIRED_CODE);
    assert.deepEqual(error.data, { reason: 'human_consent_required', owner: 'CoreServicesUIAgent', kind: 'gatekeeper' });
    assert.ok(!JSON.stringify({ message: error.message, data: error.data, responses: error.responses }).includes(secret));
    return true;
  });
  assert.equal(started, 0);
  assert.deepEqual(sent, []);
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' }, 'the secret was never resolved');

  // A dialog that appears while the provider runs is refused before any key.
  const later = sentinelProbe([variant(), variant({ desktop_windows: windows('window|824|8|500|300|1') })]);
  const typed = recordingFactory();
  const slow = new TargetLane({ desktopState: { ssh: 'op@mac' }, secrets: { login } }, typed.factory,
    { desktopProbe: later.probe });
  t.after(() => slow.close());
  slow.desktop.ttlMs = 0;
  slow.acquire('0a0a0a0a-0b0b-4c0c-8d0d-0e0e0e0e0e0e');
  await assert.rejects(slow.execute([{ action: 'type_secret', ref: 'login' }]),
    error => error.code === HUMAN_CONSENT_REQUIRED_CODE && isPreAdmissionRefusal(error));
  assert.deepEqual(typed.sent, []);
  assert.equal(later.calls.length, 2, 'the sentinel was read again after the provider');
  assert.ok(!slow.releasing && slow.owner, 'the lease survives');
});

test('Host element actions never press or focus under a consent dialog', async t => {
  const { probe } = sentinelProbe([variant({ desktop_windows: windows('window|824|8|500|300|1') })]);
  const { factory, sent } = recordingFactory();
  let started = 0;
  const lane = new TargetLane({ desktopState: { ssh: 'op@mac' }, hostHelper: { sshHost: 'op@mac' } },
    (...args) => { started++; return factory(...args); }, { desktopProbe: probe });
  t.after(() => lane.close());
  for (const action of ['click_element', 'focus_element']) {
    await assert.rejects(lane.execute([{ action, ref: 'ax:824:0.0.1' }]),
      error => error.code === HUMAN_CONSENT_REQUIRED_CODE && error.data.owner === 'CoreServicesUIAgent');
  }
  assert.equal(started, 0);
  assert.deepEqual(sent, []);
});

test('lane caches a clear state, re-probes after the TTL, and lets input through', async t => {
  let now = 0;
  const { probe, calls } = sentinelProbe([variant()]);
  const { factory, sent } = recordingFactory();
  const lane = new TargetLane({ desktopState: { ssh: 'op@mac' } }, factory, { desktopProbe: probe });
  lane.desktop.now = () => now;
  t.after(() => lane.close());
  await lane.execute([{ action: 'key_tap', key: 'a' }]);
  await lane.execute([{ action: 'key_tap', key: 'b' }]);
  assert.equal(calls.length, 1);
  now = 2500;
  const [, health] = await lane.execute([{ action: 'key_tap', key: 'c' }, { action: 'health' }]);
  assert.equal(calls.length, 2);
  assert.deepEqual(sent, ['key_tap', 'key_tap', 'key_tap', 'health']);
  assert.equal(health.result.desktop_state.sentinel, 'ok');
  assert.equal(health.result.desktop_state.other_input_owner.owner, 'Chrome Remote Desktop');
});

test('an unreachable or slow sentinel is unknown: input proceeds, failures back off', async t => {
  const unreachable = sentinelProbe([Object.assign(new Error('ssh failed'), { code: 'preflight_unreachable' })]);
  const logs = [];
  const { factory, sent } = recordingFactory();
  const lane = new TargetLane({ desktopState: { ssh: 'op@mac' } }, factory, { desktopProbe: unreachable.probe,
    log: message => logs.push(message) });
  t.after(() => lane.close());
  await lane.execute([{ action: 'mouse_click', x: 1, y: 1 }]);
  const [health] = await lane.execute([{ action: 'mouse_move', x: 2, y: 2 }, { action: 'health' }])
    .then(responses => responses.slice(1));
  assert.deepEqual(sent, ['mouse_click', 'mouse_move', 'health']);
  assert.equal(unreachable.calls.length, 1, 'a failed probe is not retried per action');
  assert.deepEqual([health.result.desktop_state.sentinel, health.result.desktop_state.reason], ['unknown', 'probe_failed']);
  assert.equal(logs.length, 1);

  const clock = virtualTime(t);
  const slow = new DesktopSentinel({ ssh: 'op@mac', timeoutMs: 20,
    probe: () => clock.sleep(200).then(() => variant({ ioreg_console: LOCKED })) });
  assert.deepEqual([(await slow.read()).sentinel, (await slow.read()).reason], ['unknown', 'probe_timeout']);
});

test('without a destination nothing is probed or refused and observations say not_configured', async t => {
  const { factory, sent } = recordingFactory();
  const lane = new TargetLane({}, factory);
  t.after(() => lane.close());
  assert.equal(lane.desktop, null);
  const [, shot] = await lane.execute([{ action: 'mouse_click', x: 1, y: 1 }, { action: 'screenshot' }]);
  assert.deepEqual(sent, ['mouse_click', 'screenshot']);
  assert.deepEqual([shot.result.desktop_state.sentinel, shot.result.desktop_state.reason], ['unknown', 'not_configured']);
});

test('a lock reaches the MCP result as target_locked with its data, through the broker socket', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fruitctl-desk-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, 'broker.sock');
  const { probe } = sentinelProbe([variant({ ioreg_console: LOCKED })]);
  const { factory, sent } = recordingFactory();
  const broker = await createBroker({ socketPath, factory, desktopProbe: probe,
    config: { targets: { desktop: { desktopState: { ssh: 'op@mac' } } } } });
  t.after(() => broker.close());
  const client = new BrokerExecutor({ socketPath, target: 'desktop' });
  t.after(() => client.close());
  await client.opened;
  const session = new McpSession(client);
  const result = await session.command({ action: 'key_type', text: 'hello' });
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent.error, { code: TARGET_LOCKED_CODE, message: 'Target screen is locked',
    data: { reason: 'target_locked', console: 'locked' } });
  const queued = await session.queue({ actions: [{ action: 'mouse_click', x: 1, y: 1 }] });
  assert.equal(queued.structuredContent.error.code, TARGET_LOCKED_CODE);
  assert.equal(queued.structuredContent.completed, 0);
  // The refusal kept the lease; observation still works and says why.
  const health = await session.command({ action: 'health' });
  assert.match(health.content.map(item => item.text).join('\n'), /desktop state: screen locked/);
  assert.deepEqual(sent, ['health']);
  assert.equal(broker.status().targets.desktop.desktop_state.sentinel, 'ok');
  await assert.rejects(createBroker({ socketPath: path.join(dir, 'bad.sock'),
    config: { targets: { desktop: { desktopState: { ssh: '-oX' } } } } }), /desktopState/);
});

test('a hanging probe never runs a short batch into its deadline or past it', async t => {
  virtualTime(t);
  const { factory, sent } = recordingFactory();
  const lane = new TargetLane({ desktopState: { ssh: 'op@mac' } }, factory,
    { desktopProbe: () => new Promise(() => {}) });
  t.after(() => lane.close());
  lane.acquire('owner');
  // A 3 s budget leaves 1.5 s of work; the probe may take only half of it.
  const [click] = await lane.execute([{ action: 'mouse_click', x: 1, y: 1 }], { timeoutMs: 3000 });
  assert.equal(click.result.detail, 'mouse_click done');
  assert.equal(lane.owner, 'owner');
  assert.ok(!lane.releasing, 'an unknown state did not retire the lane');
  // Health waits for the probe only within its own deadline.
  const started = performance.now();
  const [health] = await lane.execute([{ action: 'health' }], { timeoutMs: 400 });
  assert.ok(performance.now() - started < 400, 'health answered inside its deadline');
  assert.equal(health.result.desktop_state.reason, 'probe_timeout');
  assert.deepEqual(sent, ['mouse_click', 'health']);
});

test('a screenshot never reports an expired sample as the current desktop state', async t => {
  let now = 0;
  const clock = virtualTime(t);
  const { probe, calls } = sentinelProbe([variant({ desktop_windows: windows(UNC_ALERT) }),
    () => clock.sleep(50).then(() => variant())]);
  const { factory } = recordingFactory();
  const lane = new TargetLane({ desktopState: { ssh: 'op@mac' } }, factory, { desktopProbe: probe });
  lane.desktop.now = () => now;
  t.after(() => lane.close());
  await assert.rejects(lane.execute([{ action: 'mouse_click', x: 1, y: 1 }]),
    error => error.code === HUMAN_CONSENT_REQUIRED_CODE);
  // A human answers the dialog; a minute later the agent looks again. The
  // probe this screenshot starts has not answered when the capture returns.
  now = 60000;
  const [shot] = await lane.execute([{ action: 'screenshot' }]);
  assert.deepEqual([shot.result.desktop_state.sentinel, shot.result.desktop_state.reason], ['unknown', 'stale']);
  assert.equal(shot.result.desktop_state.consent_dialog, 'unknown');
  await lane.desktop.inflight;
  assert.equal(calls.length, 2);
  const [next] = await lane.execute([{ action: 'screenshot' }]);
  assert.equal(next.result.desktop_state.consent_dialog, null);
});

/** An executor whose Host refuses every key_tap, as the Host route reports it. */
function refusingFactory(code) {
  const sent = [];
  const factory = async () => ({
    async execute(actions, { onResponse }) {
      const responses = [];
      for (const { action } of actions) {
        sent.push(action);
        responses.push(action === 'key_tap' ? { error: { code: -32020, message: `Host helper refused request: ${code}`,
          data: { code } } } : { result: { detail: `${action} done` } });
        onResponse?.(responses.at(-1));
        if (responses.at(-1).error) break;
      }
      return responses;
    },
    async close() {},
  });
  return { factory, sent };
}

async function refusedKey(t, code, options) {
  const { factory, sent } = refusingFactory(code);
  const lane = new TargetLane(options.profile ?? { desktopState: { ssh: 'op@mac' } }, factory, { desktopProbe: options.probe });
  t.after(() => lane.close());
  lane.acquire('owner');
  const session = new McpSession({ execute: (actions, rest) => lane.execute(actions, rest) });
  const result = await session.command({ action: 'key_tap', key: 'a' });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error.code, code);
  assert.deepEqual(sent, ['key_tap'], 'the refused key was sent to the Host once and never replayed');
  assert.ok(lane.owner === 'owner' && !lane.releasing, 'the lease survives');
  return { data: result.structuredContent.error.data, hint: result.content.at(-1).text };
}

test('#209: a Host secure_input_active refusal stands and names the holder, the case and the human step', async t => {
  const cases = [
    [HELD, 'loginwindow', 'login_window_unlocked', /another app may be the real holder\. Ask the human to quit password managers/],
    [{ ...HELD, desktop_windows: windows('window|189|2000|1440|900|1') }, 'loginwindow', 'login_window', /unlock the screen or answer its prompt/],
    [{ ...HELD, secure_input_process: 'pid=189|/Applications/KeePassXC.app/Contents/MacOS/KeePassXC' }, 'KeePassXC', 'app', /close its password field or quit it\. If the hold stays, ask them to quit password managers/],
    [{}, 'none', 'none', /No app holds Secure Input now\. A password field may have focus/],
  ];
  for (const [sections, holder, kind, step] of cases) {
    const { data, hint } = await refusedKey(t, 'secure_input_active', { probe: sentinelProbe([variant(sections)]).probe });
    assert.deepEqual(data, { secure_input_holder: holder, secure_input_case: kind });
    assert.equal(hint.split('\n')[0], `code: secure_input_active; secure_input_holder=${holder}; secure_input_case=${kind}`);
    assert.match(hint, step);
  }
  // With nothing read, the refusal keeps its general step and claims no case.
  const general = /^code: secure_input_active\nnext: Secure Input is on, or a password field has focus\. Do not type\./;
  const failed = await refusedKey(t, 'secure_input_active', { probe: sentinelProbe([new Error('ssh failed')]).probe });
  assert.match(failed.hint, general);
  const off = await refusedKey(t, 'secure_input_active', { profile: {}, probe: undefined });
  assert.match(off.hint, general);
  // No other refusal gains a holder.
  const other = await refusedKey(t, 'input_target_mismatch', { probe: sentinelProbe([variant(HELD)]).probe });
  assert.deepEqual(other.data, {});
  const results = [{ result: { detail: 'done' } }];
  assert.deepEqual(withSecureInputCase(results, state(HELD)), results);
});

test('#209: the case on a refusal comes from a probe that started after it, never from an older sample', async t => {
  const alert = { ...HELD, desktop_windows: windows(UNC_ALERT) };
  const cases = [
    ['a hold that began after the cached sample', [variant(), variant(HELD)], 'loginwindow', 'login_window_unlocked'],
    ['a prompt that appeared after the cached sample', [variant(HELD), variant(alert)], 'loginwindow', 'login_window'],
    ['a hold that ended after the cached sample', [variant(HELD), variant()], 'none', 'none'],
  ];
  for (const [name, outputs, holder, kind] of cases) {
    const { probe, calls } = sentinelProbe(outputs);
    const { data } = await refusedKey(t, 'secure_input_active', { probe });
    assert.deepEqual(data, { secure_input_holder: holder, secure_input_case: kind }, name);
    assert.equal(calls.length, 2, name);
  }
  // Any other refusal, and any success, still uses the cache.
  const other = sentinelProbe([variant(HELD)]);
  await refusedKey(t, 'input_target_mismatch', { probe: other.probe });
  assert.equal(other.calls.length, 1);
  // A failed probe keeps its back-off.
  const failing = sentinelProbe([new Error('ssh failed')]);
  await refusedKey(t, 'secure_input_active', { probe: failing.probe });
  assert.equal(failing.calls.length, 1);

  // A probe already running when the caller asks may have read too early.
  let release;
  const early = new Promise(resolve => { release = resolve; });
  const outputs = sentinelProbe([() => early, variant(HELD)]);
  const sentinel = new DesktopSentinel({ ssh: 'op@mac', probe: outputs.probe });
  void sentinel.refresh();
  const renewed = sentinel.read({ renew: true });
  release(variant());
  assert.equal((await renewed).secure_input_holder, 'loginwindow');
  assert.equal(outputs.calls.length, 2);
  // A slow second probe gives no name at all, not the older one.
  const slow = new DesktopSentinel({ ssh: 'op@mac', probe: sentinelProbe([variant(HELD), () => new Promise(() => {})]).probe });
  assert.equal((await slow.read()).secure_input_holder, 'loginwindow');
  const late = await slow.read({ renew: true, timeoutMs: 20 });
  assert.deepEqual([late.sentinel, late.reason, late.secure_input_holder], ['unknown', 'probe_timeout', 'unknown']);
});

// The probe that names the holder is for the refusal's words. The next input is
// checked against the lane's own sample, exactly as if that probe never ran.
test('#209: the probe after a refusal never lets the next input past a lock', async t => {
  const open = variant(HELD);
  const locked = variant({ ...HELD, ioreg_console: session({ locked: '"IOConsoleLocked" = Yes' }) });
  const fail = () => { throw new Error('ssh failed'); };
  // [what happens, when the Host refuses the first key, what a probe started at `ms` reads, later inputs]
  const sequences = [
    ['the probe fails', 500, ms => ms < 500 ? open : ms < 1000 ? fail() : locked, [2600, 9000]],
    ['the probe hangs', 500, ms => ms < 500 ? open : ms < 1000 ? new Promise(() => {}) : locked, [2600, 9000]],
    ['the probe reads an open screen just before the lock', 1000, ms => ms < 1500 ? open : locked, [2500, 4600]],
    ['the first sample failed too and its back-off is over', 10500, ms => ms < 10600 ? fail() : locked, [10700, 12800]],
  ];
  for (const [name, refusedAt, desktop, inputs] of sequences) {
    let now = 0;
    const { factory, sent } = refusingFactory('secure_input_active');
    const lane = new TargetLane({ desktopState: { ssh: 'op@mac' }, hostHelper: { sshHost: 'op@mac' } }, async () => {
      const executor = await factory();
      return { ...executor, execute: (...args) => { if (!sent.length) now = refusedAt; return executor.execute(...args); } };
    }, { desktopProbe: async () => desktop(now) });
    t.after(() => lane.close());
    lane.desktop.now = () => now;
    const [first] = await lane.execute([{ action: 'key_tap', key: 'a' }]);
    assert.equal(first.error.data.code, 'secure_input_active', name);
    const outcomes = [];
    for (const at of inputs) {
      now = at;
      outcomes.push(await lane.execute([{ action: 'click_element', ref: 'ax:824:0.0.1' }])
        .then(() => 'sent', error => error.code));
    }
    assert.deepEqual([outcomes, sent], [[TARGET_LOCKED_CODE, TARGET_LOCKED_CODE], ['key_tap']], name);
  }
});

test('#209: when that probe fails, health in the refused batch still reports the lane sample', async t => {
  const { probe } = sentinelProbe([variant(HELD), new Error('ssh failed')]);
  const { factory } = refusingFactory('secure_input_active');
  const lane = new TargetLane({ desktopState: { ssh: 'op@mac' } }, factory, { desktopProbe: probe });
  t.after(() => lane.close());
  const [health, refused] = await lane.execute([{ action: 'health' }, { action: 'key_tap', key: 'a' }]);
  assert.deepEqual([health.result.desktop_state.sentinel, health.result.desktop_state.locked], ['ok', false]);
  assert.deepEqual(refused.error.data, { code: 'secure_input_active' }, 'the older sample is not used to name a holder');
});

test('health says clear only when the lock, the display and every window were read', async () => {
  const quiet = { pmset_assertions: '', remote_input_processes: 'read=ok' };
  const line = async (replacements, action = 'health') => (await new McpSession({ async execute() {
    return [{ result: { detail: 'connected', image: PNG, scaledWidth: 2, scaledHeight: 1,
      desktop_state: state({ ...quiet, ...replacements }) } }];
  } }).command({ action })).content.filter(item => item.text?.startsWith('desktop state')).at(-1)?.text;
  assert.equal(await line({}), 'desktop state: clear');
  const unread = names => `desktop state: unknown (not fully read: ${names})`;
  assert.equal(await line({ desktop_windows: windows('window|1925|8|420|184|0.8999999761581421') }), unread('windows'));
  assert.equal(await line({ desktop_windows: windows('window|more') }), unread('windows'));
  assert.equal(await line({ desktop_windows: 'scope=other_user' }), unread('display, windows'));
  assert.equal(await line({ ioreg_console: '' }), unread('screen lock'));
  assert.equal(await line({ ioreg_console: LOCKED, desktop_windows: windows('window|more') }),
    'desktop state: screen locked; unknown (not fully read: windows)');
  // A window that was read still counts, and a screenshot speaks only of what it knows.
  assert.match(await line({ desktop_windows: windows('window|more', UNC_ALERT) }), /^desktop state: system_alert dialog from UserNotificationCenter on screen; input is refused until a human answers it$/);
  assert.equal(await line({ desktop_windows: windows('window|more') }, 'screenshot'), undefined);
});

test('#209: health names the Secure Input holder, the case and the evidence for another input owner', async () => {
  const line = async desktop => (await new McpSession({ async execute() {
    return [{ result: { detail: 'connected', desktop_state: desktop } }];
  } }).command({ action: 'health' })).content.at(-1).text;
  const quiet = { ...HELD, pmset_assertions: '', remote_input_processes: 'read=ok' };
  assert.equal(await line(state(quiet)), 'desktop state: Secure Input held by loginwindow on an unlocked desktop where ' +
    'another app may be the real holder, so ask the human to quit password managers such as KeePassXC');
  assert.equal(await line(state({ ...quiet, ioreg_console: session({ locked: '"IOConsoleLocked" = Yes' }) })),
    'desktop state: screen locked; Secure Input held by loginwindow, so ask the human to unlock the screen or answer its prompt');
  assert.equal(await line(state({ ...quiet, secure_input_process: 'pid=189|/Applications/1Password.app/Contents/MacOS/1Password' })),
    'desktop state: Secure Input held by 1Password, so ask the human to close its password field or quit it, ' +
    'then to quit password managers such as KeePassXC if the hold stays');
  // An older broker sends no case: the name stands alone.
  const { secure_input_case: _case, ...older } = state(quiet);
  assert.equal(await line(older), 'desktop state: Secure Input held by loginwindow');
  // A process that only runs is not called an active owner.
  const running = state({ pmset_assertions: '' });
  assert.deepEqual(running.other_input_owner, { owner: 'Chrome Remote Desktop', evidence: ['process'] });
  assert.equal(await line(running), 'desktop state: remote desktop host running, no session seen: Chrome Remote Desktop');
  assert.equal(await line(state()), 'desktop state: other input owner: Chrome Remote Desktop (evidence: process, assertion, input)');
});
