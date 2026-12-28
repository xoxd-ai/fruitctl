// SPDX-License-Identifier: MIT
// TIN-5385: a latched Host-only target repeats its own release proof when the
// next session asks for work. The proof rules are the operator's, and the Host
// instance must be the one that held the failed lease. Mock SSH only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { nativeFactory, TargetLane, createBroker } from '../lib/broker/server.mjs';
import { BrokerExecutor } from '../lib/broker/client.mjs';
import { writeFrame } from '../lib/broker/protocol.mjs';
import { hostOnlyProfile, hostSequence } from './host-mock.mjs';
import { virtualTime, virtualTimeInFile } from './support/virtual-time.mjs';

// The proof, its interval and the Host's permit all have deadlines.
virtualTimeInFile(import.meta.filename);

const COMMAND = /release is unconfirmed; on the broker host run `fruitctl reconcile --target neo`/;
const BUSY = { session_id: 'other', ready: true, overlay_ready: true, capture_ready: true, lease_remaining_ms: 2000 };
const sent = (hosts, action) => hosts.attachments.flatMap(host => host.requests)
  .filter(request => request.action === action).length;

/** One broker with one Host-only target. `health(index, request, result)`
 * changes what attachment `index` reports. A number is its answer's delay in
 * milliseconds, and `null` is no answer. */
async function fixture(t, { health = () => {}, alter = (index, request, response) => response, log } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fruitctl-latch-'));
  await fs.chmod(directory, 0o700);
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const hosts = hostSequence(index => ({ alter(request, response) {
    if (request.action !== 'health') return alter(index, request, response);
    const answer = health(index, request, response.result);
    if (answer === null) return null;
    if (typeof answer !== 'number') return response;
    const { child } = hosts.attachments[index];
    setTimeout(() => { if (child.signalCode === null) child.stdout.write(JSON.stringify(response) + '\n'); }, answer);
    return null;
  } }));
  const socketPath = path.join(directory, 'broker.sock');
  const broker = await createBroker({ socketPath, config: { targets: { neo: hostOnlyProfile() } },
    ...(log ? { log } : {}),
    factory: (profile, options) => nativeFactory(profile, { ...options, hostSpawn: hosts.spawnImpl }) });
  t.after(() => broker.close().catch(() => {}));
  const connect = async () => {
    const client = new BrokerExecutor({ socketPath, target: 'neo' });
    t.after(() => client.close());
    await client.opened;
    return client;
  };
  return { hosts, broker, lane: broker.lanes.get('neo'), connect, clock: virtualTime(t) };
}

/** The process of the broker and its caller stops for `ms`. The timers that
 * pass meanwhile fire late, and before anything new starts. */
async function stall(clock, ms) {
  clock.jump(ms);
  await clock.sleep(1);
}

/** Latch the target with the cause seen on 2026-12-28. The broker's process
 * stalls past the input permit, and the proof after the next call fails. */
async function latchOnExpiredPermit({ connect, clock, lane }) {
  const client = await connect();
  await client.execute([{ action: 'screenshot' }]);
  await stall(clock, 1500);
  await assert.rejects(client.execute([{ action: 'screenshot' }]), error => {
    assert.equal(error.code, 'release_unconfirmed');
    assert.match(error.message, /firstCause=host_helper\/permit_expired/);
    return true;
  });
  assert.ok(lane.cleanupFailure);
  return client;
}
// The first proof has two seconds. This Host answers it after two and a half.
const slowFirstProof = index => index === 1 ? 2500 : undefined;

test('the next call clears a latch whose first proof ran out of time', async t => {
  const target = await fixture(t, { health: slowFirstProof });
  const client = await latchOnExpiredPermit(target);
  const { hosts, lane } = target;
  assert.equal(hosts.attachments.length, 2);
  const [shot] = await client.execute([{ action: 'screenshot' }]);
  assert.equal(shot.result.scaledWidth, 512);
  assert.equal(lane.cleanupFailure, undefined);
  // The repeated proof sent health only, and a new executor did the work.
  assert.equal(hosts.attachments.length, 4);
  assert.deepEqual(hosts.attachments[2].requests.map(request => request.action), ['health']);
  assert.notEqual(hosts.attachments[2].child.signalCode, null);
});

test('a new session clears the same latch, and the uncertain press is not sent again', async t => {
  const target = await fixture(t, { health: slowFirstProof,
    alter: (index, request, response) => request.action === 'ax_action' ? null : response });
  const { hosts, lane, connect } = target;
  const first = await connect();
  await first.execute([{ action: 'ax_snapshot' }]);
  await assert.rejects(first.execute([{ action: 'click_element', ref: 'ax:77:0.0' }]),
    error => error.code === 'release_unconfirmed');
  await first.close();
  const second = await connect();
  await second.execute([{ action: 'screenshot' }]);
  assert.equal(lane.cleanupFailure, undefined);
  assert.equal(sent(hosts, 'ax_action'), 1);
});

for (const [name, live] of Object.entries({ 'another lease': BUSY, 'an indicator': { overlay_ready: true },
  'a capture': { capture_ready: true }, 'remaining lease time': { lease_remaining_ms: 1 } })) {
  test(`${name} on the Host keeps the latch, and the proof runs once in 30 seconds`, async t => {
    let inUse = true;
    const target = await fixture(t, {
      health: (index, request, result) => { if (index > 0 && inUse) Object.assign(result, live); } });
    const { hosts, lane, clock } = target;
    const client = await latchOnExpiredPermit(target);
    const refused = () => assert.rejects(client.execute([{ action: 'screenshot' }]), error => {
      assert.equal(error.code, 'release_unconfirmed');
      assert.match(error.message, COMMAND);
      return true;
    });
    for (let index = 0; index < 5; index++) await refused();
    assert.equal(hosts.attachments.length, 3);
    // The Host is free now. The bound holds until its 30 seconds are over.
    inUse = false;
    await stall(clock, 29000);
    await refused();
    assert.equal(hosts.attachments.length, 3);
    assert.ok(lane.cleanupFailure);
    // Nothing but health reached the Host after the failure.
    for (const host of hosts.attachments.slice(1)) {
      assert.deepEqual(host.requests.map(request => request.action), ['health']);
    }
    await stall(clock, 1500);
    await client.execute([{ action: 'screenshot' }]);
    assert.equal(lane.cleanupFailure, undefined);
  });
}

test('a Host that does not answer keeps the latch', async t => {
  const target = await fixture(t, { health: index => index > 0 ? null : undefined });
  const client = await latchOnExpiredPermit(target);
  await assert.rejects(client.execute([{ action: 'screenshot' }]), COMMAND);
  assert.ok(target.lane.cleanupFailure);
});

test('a probe whose child does not exit keeps the latch', async t => {
  const target = await fixture(t, { health: index => {
    // A signal sent to this child changes nothing.
    if (index > 0) target.hosts.attachments[index].child.kill = () => true;
  } });
  const client = await latchOnExpiredPermit(target);
  await assert.rejects(client.execute([{ action: 'screenshot' }]), COMMAND);
  assert.ok(target.lane.cleanupFailure);
  assert.equal(sent(target.hosts, 'capture'), 1);
});

test('a failed child that does not exit keeps the latch, and nothing probes the Host', async t => {
  const target = await fixture(t);
  const { hosts, lane, clock, connect } = target;
  const client = await connect();
  await client.execute([{ action: 'screenshot' }]);
  // The Host is free, but the SSH child that carried the work ignores signals.
  const { child } = hosts.attachments[0];
  child.kill = () => true;
  await stall(clock, 1500);
  await assert.rejects(client.execute([{ action: 'screenshot' }]), COMMAND);
  hosts.shared.owner = undefined;
  await assert.rejects(client.execute([{ action: 'screenshot' }]), COMMAND);
  assert.ok(lane.cleanupFailure);
  assert.equal(hosts.attachments.length, 1);
  assert.deepEqual(lane.releaseStatus().last_failed_proof, { phase: 'host_helper', reason: 'transport' });
  // Its exit is what was missing.
  child.exitCode = 0;
  child.emit('exit', 0, null); child.emit('close', 0, null);
  await stall(clock, 30000);
  await client.execute([{ action: 'screenshot' }]);
  assert.equal(lane.cleanupFailure, undefined);
});

test('a restarted Host keeps the latch until the operator clears it', async t => {
  let up = false;
  const target = await fixture(t, {
    // The Host dies with a press in flight, and another instance starts later.
    health: (index, request, result) => {
      if (index === 0) return undefined;
      result.instance_id = 'restarted-host';
      return up ? undefined : null;
    },
    alter: (index, request, response) => {
      if (index === 0) return request.action === 'ax_action' ? null : response;
      response.result.instance_id = 'restarted-host';
      return response;
    } });
  const { hosts, broker, lane, clock, connect } = target;
  const client = await connect();
  await client.execute([{ action: 'ax_snapshot' }]);
  const press = assert.rejects(client.execute([{ action: 'click_element', ref: 'ax:77:0.0' }]),
    error => error.code === 'release_unconfirmed');
  // The desktop probe before the press is a real child, so its time is not known.
  while (!sent(hosts, 'ax_action')) await clock.sleep(1);
  const { child } = hosts.attachments[0];
  child.exitCode = 1;
  child.emit('exit', 1, null); child.emit('close', 1, null);
  await press;
  up = true;
  for (let index = 0; index < 2; index++) {
    if (index) await stall(clock, 30000);
    await assert.rejects(client.execute([{ action: 'screenshot' }]), COMMAND);
    assert.ok(lane.cleanupFailure);
    assert.deepEqual(broker.status().targets.neo.release,
      { latched: true, last_failed_proof: { phase: 'host_activity', reason: 'instance_changed' } });
  }
  // Nothing but health reached the new instance.
  for (const host of hosts.attachments.slice(1)) {
    assert.deepEqual(host.requests.map(request => request.action), ['health']);
  }
  // The operator's command still accepts it, from a new reading.
  const probes = hosts.attachments.length;
  const operator = await connect();
  const receipt = await operator.reconcile();
  assert.equal(hosts.attachments.length, probes + 1);
  assert.equal(receipt.reconciled, true);
  assert.equal(receipt.host.same_instance, false);
  assert.equal(lane.releaseStatus().last_clear.automatic, false);
  await client.execute([{ action: 'screenshot' }]);
  assert.equal(sent(hosts, 'ax_action'), 1);
});

test('a Host that names no instance keeps the latch', async t => {
  const target = await fixture(t, {
    health: (index, request, result) => { if (index > 0) delete result.instance_id; } });
  const client = await latchOnExpiredPermit(target);
  await assert.rejects(client.execute([{ action: 'screenshot' }]), COMMAND);
  assert.ok(target.lane.cleanupFailure);
  assert.deepEqual(target.lane.releaseStatus().last_failed_proof, { phase: 'host_activity', reason: 'receipt_mismatch' });
});

test('a latch whose own Host instance is unknown is not cleared automatically', async t => {
  const target = await fixture(t, { health: slowFirstProof });
  const { hosts, lane, clock } = target;
  const client = await latchOnExpiredPermit(target);
  const executor = lane.executor ?? lane.forcedExecutor;
  const { instanceId } = executor;
  executor.instanceId = undefined;
  await assert.rejects(client.execute([{ action: 'screenshot' }]), COMMAND);
  assert.ok(lane.cleanupFailure);
  assert.deepEqual(lane.releaseStatus().last_failed_proof, { phase: 'host_activity', reason: 'instance_unknown' });
  // Only the missing name kept it.
  executor.instanceId = instanceId;
  await stall(clock, 30000);
  await client.execute([{ action: 'screenshot' }]);
  assert.equal(lane.cleanupFailure, undefined);
  assert.equal(hosts.attachments.length, 5);
});

test('a finished proof from another Host instance does not clear the latch by itself', async t => {
  const target = await fixture(t, { health: (index, request, result) => {
    if (index > 0) result.instance_id = 'restarted-host';
  } });
  const { hosts, lane, connect, clock } = target;
  const client = await connect();
  await client.execute([{ action: 'screenshot' }]);
  const executor = lane.executor;
  executor.fail(new Error('synthetic failure'));
  // The first proof may still finish after the lane gave up on it.
  assert.equal((await executor.reconcileRelease()).same_instance, false);
  lane.recordCleanupFailure();
  await assert.rejects(client.execute([{ action: 'screenshot' }]), COMMAND);
  assert.ok(lane.cleanupFailure);
  assert.equal(hosts.attachments.length, 2);
  await clock.sleep(1);
});

test('an automatic clear leaves a typed record', async t => {
  const lines = [];
  const target = await fixture(t, { health: slowFirstProof, log: line => lines.push(line) });
  const { broker, lane } = target;
  const client = await latchOnExpiredPermit(target);
  const lastFailed = { phase: 'host_helper', reason: 'deadline' };
  assert.deepEqual(broker.status().targets.neo.release, { latched: true, last_failed_proof: lastFailed });
  const [, health] = await client.execute([{ action: 'screenshot' }, { action: 'health' }]);
  const { release } = broker.status().targets.neo;
  const { at, ...clear } = release.last_clear;
  assert.deepEqual({ latched: release.latched, ...clear }, { latched: false, automatic: true,
    first_cause: { phase: 'host_helper', reason: 'permit_expired' }, last_failed_proof: lastFailed });
  assert.equal(new Date(at).toISOString(), at);
  assert.deepEqual(Object.keys(release), ['latched', 'last_clear']);
  // A health result shows it to the agent and the operator.
  assert.deepEqual(health.result.release, release);
  assert.equal(lane.lastFailedProof, undefined);
  // The desktop-state probe writes to the same log.
  assert.deepEqual(lines.filter(line => line.includes(' release ')), [
    'Fruitctl target neo release proof failed; reason=host_helper/deadline',
    'Fruitctl target neo release latch cleared automatically; firstCause=host_helper/permit_expired; ' +
      'lastFailedProof=host_helper/deadline']);
});

test('a target that never latched reports no release record', async t => {
  const { broker, connect } = await fixture(t);
  const client = await connect();
  const [health] = await client.execute([{ action: 'health' }]);
  assert.equal(health.result.release, undefined);
  assert.equal(broker.status().targets.neo.release, undefined);
});

test('reconcile during an automatic proof asks for a second try, not a restart', async t => {
  // The second answer is slow too, so the proof is still running.
  const target = await fixture(t, { health: index => index === 1 || index === 2 ? 2500 : undefined });
  const client = await latchOnExpiredPermit(target);
  const operator = await target.connect();
  const work = client.execute([{ action: 'screenshot' }]);
  await assert.rejects(operator.reconcile(), error => {
    assert.equal(error.code, 'reconcile_refused');
    assert.match(error.message, /proof of this target is running; run reconcile again in 10 seconds$/);
    return true;
  });
  await work;
  assert.equal(target.lane.releaseStatus().last_clear.automatic, true);
});

test('the refusal asks for a second try before a restart', async t => {
  const target = await fixture(t, { health: index => index > 0 ? null : undefined });
  await latchOnExpiredPermit(target);
  assert.match(target.lane.cleanupFailure.message,
    /if it still refuses 10 seconds later, check the target and restart its broker; firstCause=/);
});

test('calls that arrive together share one proof and one of them gets the target', async t => {
  const target = await fixture(t, { health: slowFirstProof });
  await latchOnExpiredPermit(target);
  const clients = [await target.connect(), await target.connect()];
  const results = await Promise.allSettled(clients.map(client => client.execute([{ action: 'screenshot' }])));
  assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected']);
  assert.match(results.find(result => result.status === 'rejected').reason.message, /controlled by another session/);
  assert.equal(target.hosts.attachments.length, 4);
});

test('a call that is cancelled or short does not wait for the proof', async t => {
  const target = await fixture(t, { health: index => index === 1 || index === 2 ? 2500 : undefined });
  const client = await latchOnExpiredPermit(target);
  const { hosts, lane, clock } = target;
  const controller = new AbortController();
  const cancelled = client.execute([{ action: 'click_element', ref: 'ax:77:0.0' }], { signal: controller.signal });
  setTimeout(() => controller.abort(new Error('stopped by the caller')), 100);
  await assert.rejects(cancelled, /stopped by the caller/);
  const startedAt = clock.now();
  await assert.rejects(client.execute([{ action: 'screenshot' }], { timeoutMs: 1000 }), COMMAND);
  assert.ok(clock.now() - startedAt < 1000);
  assert.ok(lane.cleanupFailure);
  // The proof they started goes on, and neither call runs when it clears.
  await clock.sleep(3000);
  assert.equal(lane.cleanupFailure, undefined);
  assert.equal(lane.owner, null);
  assert.equal(hosts.attachments.length, 3);
  assert.equal(sent(hosts, 'ax_action'), 0);
  await client.execute([{ action: 'screenshot' }]);
});

test('a malformed request that waited for the proof ends its own connection only', async t => {
  const target = await fixture(t, { health: slowFirstProof });
  const client = await latchOnExpiredPermit(target);
  const broken = await target.connect();
  const closed = new Promise(resolve => broken.socket.once('close', resolve));
  writeFrame(broken.socket, { v: 1, kind: 'execute', id: 'broken', actions: null, timeoutMs: 20000 });
  await closed;
  assert.equal(target.lane.cleanupFailure, undefined);
  await client.execute([{ action: 'screenshot' }]);
});

test('a broker that closes during the proof ends it and keeps the latch', async t => {
  const target = await fixture(t, { health: index => index > 0 ? null : undefined });
  const client = await latchOnExpiredPermit(target);
  const waiting = assert.rejects(client.execute([{ action: 'screenshot' }]));
  await target.clock.sleep(200);
  assert.equal(target.hosts.attachments.length, 3);
  await assert.rejects(target.broker.close(), error => error.code === 'release_unconfirmed');
  await waiting;
  await target.clock.sleep(500);
  assert.notEqual(target.hosts.attachments[2].child.signalCode, null);
  assert.ok(target.lane.cleanupFailure);
});

test('only a latched Host-only target with nothing queued repeats the proof', async () => {
  let proofs = 0;
  const executor = extra => ({ async execute() { throw new Error('failure'); },
    async release() { throw new Error('release failed'); }, async close() {},
    async reconcileRelease() { proofs++; throw new Error('not proven'); }, ...extra });
  const latched = async extra => {
    const lane = new TargetLane({}, async () => executor(extra), { retirementMs: 200, name: 'neo' });
    assert.equal(lane.repeatReleaseProof(), undefined);
    lane.acquire('owner');
    await assert.rejects(lane.execute([{ action: 'health' }]), COMMAND);
    return lane;
  };
  // A VNC lane stays with the operator, even one that reconcile can clear.
  for (const extra of [{}, { releaseProvable: true }]) {
    assert.equal((await latched(extra)).repeatReleaseProof(), undefined);
  }
  const lane = await latched({ hostOnly: true });
  for (const [key, value] of [['waiting', 1], ['reconciling', true], ['closed', true], ['startup', {}]]) {
    const before = lane[key];
    lane[key] = value;
    assert.equal(lane.repeatReleaseProof(), undefined, key);
    lane[key] = before;
  }
  assert.equal(lane.repeatReleaseProof({ timeoutMs: -1 }), undefined);
  assert.equal(proofs, 0);
  await lane.repeatReleaseProof();
  assert.equal(proofs, 1);
  assert.equal(lane.repeatReleaseProof(), undefined);
  assert.ok(lane.cleanupFailure);
});
