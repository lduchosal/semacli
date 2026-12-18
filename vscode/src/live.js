// @ts-check
// Live task events from Semaphore's own WebSocket (/api/ws), the feed the
// web UI listens to: one `update` message per status change, one `log`
// message per output line (ken #1373). Replaces polling the REST API.
//
// Minimal RFC 6455 client over node:http(s), for the same reasons as
// api.js: VS Code patches that module (OS trust store, proxy), and it is
// the only way to honour verify_ssl = false and send the Bearer header on
// the handshake without a runtime dependency. Only what /api/ws needs:
// text frames in, ping -> pong, close.

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/** RFC 6455 handshake GUID. */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
/** Bigger than any task event; guards against a corrupt length field. */
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
/** Semaphore pings every 108s (pongWait 120s * 9/10): silence past this is a dead link. */
const IDLE_MS = 150_000;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

/**
 * A message of the feed, as Semaphore sends it (services/tasks/TaskRunner*.go).
 * @typedef {object} LiveMessage
 * @property {'update' | 'log'} type
 * @property {number} task_id
 * @property {number} project_id
 * @property {number} [template_id] update only
 * @property {string} [status] update only
 * @property {string | null} [start] update only
 * @property {string | null} [end] update only
 * @property {string} [output] log only
 */

/**
 * @typedef {object} Frame
 * @property {number} opcode
 * @property {Buffer} payload
 */

/**
 * @typedef {object} Connection
 * @property {import('node:stream').Duplex} socket
 * @property {Buffer} head bytes read past the handshake
 */

/**
 * @typedef {object} ConnectOptions
 * @property {Record<string, string>} headers
 * @property {boolean} verifySsl
 * @property {number} timeoutMs
 */

/** @typedef {(url: string, opts: ConnectOptions) => Promise<Connection>} Connector */

/**
 * @typedef {object} FeedHandlers
 * @property {() => void} onOpen connected: time to resync over REST
 * @property {(msg: LiveMessage) => void} onMessage an event of the configured project
 * @property {(reason: string, retryMs: number) => void} onDown lost or refused; retrying
 */

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Sec-WebSocket-Accept expected for a Sec-WebSocket-Key.
 * @param {string} key
 * @returns {string}
 */
function acceptKey(key) {
  return crypto
    .createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');
}

/**
 * One final frame, masked as RFC 6455 requires from a client.
 * @param {number} opcode
 * @param {Buffer} [payload]
 * @param {Buffer} [mask]
 * @returns {Buffer}
 */
function encodeFrame(opcode, payload = Buffer.alloc(0), mask = crypto.randomBytes(4)) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | len;
  } else if (len < 0x10000) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i % 4];
  return Buffer.concat([header, mask, body]);
}

/** Incremental frame parser: feed it socket chunks, get whole messages back. */
class FrameReader {
  constructor() {
    this.buffer = Buffer.alloc(0);
    /** @type {Buffer[]} */
    this.fragments = [];
    this.fragmentOpcode = 0;
  }

  /**
   * @param {Buffer} chunk
   * @returns {Frame[]} control frames and reassembled data messages
   * @throws {Error} on a frame larger than MAX_MESSAGE_BYTES
   */
  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    /** @type {Frame[]} */
    const out = [];
    for (;;) {
      const frame = this.next();
      if (!frame) return out;
      const message = this.assemble(frame);
      if (message) out.push(message);
    }
  }

  /** @returns {(Frame & { fin: boolean }) | null} */
  next() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return null;
      len = buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return null;
      len = Number(buf.readBigUInt64BE(2));
      offset = 10;
    }
    if (len > MAX_MESSAGE_BYTES) throw new Error(`frame of ${len} bytes refused`);
    const masked = (buf[1] & 0x80) !== 0;
    const mask = masked ? buf.subarray(offset, offset + 4) : null;
    if (masked) offset += 4;
    if (buf.length < offset + len) return null;
    const payload = Buffer.from(buf.subarray(offset, offset + len));
    if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    this.buffer = buf.subarray(offset + len);
    return { fin: (buf[0] & 0x80) !== 0, opcode: buf[0] & 0x0f, payload };
  }

  /**
   * @param {Frame & { fin: boolean }} frame
   * @returns {Frame | null}
   */
  assemble({ fin, opcode, payload }) {
    if (opcode >= OP_CLOSE) return { opcode, payload };
    if (opcode !== OP_CONTINUATION) {
      this.fragmentOpcode = opcode;
      this.fragments = [];
    }
    this.fragments.push(payload);
    if (!fin) return null;
    const message = { opcode: this.fragmentOpcode, payload: Buffer.concat(this.fragments) };
    this.fragments = [];
    return message;
  }
}

/**
 * Open a WebSocket: HTTP/1.1 Upgrade over node:http(s).
 * @type {Connector}
 */
function nodeConnect(url, opts) {
  const target = new URL(url);
  const mod = target.protocol === 'http:' ? http : https;
  const key = crypto.randomBytes(16).toString('base64');
  return new Promise((resolve, reject) => {
    const request = mod.request(target, {
      method: 'GET',
      headers: {
        ...opts.headers,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
      },
      timeout: opts.timeoutMs,
      ...(target.protocol === 'https:' && !opts.verifySsl ? { rejectUnauthorized: false } : {}),
    });
    request.on('upgrade', (res, socket, head) => {
      if (res.headers['sec-websocket-accept'] !== acceptKey(key)) {
        socket.destroy();
        reject(new Error('handshake: bad Sec-WebSocket-Accept'));
        return;
      }
      // The handshake timeout must not outlive it: idleness is the feed's call.
      socket.setTimeout(0);
      resolve({ socket, head });
    });
    request.on('response', (res) => {
      res.resume();
      reject(new Error(`HTTP ${res.statusCode} (no WebSocket upgrade)`));
    });
    request.on('timeout', () =>
      request.destroy(new Error(`timeout after ${opts.timeoutMs / 1000}s`)),
    );
    request.on('error', reject);
    request.end();
  });
}

/**
 * The project's live feed: connects, keeps the link alive (pong, idle
 * watchdog), reconnects with exponential back-off, and hands over only the
 * messages of the configured project.
 */
class LiveFeed {
  /**
   * @param {FeedHandlers} handlers
   * @param {Connector} [connect]
   */
  constructor(handlers, connect = nodeConnect) {
    this.handlers = handlers;
    this.connect = connect;
    /** @type {import('./config').SemaphoreConfig | null} */
    this.cfg = null;
    /** Bumped on every start/stop: callbacks of an older link are ignored. */
    this.generation = 0;
    this.attempt = 0;
    /** @type {import('node:stream').Duplex | null} */
    this.socket = null;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.retryTimer = undefined;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.watchdog = undefined;
  }

  /** @param {import('./config').SemaphoreConfig} cfg */
  start(cfg) {
    this.stop();
    this.cfg = cfg;
    this.attempt = 0;
    void this.open(this.generation);
  }

  stop() {
    this.generation += 1;
    clearTimeout(this.retryTimer);
    clearTimeout(this.watchdog);
    const { socket } = this;
    this.socket = null;
    if (socket) {
      socket.write(encodeFrame(OP_CLOSE));
      socket.destroy();
    }
  }

  /** @param {number} gen */
  async open(gen) {
    const cfg = /** @type {import('./config').SemaphoreConfig} */ (this.cfg);
    let conn;
    try {
      conn = await this.connect(`${cfg.url}/api/ws`, {
        headers: { Authorization: `Bearer ${cfg.token}` },
        verifySsl: cfg.verifySsl,
        timeoutMs: cfg.timeout * 1000,
      });
    } catch (err) {
      if (gen === this.generation) this.retry(gen, errorText(err));
      return;
    }
    if (gen !== this.generation) {
      conn.socket.destroy();
      return;
    }
    this.attach(gen, conn);
  }

  /**
   * @param {number} gen
   * @param {Connection} conn
   */
  attach(gen, { socket, head }) {
    this.socket = socket;
    this.attempt = 0;
    const reader = new FrameReader();
    let reason = 'connection closed';
    /** @param {Buffer} chunk */
    const onData = (chunk) => {
      this.arm(socket);
      try {
        for (const frame of reader.push(chunk)) this.frame(socket, frame);
      } catch (err) {
        socket.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    };
    socket.on('data', onData);
    socket.on('error', (/** @type {Error} */ err) => {
      reason = err.message;
    });
    socket.on('close', () => {
      if (gen !== this.generation) return;
      this.socket = null;
      clearTimeout(this.watchdog);
      this.retry(gen, reason);
    });
    this.arm(socket);
    this.handlers.onOpen();
    if (head.length) onData(head);
  }

  /**
   * @param {import('node:stream').Duplex} socket
   * @param {Frame} frame
   */
  frame(socket, { opcode, payload }) {
    if (opcode === OP_PING) {
      socket.write(encodeFrame(OP_PONG, payload));
    } else if (opcode === OP_CLOSE) {
      socket.end(encodeFrame(OP_CLOSE, payload.subarray(0, 2)));
    } else if (opcode === OP_TEXT) {
      let msg;
      try {
        msg = JSON.parse(payload.toString('utf8'));
      } catch {
        return;
      }
      if (msg && typeof msg === 'object' && msg.project_id === this.cfg?.project) {
        this.handlers.onMessage(msg);
      }
    }
  }

  /** @param {import('node:stream').Duplex} socket */
  arm(socket) {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(
      () => socket.destroy(new Error(`no ping from the server for ${IDLE_MS / 1000}s`)),
      IDLE_MS,
    );
  }

  /**
   * @param {number} gen
   * @param {string} reason
   */
  retry(gen, reason) {
    const delay = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** this.attempt);
    this.attempt += 1;
    this.handlers.onDown(reason, delay);
    // stop() clears this timer, so it always belongs to the current link.
    this.retryTimer = setTimeout(() => void this.open(gen), delay);
  }
}

module.exports = {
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
};
