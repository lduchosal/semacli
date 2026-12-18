const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const {
  FrameReader,
  IDLE_MS,
  LiveFeed,
  MAX_RETRY_MS,
  OP_CLOSE,
  OP_PING,
  OP_PONG,
  OP_TEXT,
  acceptKey,
  encodeFrame,
  nodeConnect,
} = require('../src/live');

const cfg = {
  configFile: 'f',
  url: 'https://s',
  token: 't',
  project: 1,
  timeout: 30,
  verifySsl: true,
};

/**
 * Unmasked frame, as a server sends it.
 * @param {number} opcode
 * @param {Buffer | string} payload
 * @param {boolean} [fin]
 */
function serverFrame(opcode, payload, fin = true) {
  const body = Buffer.from(payload);
  const len = body.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0, len]);
  } else if (len < 0x10000) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = (fin ? 0x80 : 0) | opcode;
  return Buffer.concat([header, body]);
}

/** @param {object} msg */
const text = (msg) => serverFrame(OP_TEXT, JSON.stringify(msg));

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.written = [];
    this.ended = null;
    this.destroyed = false;
  }

  write(buf) {
    this.written.push(buf);
  }

  end(buf) {
    this.ended = buf;
    this.emit('close');
  }

  destroy(err) {
    if (this.destroyed) return;
    this.destroyed = true;
    if (err) this.emit('error', err);
    this.emit('close');
  }

  /** Frames this client wrote, decoded (they are masked). */
  frames() {
    const reader = new FrameReader();
    return this.written.flatMap((buf) => reader.push(buf));
  }
}

/** Feed over a scripted connector; `events` records the handlers' calls. */
function makeFeed(connect) {
  const events = [];
  const feed = new LiveFeed(
    {
      onOpen: () => events.push(['open']),
      onMessage: (msg) => events.push(['message', msg]),
      onDown: (reason, retryMs) => events.push(['down', reason, retryMs]),
    },
    connect,
  );
  return { feed, events };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('acceptKey: RFC 6455 example', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('encodeFrame: masked, all three length forms, read back by FrameReader', () => {
  const mask = Buffer.from([1, 2, 3, 4]);
  const small = encodeFrame(OP_PONG, Buffer.from('hi'), mask);
  assert.equal(small[0], 0x80 | OP_PONG);
  assert.equal(small[1], 0x80 | 2);
  assert.deepEqual(small.subarray(2, 6), mask);
  assert.equal(encodeFrame(OP_CLOSE).length, 6);
  for (const size of [5, 300, 70000]) {
    const payload = Buffer.alloc(size, 'x');
    const [frame] = new FrameReader().push(encodeFrame(OP_TEXT, payload));
    assert.equal(frame.opcode, OP_TEXT);
    assert.deepEqual(frame.payload, payload);
  }
});

test('FrameReader: split chunks, fragments, control frames in between', () => {
  const reader = new FrameReader();
  const big = serverFrame(OP_TEXT, 'y'.repeat(300));
  const huge = serverFrame(OP_TEXT, 'z'.repeat(70000));
  // Byte by byte through every header form: nothing until a frame is whole.
  for (const frame of [big, huge]) {
    for (let i = 0; i < frame.length - 1; i += 1) {
      assert.deepEqual(reader.push(frame.subarray(i, i + 1)), []);
    }
    const [out] = reader.push(frame.subarray(frame.length - 1));
    assert.equal(out.payload.length, frame === big ? 300 : 70000);
  }
  const out = reader.push(
    Buffer.concat([
      serverFrame(OP_TEXT, 'ab', false),
      serverFrame(OP_PING, 'p'),
      serverFrame(0, 'cd', false),
      serverFrame(0, 'ef'),
    ]),
  );
  assert.deepEqual(
    out.map((f) => [f.opcode, f.payload.toString()]),
    [
      [OP_PING, 'p'],
      [OP_TEXT, 'abcdef'],
    ],
  );
});

test('FrameReader: refuses an absurd length', () => {
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(2n ** 40n, 2);
  assert.throws(() => new FrameReader().push(header), /refused/);
});

test('LiveFeed: connects with the Bearer token, keeps only the project messages', async () => {
  const socket = new FakeSocket();
  const calls = [];
  const { feed, events } = makeFeed(async (url, opts) => {
    calls.push([url, opts]);
    return { socket, head: text({ type: 'update', task_id: 1, project_id: 1 }) };
  });
  feed.start(cfg);
  await flush();
  assert.deepEqual(calls, [
    [
      'https://s/api/ws',
      { headers: { Authorization: 'Bearer t' }, verifySsl: true, timeoutMs: 30000 },
    ],
  ]);
  socket.emit(
    'data',
    Buffer.concat([
      text({ type: 'log', task_id: 2, project_id: 2 }),
      serverFrame(OP_TEXT, 'not json'),
      text(null),
      text({ type: 'log', task_id: 3, project_id: 1, output: 'x' }),
      serverFrame(OP_PONG, ''),
    ]),
  );
  assert.deepEqual(events, [
    ['open'],
    ['message', { type: 'update', task_id: 1, project_id: 1 }],
    ['message', { type: 'log', task_id: 3, project_id: 1, output: 'x' }],
  ]);
  feed.stop();
  assert.ok(socket.destroyed);
  assert.equal(socket.frames().at(-1).opcode, OP_CLOSE);
});

test('LiveFeed: answers pings, echoes a server close', async () => {
  const socket = new FakeSocket();
  const { feed, events } = makeFeed(async () => ({ socket, head: Buffer.alloc(0) }));
  feed.start(cfg);
  await flush();
  socket.emit('data', serverFrame(OP_PING, 'abc'));
  const [pong] = socket.frames();
  assert.equal(pong.opcode, OP_PONG);
  assert.equal(pong.payload.toString(), 'abc');
  socket.emit('data', serverFrame(OP_CLOSE, Buffer.from([0x03, 0xe8, 0x41])));
  assert.deepEqual(new FrameReader().push(socket.ended)[0].payload, Buffer.from([0x03, 0xe8]));
  assert.deepEqual(events.at(-1).slice(0, 2), ['down', 'connection closed']);
  feed.stop();
});

test('LiveFeed: reconnects with exponential back-off, capped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const { feed, events } = makeFeed(async () => {
    attempts += 1;
    throw new Error('ECONNREFUSED');
  });
  feed.start(cfg);
  const delays = [];
  for (let i = 0; i < 8; i += 1) {
    await flush();
    const [, reason, delay] = events.at(-1);
    assert.equal(reason, 'ECONNREFUSED');
    delays.push(delay);
    t.mock.timers.tick(delay);
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, MAX_RETRY_MS, MAX_RETRY_MS]);
  assert.equal(attempts, 9, '8 retries after the first attempt');
  feed.stop();
});

test('LiveFeed: a successful link resets the back-off; errors give the reason', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = [];
  let fail = true;
  const { feed, events } = makeFeed(async () => {
    if (fail) throw 'refused';
    const socket = new FakeSocket();
    sockets.push(socket);
    return { socket, head: Buffer.alloc(0) };
  });
  feed.start(cfg);
  await flush();
  assert.deepEqual(events.at(-1), ['down', 'refused', 1000]);
  fail = false;
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(events.at(-1), ['open']);
  sockets[0].destroy(new Error('ECONNRESET'));
  assert.deepEqual(events.at(-1), ['down', 'ECONNRESET', 1000]);
  feed.stop();
});

test('LiveFeed: a silent link is dropped by the watchdog', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const socket = new FakeSocket();
  const { feed, events } = makeFeed(async () => ({ socket, head: Buffer.alloc(0) }));
  feed.start(cfg);
  await flush();
  t.mock.timers.tick(IDLE_MS - 1);
  socket.emit('data', serverFrame(OP_PING, ''));
  t.mock.timers.tick(IDLE_MS - 1);
  assert.equal(socket.destroyed, false, 'any frame re-arms the watchdog');
  t.mock.timers.tick(1);
  assert.ok(socket.destroyed);
  assert.match(events.at(-1)[1], /no ping from the server for 150s/);
  feed.stop();
});

test('LiveFeed: a corrupt frame drops the link', async () => {
  const socket = new FakeSocket();
  const { feed, events } = makeFeed(async () => ({ socket, head: Buffer.alloc(0) }));
  feed.start(cfg);
  await flush();
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(2n ** 40n, 2);
  socket.emit('data', header);
  assert.ok(socket.destroyed);
  assert.match(events.at(-1)[1], /refused/);
  feed.stop();
});

test('LiveFeed: restart or stop while connecting drops the late link', async () => {
  const socket = new FakeSocket();
  const pending = [];
  const { feed, events } = makeFeed(
    () =>
      new Promise((res, rej) => {
        pending.push([res, rej]);
      }),
  );
  feed.start(cfg);
  feed.stop();
  pending[0][0]({ socket, head: Buffer.alloc(0) });
  await flush();
  assert.ok(socket.destroyed);
  feed.start(cfg);
  feed.start(cfg);
  pending[1][1](new Error('late'));
  await flush();
  assert.deepEqual(events, []);
  // A close event of an old socket is ignored too.
  const fresh = new FakeSocket();
  pending[2][0]({ socket: fresh, head: Buffer.alloc(0) });
  await flush();
  feed.stop();
  fresh.emit('close');
  assert.deepEqual(events, [['open']]);
});

/** Local HTTP server answering the upgrade with `handler(req, socket, key)`. */
async function wsServer(t, handler) {
  const server = http.createServer((_req, res) => {
    res.writeHead(401);
    res.end();
  });
  server.on('upgrade', (req, socket) => handler(req, socket, req.headers['sec-websocket-key']));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

const opts = { headers: { Authorization: 'Bearer t' }, verifySsl: true, timeoutMs: 2000 };

test('nodeConnect: real handshake, Bearer header, frames both ways', async (t) => {
  let seen;
  const url = await wsServer(t, (req, socket, key) => {
    seen = req.headers;
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
    );
    socket.write(text({ type: 'update', task_id: 9, project_id: 1, status: 'running' }));
    socket.write(serverFrame(OP_PING, 'hb'));
    const reader = new FrameReader();
    socket.on('data', (buf) => {
      for (const frame of reader.push(buf)) {
        if (frame.opcode === OP_PONG) socket.write(serverFrame(OP_CLOSE, ''));
        // Like gorilla/websocket: the close echo received, the server hangs up.
        if (frame.opcode === OP_CLOSE) socket.end();
      }
    });
  });
  const events = [];
  const done = new Promise((resolve) => {
    const feed = new LiveFeed({
      onOpen: () => events.push('open'),
      onMessage: (msg) => events.push(msg.status),
      onDown: (reason) => {
        events.push(reason);
        feed.stop();
        resolve(undefined);
      },
    });
    feed.start({ ...cfg, url, timeout: 2 });
  });
  await done;
  assert.equal(seen.authorization, 'Bearer t');
  assert.equal(seen.upgrade, 'websocket');
  assert.equal(seen['sec-websocket-version'], '13');
  assert.deepEqual(events, ['open', 'running', 'connection closed']);
});

test('nodeConnect: bad accept, timeout', async (t) => {
  const bad = await wsServer(t, (_req, socket) => {
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: nope\r\n\r\n',
    );
  });
  await assert.rejects(nodeConnect(bad, opts), /bad Sec-WebSocket-Accept/);
  const silent = await wsServer(t, () => {});
  await assert.rejects(nodeConnect(silent, { ...opts, timeoutMs: 50 }), /timeout after 0.05s/);
});

test('nodeConnect: an HTTP answer instead of 101 is an error with its status', async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(401);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  // Without an 'upgrade' listener, node answers the upgrade request as plain HTTP.
  await assert.rejects(
    nodeConnect(`http://127.0.0.1:${server.address().port}/api/ws`, opts),
    /HTTP 401 \(no WebSocket upgrade\)/,
  );
  await assert.rejects(
    nodeConnect('https://127.0.0.1:1/api/ws', { ...opts, verifySsl: false }),
    /ECONNREFUSED/,
  );
});
