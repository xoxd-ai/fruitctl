// SPDX-License-Identifier: MIT
// TIN-5385: the virtual clock of test/support/virtual-time.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { deflateSync, inflate } from 'node:zlib';
import { virtualTime } from './support/virtual-time.mjs';

const realNow = performance.now;
const later = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a process that gets no CPU cannot lose a race against a timer', async t => {
  virtualTime(t);
  const events = [];
  const deadline = later(30).then(() => events.push('deadline'));
  for (let step = 0; step < 3; step++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
    await new Promise(resolve => setImmediate(resolve));
  }
  events.push('work');
  await deadline;
  assert.deepEqual(events, ['work', 'deadline']);
});

test('timers fire at their own time, and the clock of a jump passes them all at once', async t => {
  const clock = virtualTime(t);
  const started = clock.now(), fired = [];
  for (const ms of [50, 10, 30]) setTimeout(() => fired.push([ms, performance.now() - started]), ms);
  await clock.sleep(20);
  assert.deepEqual(fired, [[10, 10]]);
  clock.jump(100);
  await clock.sleep(5);
  assert.deepEqual(fired, [[10, 10], [30, 121], [50, 121]]);
});

test('a held clock moves only when the test says so', async t => {
  const clock = virtualTime(t, { held: true });
  let fired = 0;
  setTimeout(() => { fired++; }, 5);
  await clock.advance(4);
  assert.equal(fired, 0);
  await clock.advance(1);
  assert.equal(fired, 1);
});

test('the clock waits for file requests and for an image on a worker thread', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'virtual-time-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const packed = deflateSync(Buffer.alloc(8 << 20));
  const clock = virtualTime(t);
  const started = clock.now();
  for (let index = 0; index < 5; index++) await fs.writeFile(path.join(directory, 'file'), Buffer.alloc(1 << 20));
  await new Promise((resolve, reject) => inflate(packed, error => error ? reject(error) : resolve()));
  assert.ok(clock.now() - started <= 5, `${clock.now() - started} ms passed`);
});

/** Run `body` as a test file of its own, which must end with exit code `code`.
 * A file that does not end is killed, and its missing exit code fails the test
 * here. */
async function runFile(t, body, code = 1) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'virtual-time-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const file = path.join(directory, 'stuck.test.mjs');
  await fs.writeFile(file, `import test from 'node:test'; import { spawn } from 'node:child_process';
    import { virtualTime, virtualTimeInFile } from ${JSON.stringify(new URL('./support/virtual-time.mjs', import.meta.url).href)};
    const never = () => new Promise(() => {}), later = ms => new Promise(resolve => setTimeout(resolve, ms));
    ${body}`);
  const { NODE_TEST_CONTEXT: _parent, ...env } = process.env;
  const [error, stdout, stderr] = await new Promise(resolve => execFile(process.execPath, ['--test-reporter=tap', file],
    { env, timeout: 60000, killSignal: 'SIGKILL' }, (...result) => resolve(result)));
  assert.equal(error ? error.code : 0, code, `the file must end by itself with exit code ${code}\n${stdout}${stderr}`);
  return `\n${stdout}${stderr}`;
}

test('a test that waits for what never comes fails at the limit, cleans up and lets the next one run', async t => {
  const output = await runFile(t, `
    test('stuck', async t => {
      virtualTime(t, { limitMs: 50 });
      t.after(async () => { await later(20); console.log('cleaned up'); });
      await never();
    });
    test('next', () => {});`);
  assert.match(output, /not ok 1 - stuck/);
  assert.match(output, /still waits after 50 ms of virtual time/);
  assert.match(output, /\ncleaned up/);
  assert.match(output, /\nok 2 - next/);
});

test('a clock from the hook of a file ends the file at a stuck test and names it', async t => {
  const output = await runFile(t, `
    virtualTimeInFile(import.meta.filename, { limitMs: 50 });
    test('first', () => later(20));
    test('stuck', never);`);
  assert.match(output, /\nok 1 - first/);
  assert.match(output, /ends here at the test "stuck"/);
  assert.match(output, /still waits after 50 ms of virtual time/);
});

test('a clock from the hook of a file ends the file at a timer that throws', async t => {
  const output = await runFile(t, `
    virtualTimeInFile(import.meta.filename);
    test('throws', async () => { setTimeout(() => { throw new Error('broken timer'); }, 5); await never(); });`);
  assert.match(output, /ends here at the test "throws"/);
  assert.match(output, /broken timer/);
});

test('a held clock runs for the cleanup, whether the test passed, threw or was stuck', async t => {
  const output = await runFile(t, `
    const cleanup = async () => { await later(20); console.log('cleaned up'); };
    test('passed', { timeout: 30000 }, async t => { virtualTime(t, { held: true }); t.after(cleanup); });
    test('threw', { timeout: 30000 }, async t => { virtualTime(t, { held: true }); t.after(cleanup); throw new Error('no'); });
    test('stuck', { timeout: 100 }, async t => { virtualTime(t, { held: true }); t.after(cleanup); await never(); });
    test('next', () => {});`);
  assert.match(output, /\nok 1 - passed/);
  assert.match(output, /not ok 2 - threw/);
  assert.match(output, /not ok 3 - stuck/);
  assert.match(output, /timed out after 100ms/);
  assert.equal(output.match(/\ncleaned up/g)?.length, 3);
  assert.match(output, /\nok 4 - next/);
});

test('a child that a stuck test leaves neither keeps its file from ending nor outlives it', async t => {
  const output = await runFile(t, `
    test('stuck', { timeout: 100 }, async t => {
      virtualTime(t, { held: true, openMs: 1000 });
      spawn(process.execPath, ['-e', 'setTimeout(() => console.log("outlived"), 40000)'], { stdio: 'inherit' });
      await never();
    });`);
  assert.match(output, /not ok 1 - stuck/);
  assert.match(output, /ends here at the test "stuck". The file is still open 1000 ms after/);
  assert.doesNotMatch(output, /outlived/);
});

test('a cleanup that waits for what never comes ends the file, on a held clock and on one that runs', async t => {
  for (const [options, reason] of [['held: true, openMs: 1000', /still open 1000 ms after/], ['limitMs: 50', /still waits after 50 ms/]]) {
    const output = await runFile(t, `
      test('passed', { timeout: 30000 }, async t => { virtualTime(t, { ${options} }); t.after(never); });`);
    assert.match(output, /ends here at the test "passed"/);
    assert.match(output, reason);
  }
});

test('clearing a timer that an earlier test left takes no timer out of the running test', async t => {
  const output = await runFile(t, `
    virtualTimeInFile(import.meta.filename, { limitMs: 1000 });
    const early = setTimeout(() => {}, 2 ** 30);
    let timeout, interval;
    test('leaves two timers', () => { timeout = setTimeout(() => {}, 5000); interval = setInterval(() => {}, 5000); });
    test('waits while the timeout is cleared', async () => { const wait = later(300); clearTimeout(timeout); await wait; });
    test('waits while the interval is cleared', async () => { const wait = later(300); clearInterval(interval); await wait; });
    test('clears its own timers', async () => {
      const broken = () => { throw new Error('not cleared'); };
      clearTimeout(setTimeout(broken, 10)); clearInterval(setInterval(broken, 10));
      await later(20);
    });
    test('clears a real timer, which would hold the file open', () => clearTimeout(early));`, 0);
  assert.match(output, /\nok 5 - /);
});

test('the real clock is back after each test', () => {
  assert.equal(performance.now, realNow);
});
