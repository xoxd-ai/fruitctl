// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const fixture = new URL('./fruitctl-rfb-integration.py', import.meta.url).pathname;

// Drive the fixture's request models with an owned loopback client that
// writes LibVNC 0.9.15's request pattern: the initial and missing-pixel full
// requests, then, in stream mode, an incremental re-arm after every update
// (rfbclient.c:2564) plus 50 ms incremental polls. On-demand writes neither.
// No native binary, desktop or non-loopback socket is involved (TIN-5509).
//
// The order of events is set here and not by the host. The client never waits
// for a time. It waits until the server has decided on every request sent so
// far (TIN-5385), and then reads each update the server sent for them.
const loader = String.raw`
import importlib.util, json, os, pathlib, select, socket, struct, sys, threading, time, types
spec = importlib.util.spec_from_file_location('owned_model_fixture', pathlib.Path(sys.argv[1]))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
W, H = fixture.WIDTH, fixture.HEIGHT
server = None
decided = 0  # requests the server had read when it last came back to wait

def on_server():
    return server is not None and threading.current_thread() is server.thread

def wait_until(predicate):
    while not predicate():
        time.sleep(0.001)
`;

const models = String.raw`${loader}
exact_read = fixture.exact_read
def watched_read(connection, count):
    # The server reads one byte only when it waits for the next message.
    global decided
    if count == 1 and on_server():
        decided = len(server.requests)
    return exact_read(connection, count)
fixture.exact_read = watched_read

class EmulatedClient:
    def __init__(self, port, on_demand):
        self.on_demand = on_demand
        self.sent = self.updates = 0
        self.sock = socket.create_connection(('127.0.0.1', port), timeout=30)
        assert self.read(12) == b'RFB 003.008\n'
        self.sock.sendall(b'RFB 003.008\n')
        count = self.read(1)[0]
        assert 1 in self.read(count)
        self.sock.sendall(b'\x01')
        assert struct.unpack('!I', self.read(4))[0] == 0
        self.sock.sendall(b'\x01')  # ClientInit shared=1, LibVNC's default
        assert struct.unpack('!HH', self.read(4)) == (W, H)
        self.read(16)
        self.read(struct.unpack('!I', self.read(4))[0])
        self.sock.sendall(b'\x00' + b'\x00' * 3 + fixture.PIXEL_FORMAT.pack(32, 24, 0, 1, 255, 255, 255, 16, 8, 0))
        self.sock.sendall(b'\x02\x00' + struct.pack('!Hi', 1, 0))
        self.request(False)  # rfbInitConnection's own request
        self.request(False)  # the daemon's missing-pixel request

    def read(self, count):
        return exact_read(self.sock, count)

    def request(self, incremental):
        self.sent += 1
        self.sock.sendall(b'\x03' + struct.pack('!BHHHH', int(incremental), 0, 0, W, H))

    def pump(self):
        received = 0
        while True:
            wait_until(lambda: decided == self.sent)
            if self.updates == server.sequence:
                return received
            kind, rects = struct.unpack('!BxH', self.read(4))
            assert kind == 0
            for _ in range(rects):
                x, y, width, height, encoding = struct.unpack('!HHHHi', self.read(12))
                assert encoding == 0
                self.read(width * height * 4)
            received += 1
            self.updates += 1
            if not self.on_demand:
                self.request(True)  # LibVNC re-arms before FinishedFrameBufferUpdate

    def idle(self, polls):
        for _ in range(polls):
            self.pump()
            if not self.on_demand:
                self.request(True)

    def capture(self):
        self.request(False)
        return self.pump() > 0

results = []
for model in fixture.MODEL_SCENARIOS:
    for mode in ('stream', 'on-demand'):
        decided = 0
        server = fixture.RfbFixture(request_model=model)
        client = EmulatedClient(server.port, mode == 'on-demand')
        initial = client.pump() > 0
        client.idle(6)
        fresh = client.capture()
        client.sock.close()
        assert server.finished.wait(30)
        server.close()
        snapshot = server.snapshot()
        results.append({'model': model, 'mode': mode, 'initial': initial, 'fresh': fresh,
            'incremental': sum(1 for r in snapshot['requests'] if r['incremental']),
            'shared': [c['shared'] for c in snapshot['connections']],
            'models': [c['requestModel'] for c in snapshot['connections']],
            'errors': snapshot['errors']})
print(json.dumps(results))
`;

test('fixture request models separate stream and on-demand outcomes for a LibVNC-shaped client', () => {
  const result = spawnSync('python3', ['-I', '-S', '-B', '-c', models, fixture], {
    encoding: 'utf8', timeout: 60000, maxBuffer: 65536,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  const outcomes = Object.fromEntries(JSON.parse(result.stdout)
    .map(outcome => [`${outcome.model}/${outcome.mode}`, outcome]));
  const expected = {
    'latest-wins/stream': true, 'latest-wins/on-demand': true,
    'first-wins/stream': false, 'first-wins/on-demand': true,
    'session-start-only/stream': false, 'session-start-only/on-demand': false,
    'silent/stream': false, 'silent/on-demand': false,
  };
  assert.deepEqual(Object.fromEntries(Object.entries(outcomes).map(([key, outcome]) => [key, outcome.fresh])),
    expected);
  for (const [key, outcome] of Object.entries(outcomes)) {
    assert.deepEqual(outcome.errors, [], key);
    assert.deepEqual(outcome.shared, [1], key);
    assert.deepEqual(outcome.models, [outcome.model], key);
    // A silent server never supplies even the connect-time frame.
    assert.equal(outcome.initial, outcome.model !== 'silent', key);
    if (outcome.mode === 'on-demand') assert.equal(outcome.incremental, 0, key);
    else assert.ok(outcome.incremental > 0, key);
  }
});

// The animating model (TIN-5509): with a LibVNC-shaped stream client that
// re-arms after every update, including the update already in flight when
// its full request is written, the full request is absorbed and only partial
// updates arrive. Holding the re-arm until the full request is answered, as
// stream mode now does, or never writing one (on demand), gets it answered.
const animating = String.raw`${loader}
class Ticks:
    """The animation ticks when the client says so, and only after the server
    has read every request written before the tick."""
    def __init__(self):
        self.reader, self.writer = os.pipe()
        self.ticks = self.done = 0

    def select(self, readers, writers, errors, timeout=None):
        if not on_server():
            return select.select(readers, writers, errors, timeout)
        global decided
        if not select.select(readers, [], [], 0)[0]:
            decided, self.done = len(server.requests), self.ticks
        ready, _, _ = select.select([*readers, self.reader], [], [])
        if ready == [self.reader]:
            os.read(self.reader, 1)
            return [], [], []
        return readers, [], []

    def tick(self):
        self.ticks += 1
        os.write(self.writer, b'.')
        wait_until(lambda: self.done == self.ticks)
ticks = Ticks()
fixture.select = types.SimpleNamespace(select=ticks.select)
# The one other wait of the server, for quiet, decides nothing in this model.
fixture.RfbFixture._quiet = staticmethod(lambda connection: True)

class StreamClient:
    def __init__(self, port, on_demand):
        self.on_demand = on_demand
        self.sent = self.updates = 0
        self.sock = socket.create_connection(('127.0.0.1', port), timeout=30)
        assert self.read(12) == b'RFB 003.008\n'
        self.sock.sendall(b'RFB 003.008\n')
        assert 1 in self.read(self.read(1)[0])
        self.sock.sendall(b'\x01')
        assert struct.unpack('!I', self.read(4))[0] == 0
        self.sock.sendall(b'\x01')
        assert struct.unpack('!HH', self.read(4)) == (W, H)
        self.read(16)
        self.read(struct.unpack('!I', self.read(4))[0])
        self.sock.sendall(b'\x00' + b'\x00' * 3 + fixture.PIXEL_FORMAT.pack(32, 24, 0, 1, 255, 255, 255, 16, 8, 0))
        self.sock.sendall(b'\x02\x00' + struct.pack('!Hi', 1, 0))
        self.request(False)
        self.request(False)

    def read(self, count):
        return fixture.exact_read(self.sock, count)

    def request(self, incremental):
        self.sent += 1
        self.sock.sendall(b'\x03' + struct.pack('!BHHHH', int(incremental), 0, 0, W, H))

    def pump(self, count, rearm):
        """Returns (partial, whole) update counts of so many ticks; re-arms like LibVNC unless held."""
        partial = whole = 0
        for _ in range(count):
            wait_until(lambda: decided == self.sent)
            ticks.tick()
            if self.updates == server.animation_frames + server.sequence:
                continue  # Nothing was outstanding.
            self.updates += 1
            kind, rects = struct.unpack('!BxH', self.read(4))
            assert kind == 0 and rects == 1
            x, y, width, height, encoding = struct.unpack('!HHHHi', self.read(12))
            self.read(width * height * 4)
            if (x, y, width, height) == (0, 0, W, H):
                whole += 1
            else:
                partial += 1
            if rearm and not self.on_demand:
                self.request(True)
            if whole and not rearm:
                break
        return partial, whole

    def idle(self, polls):
        for _ in range(polls):
            self.pump(1, rearm=True)
            if not self.on_demand:
                self.request(True)

results = []
for mode, hold in (('stream', False), ('stream', True), ('on-demand', True)):
    decided = 0
    server = fixture.RfbFixture(request_model='animating-latest-wins')
    client = StreamClient(server.port, mode == 'on-demand')
    assert client.pump(3, rearm=True)[1] == 1  # the connect-time frame
    client.idle(6)
    client.request(False)
    partial, whole = client.pump(6, rearm=not hold)
    client.sock.close()
    assert server.finished.wait(30)
    server.close()
    snapshot = server.snapshot()
    results.append({'mode': mode, 'hold': hold, 'fresh': whole > 0, 'partial': partial,
                    'absorbed': snapshot['absorbedFullRequests'], 'animation': snapshot['animationFrames'],
                    'errors': snapshot['errors']})
print(json.dumps(results))
`;

test('animating fixture model absorbs a full request behind which a re-arm was written', () => {
  const result = spawnSync('python3', ['-I', '-S', '-B', '-c', animating, fixture], {
    encoding: 'utf8', timeout: 60000, maxBuffer: 65536,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  const [rearmed, held, onDemand] = JSON.parse(result.stdout);
  for (const outcome of [rearmed, held, onDemand]) assert.deepEqual(outcome.errors, [], outcome.mode);
  // Unheld: the in-flight update's re-arm lands behind the full request.
  assert.equal(rearmed.fresh, false);
  assert.ok(rearmed.absorbed >= 1);
  assert.ok(rearmed.partial >= 2);
  // Held: in-flight partials (at most one per request written before the
  // capture's), then the whole-screen answer.
  assert.equal(held.fresh, true);
  assert.equal(held.absorbed, 0);
  assert.ok(held.partial >= 1 && held.partial <= 2); // in-flight updates only
  assert.ok(held.animation > 3);
  // On demand nothing animates on the wire; the only request is answered.
  assert.equal(onDemand.fresh, true);
  assert.equal(onDemand.absorbed, 0);
  assert.equal(onDemand.animation, 0);
});
