// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer, McpSession, expandQueue } from '../lib/mcp/server.js';
import { registeredCode } from '../lib/mcp/hints.js';
import { NdjsonParser, ResponseBudget, responseMetadata, validateResponse,
  encodeRequest, MAX_REQUEST_FRAME_BYTES } from '../lib/mcp/protocol.js';
import { virtualTime } from './support/virtual-time.mjs';

const success = (result = {}) => ({ result });
// Fake executors declare no route; the session labels them unknown.
const undeclared = { route: 'unknown', indicator: 'unknown' };
// A failed batch names its first failure in the shared {code?, message, data?} shape.
const failedAt = (failedIndex, error, completed = failedIndex - 1) =>
  ({ completed, failedIndex, error, ...undeclared });

test('framing preserves split UTF-8, multiple frames and CRLF without logging payloads', () => {
  const received = [];
  const parser = new NdjsonParser((value) => received.push(value));
  const bytes = Buffer.from('{"result":{"detail":"π 🍇"}}\r\n\n{"result":{}}\n');
  for (const byte of bytes) parser.push(Buffer.from([byte]));
  parser.end();
  assert.deepEqual(received, [success({ detail: 'π 🍇' }), success()]);
});

test('framing bounds unterminated frames and refuses invalid UTF-8 or partial EOF', () => {
  const bounded = new NdjsonParser(() => {}, { maxFrameBytes: 8 });
  bounded.push(Buffer.from('12345678'));
  assert.throws(() => bounded.push(Buffer.from('9')), /byte limit/);
  assert.equal(bounded.buffer.length, 0);
  bounded.push(Buffer.from('{"result":{}}\n'));
  const invalid = new NdjsonParser(() => {});
  assert.throws(() => invalid.push(Buffer.from([0xff, 10])), /Invalid daemon protocol frame/);
  assert.equal(invalid.buffer.length, 0);
  const partial = new NdjsonParser(() => {});
  partial.push(Buffer.from('{'));
  assert.throws(() => partial.end(), /Incomplete/);
  assert.equal(partial.buffer.length, 0);
});

test('stopping a parser callback prevents processing a coalesced successor frame', () => {
  const received = [];
  const parser = new NdjsonParser((response) => { received.push(response); return false; });
  parser.push(Buffer.from('{"result":{}}\nmalformed private tail\n'));
  assert.deepEqual(received, [success()]);
  assert.equal(parser.buffer.length, 0);
  parser.push(Buffer.from('malformed later chunk\n'));
  parser.end();
});

test('response budget exactly counts escaped JSON and UTF-8 without duplicating image buffers', () => {
  const responses = [
    { result: { image: 'A'.repeat(100), detail: 'π 🍇 \u0000 \b \t \n \f \r " \\ \ud800 \udfff',
      nested: [null, undefined, -0, 1e30, true, false, { absent: undefined, detail: '🍇' }] } },
    { error: { code: -1, message: 'refused' } },
  ];
  const bytes = Buffer.byteLength(JSON.stringify(responses));
  const budget = new ResponseBudget({ maxBytes: bytes, maxResponses: 2 });
  assert.equal(budget.add(responses[0]), responses[0]);
  budget.add(responses[1]);
  assert.equal(budget.bytes, bytes);
  assert.equal(budget.count, 2);
  assert.throws(() => budget.add(success()), /count exceeds/);
  assert.equal(budget.bytes, bytes);
  const tooSmall = new ResponseBudget({ maxBytes: bytes - 1 });
  tooSmall.add(responses[0]);
  const before = tooSmall.bytes;
  assert.throws(() => tooSmall.add(responses[1]), /byte limit/);
  assert.equal(tooSmall.bytes, before);
  assert.equal(tooSmall.count, 1);
  assert.deepEqual(responseMetadata(responses[0]).result.nested, responses[0].result.nested);
  assert.equal(Object.hasOwn(responseMetadata(responses[0]).result, 'image'), false);
});

test('response budget rejects cycles and non-JSON objects before retaining them', () => {
  const budget = new ResponseBudget();
  const cycle = {}; cycle.self = cycle;
  for (const response of [cycle, { result: { at: new Date() } }, { result: { value: 1n } }]) {
    assert.throws(() => budget.add(response), /Invalid response JSON/);
    assert.equal(budget.count, 0);
    assert.equal(budget.bytes, 2);
  }
});

test('response validation refuses malformed success, errors and half geometry', () => {
  for (const value of [null, [], {}, { result: null }, { result: {}, error: { code: 1, message: 'x' } },
    success({ scaledWidth: 100 }), success({ scaledWidth: -1, scaledHeight: 100 }),
    success({ detail: 42 }), { error: { code: 1, message: {} } }]) {
    assert.throws(() => validateResponse(value), /response shape/);
  }
  assert.deepEqual(validateResponse(success({ detail: 'OK', capture: { generation: 2 } })),
    success({ detail: 'OK', capture: { generation: 2 } }));
});

test('request framing limits paste payloads by UTF-8 bytes before executor input', () => {
  assert.equal(JSON.parse(encodeRequest({ method: 'paste', params: { text: 'π\n🍇' } })).params.text, 'π\n🍇');
  assert.throws(() => encodeRequest({ method: 'paste',
    params: { text: '🍇'.repeat(MAX_REQUEST_FRAME_BYTES / 4) } }), /request exceeds byte limit/);
});

test('real MCP publishes five descriptions and keeps coordinate schemas stable across configure/reset', async (t) => {
  const calls = [];
  let max = 1280;
  const executor = {
    async execute(actions) {
      calls.push(actions);
      return actions.map((input) => {
        if (input.action === 'configure') max = input.reset ? 1280 : input.max_dimension;
        return success({ detail: 'OK', scaledWidth: max, scaledHeight: max / 2,
          ...(input.reset ? { timing: { max_dimension: max } } : {}) });
      });
    },
  };
  const { server, session } = createMcpServer({ executor });
  const client = new Client({ name: 'offline-fruitctl-fixture', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const before = await client.listTools();
  assert.deepEqual(before.tools.map((tool) => tool.name), ['vnc_command', 'action_queue', 'task_complete', 'task_failed', 'computer']);
  assert.ok(before.tools.every((tool) => typeof tool.description === 'string' && tool.description.length > 20));
  assert.match(before.tools[0].description, /current scaled display/);
  assert.match(before.tools[1].description, /30-second/);
  const command = (arguments_) => client.callTool({ name: 'vnc_command', arguments: arguments_ });
  await command({ action: 'configure', max_dimension: 3840 });
  const moved = await command({ action: 'mouse_move', x: 3000, y: 1000 });
  assert.notEqual(moved.isError, true);
  assert.deepEqual(session.display, { width: 3840, height: 1920 });
  await command({ action: 'configure', reset: true });
  assert.deepEqual(session.display, { width: 1280, height: 640 });
  assert.deepEqual((await client.listTools()).tools, before.tools);
  const missing = await command({ action: 'mouse_click' });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /Missing x/);
  assert.equal(calls.length, 3);
});

test('queue is one executor operation and first daemon error reports completed actions', async () => {
  let invocations = 0;
  const session = new McpSession({ async execute(actions, options) {
    invocations++;
    assert.equal(actions.length, 3);
    assert.ok(options.timeoutMs > 0 && options.timeoutMs < 30000,
      'the executor budget leaves a return margin inside the 30-second tool deadline');
    return [success({ detail: 'clicked' }), { error: { code: -32000, message: 'key refused' } }];
  } });
  const result = await session.queue({ actions: [
    { action: 'mouse_click', x: 1, y: 1 }, { action: 'key_tap', key: 'tab' }, { action: 'wait' },
  ] });
  assert.equal(invocations, 1);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, failedAt(2, { code: -32000, message: 'key refused' }));
  assert.match(result.content[0].text, /\[1\] mouse_click: clicked\n\[2\] key_tap: ERROR/);
});

test('queue transport failure retains partial progress and incomplete success is an error', async () => {
  const actions = [{ action: 'wait' }, { action: 'wait' }];
  const failed = new McpSession({ async execute() {
    const error = new Error('transport disconnected');
    error.responses = [success({ detail: 'first finished' })];
    throw error;
  } });
  const result = await failed.queue({ actions });
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, failedAt(2, { message: 'transport disconnected' }));
  assert.match(result.content[0].text, /first finished/);
  const incomplete = await new McpSession({ async execute() { return [success()]; } }).queue({ actions });
  assert.equal(incomplete.isError, true);
  assert.match(incomplete.content[0].text, /incomplete batch results/);
});

test('MCP admits aggregate response bytes and refuses oversized or malformed partial results', async () => {
  const actions = [{ action: 'wait' }, { action: 'wait' }];
  let aborted = false;
  const responses = [success({ image: 'A'.repeat(64), detail: 'first finished' }),
    success({ image: 'A'.repeat(64), detail: 'second finished' })];
  const session = new McpSession({ async execute(_, { signal, onResponse }) {
    signal.addEventListener('abort', () => { aborted = true; });
    for (const response of responses) onResponse(response);
    return responses;
  } }, { maxBatchResponseBytes: 150 });
  const result = await session.queue({ actions });
  assert.equal(result.isError, true);
  assert.equal(aborted, true);
  assert.deepEqual(result.structuredContent, failedAt(2, { message: 'Batch response exceeds byte limit' }));
  assert.match(result.content[0].text, /Batch response exceeds byte limit/);
  const malformed = new McpSession({ async execute() {
    const error = new Error('lost transport');
    error.responses = [success({ detail: 'first finished' }), { result: { detail: {} } }];
    throw error;
  } });
  const partial = await malformed.queue({ actions });
  assert.equal(partial.isError, true);
  assert.deepEqual(partial.structuredContent, failedAt(2, { message: 'Invalid daemon response shape' }));
  assert.match(partial.content[0].text, /Invalid daemon response shape/);
});

test('MCP progress limits cancel the executor before excess metadata can be retained', async () => {
  let aborted = false;
  const session = new McpSession({ async execute(_, { signal, onResponse }) {
    signal.addEventListener('abort', () => { aborted = true; });
    onResponse(success({ detail: 'first finished' }));
    onResponse(success({ detail: 'A'.repeat(150) }));
    return [];
  } }, { maxBatchResponseBytes: 100 });
  const result = await session.queue({ actions: [{ action: 'wait' }, { action: 'wait' }] });
  assert.equal(aborted, true);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, failedAt(2, { message: 'Batch response exceeds byte limit' }));
});

test('batch deadline includes every action, aborts executor and keeps completed progress', async t => {
  virtualTime(t);
  let aborted = false;
  const session = new McpSession({ execute(_, { signal, onResponse }) {
    onResponse(success({ detail: 'first finished' }));
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    return new Promise(() => {});
  } }, { timeoutMs: 20 });
  const result = await session.queue({ actions: [{ action: 'wait' }, { action: 'wait' }] });
  assert.equal(aborted, true);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, failedAt(2, { message: 'Tool request timed out after 20ms' }));
  assert.match(result.content[0].text, /timed out after 20ms/);
});

test('client cancellation reaches executor and pre-cancelled calls cannot execute input', async () => {
  const controller = new AbortController();
  let calls = 0;
  let aborted = false;
  const session = new McpSession({ execute(_, { signal }) {
    calls++;
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    return new Promise(() => {});
  } });
  const pending = session.command({ action: 'wait' }, controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  assert.equal((await pending).isError, true);
  assert.equal(aborted, true);
  assert.equal((await session.command({ action: 'wait' }, controller.signal)).isError, true);
  assert.equal(calls, 1);
});

test('real MCP cancellation notification aborts the executor operation', async (t) => {
  let started;
  let aborted;
  const entered = new Promise((resolve) => { started = resolve; });
  const cancelled = new Promise((resolve) => { aborted = resolve; });
  const { server } = createMcpServer({ executor: { execute(_, { signal }) {
    signal.addEventListener('abort', aborted, { once: true });
    started();
    return new Promise(() => {});
  } } });
  const client = new Client({ name: 'offline-cancellation-fixture', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const controller = new AbortController();
  const operation = client.callTool({ name: 'vnc_command', arguments: { action: 'wait' } }, undefined,
    { signal: controller.signal });
  await entered;
  controller.abort();
  await assert.rejects(operation);
  await cancelled;
});

test('real MCP image responses retain PNG content and admitted geometry metadata', async (t) => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBXsAAAAASUVORK5CYII=';
  const { server } = createMcpServer({ executor: { async execute() {
    return [success({ image: png, scaledWidth: 1, scaledHeight: 1,
      capture: { generation: 2, allocation: 3 } })];
  } } });
  const client = new Client({ name: 'offline-image-fixture', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const result = await client.callTool({ name: 'vnc_command', arguments: { action: 'screenshot' } });
  assert.deepEqual(result.content, [{ type: 'image', data: png, mimeType: 'image/png' }]);
  assert.equal(result.structuredContent.scaledWidth, 1);
  assert.equal(Object.hasOwn(result.structuredContent, 'image'), false);
  assert.deepEqual(result.structuredContent.capture, { generation: 2, allocation: 3 });
});

test('real MCP errors keep native stale_screen code and data beside the compatible text and D7 labels', async (t) => {
  const diagnostics = { connection_generation: 1, allocations: 1, unanswered_full_requests: 1,
    auto_rearm_observed: 0, finished_updates: 0, rectangles: 0, complete: true, phase: 'idle' };
  const message = `No fresh complete framebuffer update within 5 seconds; diagnostics=${JSON.stringify(diagnostics)}`;
  const stale = { code: -32010, message, data: { reason: 'server_silent', diagnostics } };
  const { server, session } = createMcpServer({ executor: { async execute(actions) {
    return actions.length === 1 ? [{ error: stale }]
      : [success({ detail: 'OK' }), { error: stale }];
  } } });
  const client = new Client({ name: 'offline-stale-screen-fixture', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const result = await client.callTool({ name: 'vnc_command', arguments: { action: 'screenshot' } });
  assert.equal(result.isError, true);
  // TIN-4285: the first block is unchanged; the registered code adds a hint
  // block with its enumerated reason and no diagnostics object.
  assert.deepEqual(result.content, [{ type: 'text', text: `Error: ${message}` }, { type: 'text',
    text: 'code: -32010; reason=server_silent\nnext: No fresh frame arrived. Take one more screenshot before any input.' }]);
  assert.deepEqual(result.structuredContent, { error: stale, ...undeclared });
  const queued = await session.queue({ actions: [{ action: 'wait' }, { action: 'screenshot' }] });
  assert.equal(queued.isError, true);
  assert.deepEqual(queued.structuredContent, failedAt(2, stale));
  // Untyped native errors keep their code; transport failures carry their message only.
  const plain = await new McpSession({ async execute() {
    return [{ error: { code: -32000, message: 'key refused' } }];
  } }).command({ action: 'wait' });
  assert.deepEqual(plain.structuredContent, { error: { code: -32000, message: 'key refused' }, ...undeclared });
  const thrown = await new McpSession({ async execute() { throw new Error('transport disconnected'); } })
    .command({ action: 'wait' });
  assert.deepEqual(thrown, { content: [{ type: 'text', text: 'Error: transport disconnected' }], isError: true,
    structuredContent: { error: { message: 'transport disconnected' }, ...undeclared } });
  // A typed error at the failing index outranks a transport failure reported with it.
  const both = await new McpSession({ async execute() {
    const error = new Error('transport disconnected');
    error.responses = [success({ detail: 'OK' }), { error: stale }];
    throw error;
  } }).queue({ actions: [{ action: 'wait' }, { action: 'screenshot' }] });
  assert.deepEqual(both.structuredContent, failedAt(2, stale));
});

test('real MCP errors keep native input_not_ready code and remaining_ms', async () => {
  const notReady = { code: -32013, message: 'Input not ready: the server ignores input for 1700 ms more after connecting',
    data: { reason: 'input_not_ready', remaining_ms: 1700 } };
  const session = new McpSession({ async execute(actions) {
    return actions.length === 1 ? [{ error: notReady }] : [success({ detail: 'OK' }), { error: notReady }];
  } });
  const single = await session.command({ action: 'key_tap', key: 'tab' });
  assert.equal(single.isError, true);
  assert.deepEqual(single.structuredContent, { error: notReady, ...undeclared });
  const queued = await session.queue({ actions: [{ action: 'screenshot' }, { action: 'key_tap', key: 'tab' }] });
  assert.deepEqual(queued.structuredContent, failedAt(2, notReady));
});

test('real MCP task outcomes await ownership release and refuse completion when release fails', async (t) => {
  let entered;
  let acknowledge;
  const releasing = new Promise((resolve) => { entered = resolve; });
  const released = new Promise((resolve) => { acknowledge = resolve; });
  let releases = 0;
  const { server } = createMcpServer({ executor: {
    async execute() { return [success()]; },
    async release() {
      releases++;
      if (releases === 1) { entered(); await released; }
      if (releases === 3) throw new Error('Ownership release unconfirmed');
    },
  } });
  const client = new Client({ name: 'offline-release-fixture', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  let completed = false;
  const pending = client.callTool({ name: 'task_complete', arguments: { summary: 'observed setting changed' } })
    .then((result) => { completed = true; return result; });
  await releasing;
  assert.equal(completed, false);
  acknowledge();
  assert.equal((await pending).content[0].text, 'observed setting changed');
  const failed = await client.callTool({ name: 'task_failed', arguments: { reason: 'pixels unavailable' } });
  assert.equal(failed.isError, true);
  assert.equal(failed.content[0].text, 'pixels unavailable');
  const unconfirmed = await client.callTool({ name: 'task_complete', arguments: { summary: 'must not claim completion' } });
  assert.equal(unconfirmed.isError, true);
  assert.match(unconfirmed.content[0].text, /Ownership release unconfirmed/);
  assert.equal(releases, 3);
});

test('MCP ownership release has an ordinary deadline and cancellation cannot report completion', async t => {
  virtualTime(t);
  let aborted = false;
  const executor = { execute() {}, release({ signal, timeoutMs }) {
    assert.ok(timeoutMs > 0 && timeoutMs < 20, 'release leaves a return margin inside the tool deadline');
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    return new Promise(() => {});
  } };
  const session = new McpSession(executor, { timeoutMs: 20 });
  await assert.rejects(session.release(), /Ownership release timed out after 20ms/);
  assert.equal(aborted, true);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(session.release(controller.signal), /cancelled/);
});

// ── Observation v2 (TIN-6598) ──────────────────────────────────────────

const region = { x: 10, y: 20, width: 30, height: 40 };

test('queue expands expectations into private fresh-capture primitives within one executor operation', async () => {
  const steps = [
    { action: 'mouse_click', x: 1, y: 1, expect: { change_in: region, stable_ms: 300 } },
    { action: 'key_tap', key: 'tab' },
    { action: 'key_tap', key: 'enter', expect: { stable_ms: 200, timeout_ms: 1000 } },
  ];
  const { actions, owners } = expandQueue(steps);
  assert.deepEqual(actions, [
    { action: 'expect_baseline' },
    { action: 'mouse_click', x: 1, y: 1 },
    { action: 'expect_change', ...region, timeout_ms: 3000 },
    { action: 'wait_for_stable', stable_ms: 300, timeout_ms: 3300 },
    { action: 'key_tap', key: 'tab' },
    { action: 'key_tap', key: 'enter' },
    { action: 'wait_for_stable', stable_ms: 200, timeout_ms: 1200 },
  ]);
  assert.deepEqual(owners.map(({ step }) => step), [0, 0, 0, 0, 1, 2, 2]);
  let invocations = 0;
  const session = new McpSession({ async execute(native) {
    invocations++;
    assert.deepEqual(native, actions);
    return native.map(({ action }) => success(action === 'expect_change'
      ? { detail: 'changeObserved: true', diff: { changed: true, changed_ratio: 0.25 } }
      : action === 'wait_for_stable'
        ? { detail: 'stable', stable: { stable_for_ms: 310, elapsed_ms: 900, captures: 6 } }
        : { detail: 'OK' }));
  } });
  const result = await session.queue({ actions: steps });
  assert.equal(invocations, 1);
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.structuredContent, { completed: 3, ...undeclared });
  assert.equal(result.content[0].text, [
    '[1] mouse_click: OK [change_in observed (ratio 0.25); stable 310ms]',
    '[2] key_tap: OK',
    '[3] key_tap: OK [stable 310ms]',
  ].join('\n'));
});

test('an unmet expectation stops the batch at its step with the typed native error', async () => {
  const unmet = { code: -32012, message: 'No change observed in the expected region within 3000 ms',
    data: { reason: 'change_not_observed', elapsed_ms: 3004, captures: 31 } };
  const session = new McpSession({ async execute(native) {
    assert.equal(native.length, 5);
    return [success({ detail: 'OK' }), success({ detail: 'OK' }), success({ detail: 'OK' }), { error: unmet }];
  } });
  const result = await session.queue({ actions: [
    { action: 'key_tap', key: 'tab' },
    { action: 'mouse_click', x: 1, y: 1, expect: { change_in: region } },
    { action: 'key_type', text: 'never sent' },
  ] });
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, failedAt(2, unmet));
  assert.equal(result.content[0].text,
    '[1] key_tap: OK\n[2] mouse_click: OK; ERROR — expect change_in: No change observed in the expected region within 3000 ms');
});

test('reserved expectations are refused as unsupported before anything executes', async () => {
  for (const kind of ['ax_exists', 'ocr_contains']) {
    let calls = 0;
    const session = new McpSession({ async execute() { calls++; return []; } });
    const result = await session.queue({ actions: [
      { action: 'key_tap', key: 'tab' },
      { action: 'mouse_click', x: 1, y: 1, expect: { [kind]: 'Save' } },
    ] });
    assert.equal(calls, 0);
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, failedAt(2, { code: 'unsupported_expectation',
      message: `Expectation ${kind} is reserved and not supported yet` }, 0));
  }
});

test('typed route refusals keep their code; other thrown failures stay message-only', async () => {
  const refusal = Object.assign(new Error('Action unavailable on the Host route: it observes raw VNC pixels'),
    { code: 'unsupported_on_route' });
  const session = new McpSession({ async execute() { throw refusal; } });
  const command = await session.command({ action: 'zoom', ...region });
  assert.deepEqual(command.structuredContent, { error: { code: 'unsupported_on_route', message: refusal.message },
    ...undeclared });
  const queued = await session.queue({ actions: [{ action: 'wait_for_stable', stable_ms: 100, timeout_ms: 500 }] });
  assert.deepEqual(queued.structuredContent, failedAt(1, { code: 'unsupported_on_route', message: refusal.message }));
  const forged = await new McpSession({ async execute() {
    throw Object.assign(new Error('transport disconnected'), { code: 'operation_failed' });
  } }).command({ action: 'wait' });
  assert.deepEqual(forged.structuredContent, { error: { message: 'transport disconnected' }, ...undeclared });
});

test('real MCP publishes zoom, wait_for_stable and expect, and validates them before the executor', async (t) => {
  const calls = [];
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBXsAAAAASUVORK5CYII=';
  const { server } = createMcpServer({ executor: { async execute(actions) {
    calls.push(actions);
    return actions.map(({ action }) => success(action === 'zoom'
      ? { detail: 'zoom', image: png, scaledWidth: 1280, scaledHeight: 720,
        zoom: { region, native: { x: 20, y: 40, width: 60, height: 80 }, image_width: 60, image_height: 80 } }
      : { detail: 'changeDetected: true', diff: { changed: true, changed_ratio: 0.5, baseline: 'matched',
        boxes: [region], boxes_truncated: false } }));
  } } });
  const client = new Client({ name: 'offline-observation-fixture', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  const [command, queue] = tools;
  assert.ok(['zoom', 'wait_for_stable'].every(action => command.inputSchema.properties.action.enum.includes(action)));
  assert.ok(queue.inputSchema.properties.actions.items.properties.expect);
  assert.ok(!queue.inputSchema.properties.actions.items.properties.action.enum.includes('zoom'));
  const call = (arguments_) => client.callTool({ name: 'vnc_command', arguments: arguments_ });
  const zoomed = await call({ action: 'zoom', ...region, max_dimension: 640 });
  assert.deepEqual(zoomed.content, [{ type: 'text', text: 'zoom' }, { type: 'image', data: png, mimeType: 'image/png' },
    { type: 'text', text: `zoom region: ${JSON.stringify(region)}; image 60×80` }]);
  assert.equal(zoomed.structuredContent.zoom.image_width, 60);
  assert.equal(Object.hasOwn(zoomed.structuredContent, 'image'), false);
  const diff = await call({ action: 'diff_check', regions: [region], ignore: [{ x: 0, y: 0, width: 5, height: 5 }] });
  assert.equal(diff.content[1].text,
    `diff: changed true (ratio 0.5, baseline matched); boxes ${JSON.stringify([region])}`);
  assert.equal(diff.structuredContent.diff.changed_ratio, 0.5);
  // Schema and parameter checks refuse before any executor call.
  for (const bad of [{ action: 'zoom', x: 1, y: 1 }, { action: 'zoom', ...region, width: 0 },
    { action: 'wait_for_stable', stable_ms: 500 }, { action: 'wait_for_stable', stable_ms: 5000, timeout_ms: 500 },
    { action: 'diff_check', regions: [] }]) {
    assert.equal((await call(bad)).isError, true, JSON.stringify(bad));
  }
  const bounded = await client.callTool({ name: 'action_queue', arguments: { actions: [
    { action: 'wait', expect: { stable_ms: 20000 } }] } });
  assert.equal(bounded.isError, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], [{ action: 'zoom', ...region, max_dimension: 640 }]);
});

// TIN-4285: the agent reads the error text, not structuredContent. The first
// line stays `Error: message`; a registered code adds one text block with the
// code, allowlisted data and one next step.
function registeredCodes() {
  const doc = readFileSync(new URL('../docs/architecture.md', import.meta.url), 'utf8');
  const section = doc.split('\n## Error codes\n')[1].split('\n## ')[0];
  return section.split('\n').filter(line => line.startsWith('| `'))
    .flatMap(row => [...row.split('|')[1].matchAll(/`([^`]+)`/g)].map(([, code]) => code))
    .map(code => /^-32\d{3}$/.test(code) ? Number(code) : code);
}
// The broker's default for any untyped error, and the native untyped failure.
const UNTYPED = new Set(['operation_failed', -32000]);

test('error text carries the code, allowlisted data and a next step', async () => {
  const message = 'A system_alert dialog from UserNotificationCenter is on screen; a human must answer it';
  const consent = Object.assign(new Error(message), { code: 'human_consent_required',
    data: { reason: 'human_consent_required', owner: 'UserNotificationCenter', kind: 'system_alert' } });
  const result = await new McpSession({ async execute() { throw consent; } }).command({ action: 'key_tap', key: 'a' });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, `Error: ${message}`);
  assert.equal(result.content.length, 2);
  const hint = result.content[1].text;
  assert.match(hint, /^code: human_consent_required; /);
  assert.match(hint, /owner=UserNotificationCenter/);
  assert.match(hint, /kind=system_alert/);
  assert.match(hint, /\nnext: .*ask the human/i);
  // Data is bounded: allowlisted keys only, numbers and short tokens only.
  const interrupted = { code: 'input_interrupted', message: 'key_type stopped after 3 events: operator_input',
    data: { reason: 'operator_input', posted_events: 3, value_after: 'Quarterly', app: 'com.example.Editor',
      window: { title: 'Draft' }, ref: 'ax:1:0.2', readback: { width: 1 } } };
  const queued = await new McpSession({ async execute() { return [{ error: interrupted }]; } })
    .queue({ actions: [{ action: 'key_type', text: 'x' }] });
  assert.equal(queued.content[0].text, `[1] key_type: ERROR — ${interrupted.message}`);
  assert.equal(queued.content[1].text.split('\n')[0], 'code: input_interrupted; reason=operator_input; posted_events=3');
  assert.match(queued.content[1].text, /\nnext: /);
  for (const leaked of ['Quarterly', 'Editor', 'Draft', 'ax:1', 'width']) {
    assert.ok(!queued.content[1].text.includes(leaked), `${leaked} stays out of the text`);
  }
  const pathReason = await new McpSession({ async execute() {
    return [{ error: { code: -32011, message: 'refused', data: { reason: '/Users/someone/secret file' } } }];
  } }).command({ action: 'wait' });
  assert.equal(pathReason.content[1].text.split('\n')[0], 'code: -32011');
  // Untyped errors stay message-only, with no hint block.
  for (const error of [{ code: -32000, message: 'key refused' }, { code: 'operation_failed', message: 'broker' }]) {
    const plain = await new McpSession({ async execute() { return [{ error }]; } }).command({ action: 'wait' });
    assert.deepEqual(plain.content, [{ type: 'text', text: `Error: ${error.message}` }]);
  }
});

test('every registered code has one next step and untyped codes have none', async () => {
  const { errorHint, ERROR_HINTS, SECURE_INPUT_HINTS } = await import('../lib/mcp/hints.js');
  const codes = registeredCodes();
  assert.ok(codes.length > 50, 'the register parsed');
  const missing = codes.filter(code => !UNTYPED.has(code) && !errorHint(code));
  assert.deepEqual(missing, [],
    `registered in docs/architecture.md with no ERROR_HINTS entry in lib/mcp/hints.js: ${missing.join(', ')}`);
  for (const code of UNTYPED) assert.equal(errorHint(code), undefined);
  const unregistered = Object.keys(ERROR_HINTS).filter(key => !codes.map(String).includes(key));
  assert.deepEqual(unregistered, []);
  for (const code of codes.filter(code => !UNTYPED.has(code))) {
    const text = errorHint(code);
    assert.equal(text.split('\n').length, 2, `${code} hint is two lines`);
    assert.ok(text.length <= 240, `${code} hint is short`);
    assert.ok(!/[—–]/.test(text), `${code} hint has no dash`);
  }
  // #209: each Secure Input case has its own step; an unknown case keeps the general one.
  for (const [kind, step] of Object.entries(SECURE_INPUT_HINTS)) {
    const text = errorHint('secure_input_active', { secure_input_holder: 'loginwindow', secure_input_case: kind });
    assert.equal(text, `code: secure_input_active; secure_input_holder=loginwindow; secure_input_case=${kind}\nnext: ${step}`);
    assert.ok(text.length <= 300 && !/[—–]/.test(text), kind);
    assert.match(step, /Do not type\./, `${kind} is a refusal and says so`);
    assert.equal(errorHint('input_target_mismatch', { secure_input_case: kind }), errorHint('input_target_mismatch'));
  }
  for (const kind of ['unknown', 'constructor', 'toString', undefined]) {
    assert.match(errorHint('secure_input_active', { secure_input_case: kind }),
      /\nnext: Secure Input is on, or a password field has focus\. Do not type\./, String(kind));
  }
});

test('a thrown registered code reaches structuredContent on every tool', async (t) => {
  let thrown;
  const { server } = createMcpServer({ executor: {
    async execute() { throw thrown; },
    async release() { throw thrown; },
  } });
  const client = new Client({ name: 'offline-thrown-code-fixture', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const calls = [
    ['vnc_command', { action: 'screenshot' }, result => result.structuredContent.error.code],
    ['action_queue', { actions: [{ action: 'wait' }] }, result => result.structuredContent.error.code],
    ['computer', { action: 'screenshot' }, result => result.structuredContent.code],
    ['task_complete', { summary: 'done' }, result => result.structuredContent?.error?.code],
  ];
  for (const code of registeredCodes().filter(code => !UNTYPED.has(code))) {
    // Without a hint, registeredCode() returns undefined and thrownError() drops the code.
    assert.notEqual(registeredCode(code), undefined,
      `${code} is registered in docs/architecture.md but has no ERROR_HINTS entry in lib/mcp/hints.js`);
    thrown = Object.assign(new Error(`thrown ${code}`), { code });
    for (const [name, args, read] of calls) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true, `${name} ${code}`);
      assert.equal(read(result), code, `${name} keeps ${code}`);
      if (name !== 'computer') {
        assert.match(result.content.at(-1).text, new RegExp(`^code: ${code}\\b`), `${name} ${code} text`);
      }
    }
  }
  // input_not_ready keeps its integer code and bounded remaining_ms when thrown.
  thrown = Object.assign(new Error('Input not ready'), { code: -32013,
    data: { reason: 'input_not_ready', remaining_ms: 1700, host: 'mac.example' } });
  const notReady = await client.callTool({ name: 'vnc_command', arguments: { action: 'screenshot' } });
  assert.deepEqual(notReady.structuredContent.error,
    { code: -32013, message: 'Input not ready', data: { reason: 'input_not_ready', remaining_ms: 1700 } });
  // An untyped error, including the broker's operation_failed default, stays message-only.
  for (const code of [undefined, 'operation_failed', 'ECONNRESET']) {
    thrown = Object.assign(new Error('transport disconnected'), code ? { code } : {});
    for (const [name, args] of calls.filter(([name]) => name !== 'computer')) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.structuredContent.error.code, undefined, `${name} drops ${code}`);
      assert.equal(result.content.length, 1, `${name} ${code} adds no hint`);
    }
  }
});

test('a single-step computer error keeps its message-only text', async () => {
  const replies = [
    [{ action: 'screenshot' }, { code: -32010, message: 'no fresh frame', data: { reason: 'server_silent' } }],
    [{ action: 'left_click', coordinate: [10, 10] }, { code: 'human_consent_required', message: 'dialog on screen',
      data: { reason: 'human_consent_required', owner: 'UserNotificationCenter', kind: 'system_alert' } }],
  ];
  for (const [input, error] of replies) {
    const session = new McpSession({ async execute(actions) { return actions.map(() => ({ error })); } });
    const result = await session.computer(input);
    assert.equal(result.isError, true, input.action);
    assert.deepEqual(result.content, [{ type: 'text', text: `Error: ${error.message}` }], input.action);
    assert.equal(result.structuredContent.code, error.code, input.action);
  }
  // An interrupted Host input keeps its readback image, still with no hint block.
  const interrupted = { code: 'input_interrupted', message: 'interrupted',
    data: { reason: 'operator_input', posted_events: 1, readback: { image: 'cG5n', mimeType: 'image/png' } } };
  const session = new McpSession({ async execute() { return [{ error: interrupted }]; } });
  const result = await session.computer({ action: 'left_click', coordinate: [10, 10] });
  assert.deepEqual(result.content, [{ type: 'text', text: 'Error: interrupted' },
    { type: 'image', data: 'cG5n', mimeType: 'image/png' }]);
});

test('a refused queue step names that step, not the whole queue, as unsent', async () => {
  const notReady = { code: -32013, message: 'Input not ready',
    data: { reason: 'input_not_ready', remaining_ms: 1700 } };
  const session = new McpSession({ async execute() { return [success(), { error: notReady }]; } });
  const result = await session.queue({ actions: [{ action: 'key_type', text: 'abc' },
    { action: 'key_tap', key: 'return' }] });
  assert.equal(result.isError, true);
  const hint = result.content.at(-1).text;
  assert.equal(hint.split('\n')[0], 'code: -32013; reason=input_not_ready; remaining_ms=1700');
  assert.match(hint, /\nnext: This step sent no input\./);
  assert.match(hint, /retry from the failed step/);
  // Codes a Host or daemon raises per action never claim the whole call sent nothing.
  const { ERROR_HINTS } = await import('../lib/mcp/hints.js');
  for (const code of ['-32011', '-32013', 'input_screen_edge']) {
    assert.doesNotMatch(ERROR_HINTS[code], /^(No input was sent|Nothing was sent|Input was refused before any event)/, code);
    assert.match(ERROR_HINTS[code], /^This step sent no input\. If it was part of a queue, earlier steps may have\./, code);
  }
  // Per-step codes that suggest a retry name the failed step, never the whole call.
  for (const code of ['-32011', '-32013', '-32020', 'input_target_mismatch', 'operator_input_detected']) {
    assert.match(ERROR_HINTS[code], /retry from the failed step/, code);
    assert.doesNotMatch(ERROR_HINTS[code], /before retrying|trying again|retry the (call|request|batch|queue)/, code);
  }
});

test('a reserved expectation refusal carries the unsupported_expectation hint', async () => {
  const session = new McpSession({ async execute() { throw new Error('not reached'); } });
  const result = await session.queue({ actions: [
    { action: 'mouse_click', x: 1, y: 1, expect: { ax_exists: 'Save' } }] });
  assert.equal(result.content.length, 2);
  assert.equal(result.content[1].text.split('\n')[0], 'code: unsupported_expectation');
  assert.match(result.content[1].text, /\nnext: Remove expect from this step/);
});
