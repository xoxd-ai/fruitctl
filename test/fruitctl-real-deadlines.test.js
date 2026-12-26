// SPDX-License-Identifier: MIT
// TIN-5385: the product's deadlines on the real clock. The order of events
// around them is proven under virtual time in the other files. These cases
// prove that the deadline also passes in real time, and that no longer budget
// replaces it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TargetLane, nativeFactory } from '../lib/broker/server.mjs';
import { hostOnlyProfile, hostSequence } from './host-mock.mjs';

const TICK_MS = 10;
// This limit ends only a hang, or a host on which no try gets its CPU.
const LIMIT = { timeout: 120000 };

/** Run `work` in real time until one try had its CPU, then check that try.
 *
 * A timer that comes late by some milliseconds shows that this process did not
 * run for them. A try that lost more than `mayLose` that way says nothing about
 * the product, whatever came of it, and is made again. The upper bound of any
 * other try grows by what it lost. `work` may call `begin` after its setup,
 * so that only what follows is measured. It may return a longer time, which
 * includes the start of the period for certain, for the lower bound.
 *
 * Without its deadline the product may never end `work`. The sampler must not
 * outlive the runner limit then, nor may another try begin. */
async function inRealTime(t, { atLeast, below, mayLose }, work) {
  while (!t.signal.aborted) {
    let started, last, lost, longest, failure;
    const begin = () => { started = last = performance.now(); lost = 0; };
    const sample = () => {
      const now = performance.now();
      lost += Math.max(0, now - last - TICK_MS);
      last = now;
    };
    begin();
    const sampler = setInterval(sample, TICK_MS);
    t.signal.addEventListener('abort', () => clearInterval(sampler), { once: true });
    try { longest = await work(begin); }
    catch (error) { failure = error; }
    finally { clearInterval(sampler); }
    sample();
    if (lost > mayLose) continue;
    if (failure) throw failure;
    const elapsed = last - started;
    assert.ok((longest ?? elapsed) >= atLeast - 1, `the deadline came early, after ${longest ?? elapsed} ms`);
    assert.ok(elapsed < below + lost, `the deadline came after ${elapsed} ms, with ${lost} ms lost to the scheduler`);
    return;
  }
}

const never = () => new Promise(() => {});

test('a failed operation gives an unanswered release half its own budget in real time', LIMIT, t =>
  // The work gets 100 ms too. A try that loses them never reaches the release.
  inRealTime(t, { atLeast: 100, below: 200, mayLose: 50 }, async () => {
    const lane = new TargetLane({}, async () => ({
      async execute() { throw new Error('Synthetic uncertain operation'); },
      release: never, async close() {},
    }));
    lane.acquire('owner');
    // A fresh default grace would last 2000 ms.
    await assert.rejects(lane.execute([{ action: 'wait' }], { timeoutMs: 200 }),
      error => error.code === 'release_unconfirmed');
  }));

test('lane close stops waiting for a stalled tail at its deadline in real time', LIMIT, t =>
  inRealTime(t, { atLeast: 200, below: 400, mayLose: 200 }, async () => {
    const lane = new TargetLane({});
    lane.tail = never();
    await assert.rejects(lane.close({ timeoutMs: 200 }), error => error.code === 'release_unconfirmed');
  }));

test('the Host activity ends after its idle period in real time', LIMIT, t =>
  inRealTime(t, { atLeast: 200, below: 400, mayLose: 200 }, async begin => {
    let capturedAt, released;
    const ended = new Promise(resolve => { released = resolve; });
    // An activity that never ends renews for ever. At the runner limit it is closed.
    t.signal.addEventListener('abort', () => released(), { once: true });
    const hosts = hostSequence({ capabilities: ['capture_scope'], alter(request, response) {
      // The period begins after this and before the end of the call.
      if (request.action === 'capture') capturedAt = performance.now();
      if (request.action === 'release_activity') released(performance.now());
      return response;
    } });
    const executor = await nativeFactory(hostOnlyProfile(), { hostSpawn: hosts.spawnImpl, hostActivityIdleMs: 200 });
    try {
      await executor.execute([{ action: 'screenshot' }]);
      begin();
      return await ended - capturedAt;
    } finally { await executor.close(); }
  }));
