// SPDX-License-Identifier: MIT
// TIN-4285: the agent reads a failed result's text, not its structuredContent.
// A registered error code adds one text block to that result: the code, a
// bounded line of allowlisted data and one next step. docs/architecture.md
// registers every code; test/fruitctl-mcp.test.js fails when one has no step.

const SNAPSHOT = 'Take a new ax_snapshot and use a ref from it.';
const NO_COORDINATES = 'Report it, or ask the operator before clicking by coordinates.';
const NOT_DELIVERED = 'Nothing was delivered. Retry once. If that fails, report the code and wait.';
const IN_FLIGHT = 'Work may have run and was not replayed. Report it and ask the operator to reconnect.';
const RELAY = 'The relay could not start. Report it and ask the operator.';
const RELAY_ABSENT = 'Report it and ask the operator. Do not retry it in a loop or restart anything.';
const ACCESSIBILITY = 'Ask the operator to grant FruitctlHost Accessibility.';
// A per-step refusal speaks for its own step. In an action_queue, earlier
// steps may have sent input, so a resent queue would repeat them.
const STEP_UNSENT = 'This step sent no input. If it was part of a queue, earlier steps may have.';
const FROM_STEP = 'retry from the failed step';

// One next step per registered code. Untyped codes have none.
export const ERROR_HINTS = Object.freeze({
  '-32700': 'The request line was not JSON. Report it as a fruitctl bug.',
  '-32600': 'The request was invalid or too long. Send a smaller request.',
  '-32601': 'The target does not know this action. Check the action name.',
  '-32602': 'The target refused the parameters. Check them against the tool schema.',
  '-32603': 'The target failed internally. Take a screenshot, then report the code.',
  '-32010': 'No fresh frame arrived. Take one more screenshot before any input.',
  '-32011': `${STEP_UNSENT} Fix what reason names, then ${FROM_STEP}.`,
  '-32012': 'The expected change or settling did not happen. Take a screenshot to see the screen.',
  '-32013': `${STEP_UNSENT} Wait remaining_ms, then ${FROM_STEP}.`,
  '-32014': 'The clipboard read failed or is off. Do not retry. Ask the operator if you need it.',
  '-32020': `The Host refused this step. Take a screenshot, then ${FROM_STEP}.`,
  unsupported_action: 'This backend does not offer the action. Use another action.',
  unsupported_on_route: 'This action needs the other route. Use one this route offers, or ask the operator.',
  unsupported_expectation: 'Remove expect from this step and check the result with a screenshot.',
  invalid_deadline: 'The call deadline was invalid. Retry with the default deadline.',
  target_idle_retiring: 'The idle connection is closing. Retry the call once.',
  clipboard_read_disabled: 'Clipboard reading is off for this target. Do not retry. Ask the operator if you need it.',
  invalid_secret_request: 'Send type_secret with ref and optional x and y only.',
  secret_ref_not_allowed: "Use a ref from this target's secrets list, or ask the operator.",
  secret_unavailable: 'The secret provider failed. Do not retry. Ask the operator.',
  human_stop_latched: 'The human pressed Stop. Send no more input and ask the human.',
  human_consent_required: 'Ask the human to answer the dialog. Do not click it. Then take a screenshot.',
  target_locked: 'Ask the human to unlock the target. Never type a password.',
  display_asleep: 'No current pixels exist. Ask the human. Do not wake the Mac with input.',
  accessibility_permission_required: ACCESSIBILITY,
  stale_ref: SNAPSHOT,
  ax_unreachable: NO_COORDINATES,
  ax_action_unsupported: NO_COORDINATES,
  capture_target_unavailable: 'No target app is running. Ask the operator to start it, then take a screenshot.',
  capture_scope_unsupported: 'This FruitctlHost cannot apply the capture scope. Ask the operator.',
  accessibility_root_unavailable: 'The snapshot root is absent. Take ax_snapshot with another root.',
  credential_unavailable: 'The VNC credential provider failed. Stop and ask the operator.',
  release_unconfirmed: 'Do not repeat input. Wait 30 seconds and take one screenshot. If that fails too, ask the operator '
    + 'to run fruitctl reconcile --target PROFILE on the broker host.',
  invalid_input: 'Nothing was sent. Fix the fields, coordinates, keys, text or scroll and retry.',
  host_busy: 'Another session holds the Host. Nothing was sent. Wait, then retry once.',
  agent_idle_released: 'The Host ended the idle lane. Take a screenshot to begin a new lane.',
  input_target_not_allowed: "Set app to one of the target's hostInput.applications.",
  input_disabled: 'Ask the human to turn on agent input in the FruitctlHost menu.',
  input_permission_required: ACCESSIBILITY,
  secure_input_active: 'Secure Input is on, or a password field has focus. Do not type. Ask the human. Health names the holder.',
  input_target_mismatch: `Another app or window is in front. Take a screenshot, then ${FROM_STEP}.`,
  input_window_mismatch: 'Another window is under the pointer. Take a screenshot and aim inside the target.',
  operator_input_detected: `The human is using the Mac. Wait, take a screenshot, then ${FROM_STEP}.`,
  operator_input_monitor_unavailable: 'Ask the operator to grant FruitctlHost Input Monitoring.',
  input_focus_unavailable: 'No text field has focus. Click into a field of the target, then type.',
  input_system_shortcut: 'macOS owns this key combination. Use a menu of the target instead.',
  input_screen_edge: `${STEP_UNSENT} Aim away from the screen corner or the Dock edge.`,
  input_interrupted: 'Some events were posted. Take a screenshot before anything else. Never replay.',
  reconcile_refused: 'The lane is closing, busy or changed, or a proof is still running. Wait 10 seconds, then ask '
    + 'the operator to retry.',
  reconcile_unsupported: 'Ask the operator to restart the reconciled broker.',
  broker_unavailable: NOT_DELIVERED,
  bridge_unreachable: NOT_DELIVERED,
  bridge_auth_refused: 'The SSH bridge refused authentication. Report it and ask the operator.',
  bridge_host_key: 'The SSH bridge refused the host key. Report it and ask the operator.',
  bridge_command_missing: 'The bridge command is missing on the Mac. Report it and ask the operator.',
  bridge_attach_failed: NOT_DELIVERED,
  bridge_broker_unavailable: NOT_DELIVERED,
  bridge_protocol: IN_FLIGHT,
  bridge_lost: 'Work may have run and was not replayed. Take a screenshot before repeating anything.',
  bridge_unconfirmed: IN_FLIGHT,
  relay_config: RELAY,
  relay_listener_failed: RELAY,
  // The tool layer refuses invalid_arguments before any step runs, so a queue
  // that carries it sent nothing. Only the computer alias raises unsupported_key.
  invalid_arguments: 'Nothing was sent. Fix the arguments the message names, then call again.',
  unsupported_key: 'Nothing was sent. Use a key name the alias maps, or ask the operator.',
  // fruitctl relay --health reports these with state absent: the relay is
  // absent, silent or not a relay. Starting it is the operator's call.
  relay_unavailable: `No relay listens on the socket. ${RELAY_ABSENT}`,
  relay_unresponsive: `The relay socket gave no health answer. ${RELAY_ABSENT}`,
  not_a_relay: `The socket is not a Fruitctl relay. ${RELAY_ABSENT}`,
});

// #209: the next step for secure_input_active by the case the broker's
// sentinel read. Without a case the step above stands. Every one is a refusal,
// and macOS can name the wrong app, so none treats the name as proof.
export const SECURE_INPUT_HINTS = Object.freeze({
  none: 'No app holds Secure Input now. A password field may have focus. Do not type. Ask the human.',
  app: 'Do not type. Health names an app. Ask the human to close its password field or quit it. If the hold stays, '
    + 'ask them to quit password managers such as KeePassXC.',
  login_window: 'Do not type. Ask the human to unlock the screen or answer its prompt. Never type a password.',
  login_window_unlocked: 'Do not type. The screen is unlocked, so another app may be the real holder. Ask the human '
    + 'to quit password managers such as KeePassXC. Locking may not clear it.',
});

// Data keys each code may show. Values are numbers or short tokens, never
// screen text, window titles, bundle identifiers, paths, refs or secret names.
// secure_input_holder is the one value that names an app the human runs: the
// process name macOS gives, without its path.
const REASON = Object.freeze(['reason']);
const DATA_KEYS = Object.freeze({
  '-32010': REASON, '-32011': REASON, '-32012': REASON, '-32014': REASON,
  '-32013': Object.freeze(['reason', 'remaining_ms']),
  secret_unavailable: REASON,
  human_consent_required: Object.freeze(['owner', 'kind']),
  target_locked: Object.freeze(['console']),
  secure_input_active: Object.freeze(['secure_input_holder', 'secure_input_case']),
  input_interrupted: Object.freeze(['reason', 'posted_events', 'released_events', 'entry_step',
    'entry_posted_events', 'steps_performed', 'steps']),
  broker_unavailable: REASON, bridge_unreachable: REASON, bridge_auth_refused: REASON, bridge_host_key: REASON,
  bridge_command_missing: REASON, bridge_attach_failed: REASON, bridge_broker_unavailable: REASON,
  bridge_protocol: REASON, bridge_lost: REASON, bridge_unconfirmed: REASON,
});
// Enumerated reasons and the sentinel's watched process names are single
// tokens. A space, slash, dot or colon means free text, so it is dropped. A
// Secure Input holder with a space in its name is dropped too, and health
// still names it. TOKEN checks shape, not membership. secure_input_holder can
// be any process name. Every other source today sends a fixed set, but a
// legacy or future native peer could send any single word, and it would show.
// Each code's known set would close that; it is not checked here.
const TOKEN = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;

/** The registered code as the table keys it, or undefined for an untyped or
 * unknown code. Integer codes are JSON-RPC; string codes are lower snake case. */
export function registeredCode(code) {
  const key = Number.isInteger(code) ? String(code) : typeof code === 'string' && /^[a-z]/.test(code) ? code : undefined;
  return key !== undefined && Object.hasOwn(ERROR_HINTS, key) ? key : undefined;
}

/** The allowlisted data for a registered code, or undefined. */
export function boundedErrorData(code, data) {
  const keys = DATA_KEYS[registeredCode(code)];
  if (!keys || !data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const kept = Object.fromEntries(keys.filter(key => Number.isFinite(data[key]) ||
    (typeof data[key] === 'string' && TOKEN.test(data[key]))).map(key => [key, data[key]]));
  return Object.keys(kept).length ? kept : undefined;
}

/** Two lines for a registered code: `code: X; key=value` and `next: step`.
 * Undefined for an untyped error, which stays message-only. */
export function errorHint(code, data) {
  const key = registeredCode(code);
  if (key === undefined) return undefined;
  const bounded = boundedErrorData(code, data) ?? {};
  const fields = Object.entries(bounded).map(([name, value]) => `${name}=${value}`);
  const secureCase = key === 'secure_input_active' ? bounded.secure_input_case : undefined;
  const next = Object.hasOwn(SECURE_INPUT_HINTS, secureCase ?? '') ? SECURE_INPUT_HINTS[secureCase] : ERROR_HINTS[key];
  return `code: ${key}${fields.length ? `; ${fields.join('; ')}` : ''}\nnext: ${next}`;
}
