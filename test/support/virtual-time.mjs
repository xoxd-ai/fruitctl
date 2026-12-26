// SPDX-License-Identifier: MIT
// TIN-5385: virtual time for tests of timers and deadlines. The product reads
// its clock and sets its timers through the global `performance.now` and
// `setTimeout`. This moves both together, one virtual millisecond at a time,
// and only when the work of the last millisecond is done. A slow host makes
// such a test slow. It cannot reorder it.
import { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach } from 'node:test';
import { setTimeout as realDelay } from 'node:timers/promises';
import { Inflate } from 'node:zlib';

// Turns of the event loop before each millisecond. Streams, promises and
// microtasks need one. A Unix socket whose two ends are in this process needs
// one per hop, since the kernel hands those bytes over inside the write call.
const TURNS = 6;
const turn = () => new Promise(resolve => setImmediate(resolve));
let running;

// `sleep(ms)` waits that many virtual milliseconds. `jump(ms)` moves the clock
// alone, as a stalled process does, and the timers it passes fire late. A
// `setTimeout` imported from `node:timers/promises` stays real.

/** Install virtual time for the test `t` until it ends. The clock runs by
 * itself and waits for this process and its file requests. A test that still
 * waits after `limitMs` virtual milliseconds fails.
 *
 * The clock does not see a child process, which takes real time. For a test
 * that waits for one, `held: true` makes it stand still and move only in
 * `advance(ms)`. So the test first sees what the child did and then lets time
 * pass. It needs a `timeout` of the runner, which ends a hang. A clock that runs
 * suits a child whose answer changes no result, such as the ssh of the desktop
 * probe.
 *
 * The end of a test must come too. Its cleanup gets a clock that runs. The
 * file ends `openMs` real milliseconds later if the cleanup still waits, or if
 * a stuck test left something open. */
export function virtualTime(t, { limitMs = 60000, held = false, inHook = false, openMs = 60000 } = {}) {
  if (running?.read === performance.now) return running.clock;
  const startMs = Math.ceil(performance.now());
  let now = startMs, jumped = 0;
  const read = () => now;
  t.mock.method(performance, 'now', read);
  const installed = performance.now;
  const real = { clearTimeout, clearInterval }, own = new WeakSet();
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  // Node's mock clears a timer by its place in the queue. A real child of an
  // earlier test can end during this one, and the product then clears a timer
  // of that test. A timer of this test may stand at its old place. So the mock
  // clears only the timers that this clock made.
  for (const kind of ['Timeout', 'Interval']) {
    const set = globalThis[`set${kind}`], clear = globalThis[`clear${kind}`];
    globalThis[`set${kind}`] = (...args) => { const timer = set(...args); own.add(timer); return timer; };
    globalThis[`clear${kind}`] = timer => (own.has(timer) ? clear : real[`clear${kind}`])(timer);
  }
  // An image is inflated on a worker thread. The clock waits for it.
  const inflating = new Set();
  const transform = Inflate.prototype._transform;
  t.mock.method(Inflate.prototype, '_transform', function (...args) {
    inflating.add(this);
    this.once('close', () => inflating.delete(this));
    return transform.apply(this, args);
  });
  // File requests in flight. FSReqPromise and FSReqCallback are Node's names
  // for them, and CloseReq is the close of a FileHandle.
  const working = () => inflating.size > 0 ||
    process.getActiveResourcesInfo().some(name => name.startsWith('FSReq') || name === 'CloseReq');
  const settle = async () => {
    do for (let index = 0; index < TURNS; index++) await turn();
    while (working());
  };
  const step = () => {
    const passed = 1 + jumped;
    now += 1; jumped = 0;
    t.mock.timers.tick(passed);
  };
  let stopped = true;
  const run = async (limit, pause) => {
    stopped = false;
    try {
      for (;;) {
        await settle();
        // The runner restores the mocks when the test and its hooks are done.
        if (performance.now !== installed) return;
        if (now - startMs >= limit) throw new Error(`The test still waits after ${limit} ms of virtual time`);
        step();
        await pause?.();
      }
    } catch (error) {
      stopped = true;
      // The runner ends a test for an error from its body. An error from a hook
      // or from the cleanup it only notes, and the test would wait for ever.
      if (inHook || t.passed || t.error) endFile(t, error?.stack ?? error);
      throw error;
    }
  };
  if (!held) void run(limitMs);
  // The body is over and the cleanup begins.
  const cleanUp = () => {
    // A real child that the cleanup waits for gets ten times its time.
    if (stopped) void run(Infinity, held ? () => realDelay(10) : undefined);
    // The signal is aborted here only if the runner gave up on a stuck body.
    const stuck = t.signal.aborted;
    void realDelay(openMs, undefined, { ref: false }).then(() => {
      if (stuck || performance.now === installed) endFile(t, `The file is still open ${openMs} ms after the body of the test`);
    });
  };
  const clock = {
    now: read,
    jump(ms) { now += ms; jumped += ms; },
    async advance(ms) {
      for (let index = 0; index < ms; index++) { await settle(); step(); }
      await settle();
    },
    sleep: (ms, { signal } = {}) => new Promise((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    }),
  };
  running = { t, read: installed, clock, cleanUp };
  return clock;
}

// This hook runs before the ones that the test itself registers with `t.after`.
afterEach(t => { if (running?.t === t) running.cleanUp(); });

function endFile(t, reason) {
  process.stderr.write(`${t.filePath} ends here at the test "${t.fullName}". ${reason}\n`);
  // No cleanup comes after this. A real child must not outlive its test file.
  for (const handle of process._getActiveHandles()) if (handle instanceof ChildProcess) handle.kill('SIGKILL');
  process.exit(1);
}

/** Give every test of `file` a clock that runs by itself. The hook names its
 * file, since `--test-isolation=none` shares one root between files. A test
 * that is stuck at `limitMs` ends the file. */
export function virtualTimeInFile(file, { limitMs } = {}) {
  beforeEach(t => { if (t.filePath === file) virtualTime(t, { limitMs, inHook: true }); });
}
