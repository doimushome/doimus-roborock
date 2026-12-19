"use strict";
// SPDX-License-Identifier: Apache-2.0
//
// Follows the protocol documented in python-roborock (Apache-2.0) — https://github.com/Python-roborock/python-roborock
// Modified for Doimus: The TCP 58867 frame layout and the handshake were re-expressed in JavaScript from the upstream's description of the transport.
//
// Full attribution and the upstream licence text: see NOTICE.


/**
 * Local transport for Roborock vacuums.
 *
 * The vacuum keeps a TCP server open on port 58867 that speaks the same
 * message protocol as the cloud MQTT transport, minus the broker: the frame
 * body is identical, the local transport just prefixes it with its own
 * 4-byte length.
 *
 *   [4B length][version 3B][seq 4B][random 4B][timestamp 4B][protocol 2B]
 *   [payloadLen 2B][payload][crc32 4B]
 *
 * The payload is AES-128-ECB encrypted with a per-message key derived from
 * the device's localKey (the same derivation the cloud transport uses, see
 * roborockAPI.js). That localKey is handed out by the cloud on login and
 * never changes, which is what makes local control possible at all.
 *
 * A HELLO handshake (protocol 0) negotiates the protocol version; the
 * vacuum answered with HELLO_RESPONSE (protocol 1) and no payload, so the
 * handshake itself needs no key.
 */

const crypto = require("crypto");
const net = require("net");
const zlib = require("zlib");

const { encodeTimestamp, sessionKey } = require("./roborockCrypto");

const LOCAL_PORT = 58867;
const CONNECT_TIMEOUT_MS = 3000;
const REQUEST_TIMEOUT_MS = 5000;
const PING_INTERVAL_MS = 15000;

const PROTOCOL = {
  HELLO_REQUEST: 0,
  HELLO_RESPONSE: 1,
  PING_REQUEST: 2,
  PING_RESPONSE: 3,
  GENERAL_REQUEST: 4,
  GENERAL_RESPONSE: 5,
  RPC_RESPONSE: 102,
};

function encryptPayload(plaintext, timestamp, localKey) {
  const cipher = crypto.createCipheriv("aes-128-ecb", sessionKey(timestamp, localKey), null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
}

function decryptPayload(ciphertext, timestamp, localKey) {
  const decipher = crypto.createDecipheriv("aes-128-ecb", sessionKey(timestamp, localKey), null);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

// The frame body, shared with the cloud MQTT transport. A message without a
// payload (HELLO, PING) omits the payload length field entirely.
function buildBody({ version = "1.0", seq, random, timestamp, protocol, payload = null }) {
  const head = Buffer.alloc(17);
  head.write(version, 0, "latin1");
  head.writeUInt32BE(seq >>> 0, 3);
  head.writeUInt32BE(random >>> 0, 7);
  head.writeUInt32BE(timestamp >>> 0, 11);
  head.writeUInt16BE(protocol, 15);

  let body = head;
  if (payload !== null) {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(payload.length, 0);
    body = Buffer.concat([head, len, payload]);
  }

  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0, 0);
  return Buffer.concat([body, crc]);
}

// The local transport prefixes the body with its own length.
function buildFrame(opts) {
  const body = buildBody(opts);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length, 0);
  return Buffer.concat([len, body]);
}

// Split one frame off the buffer. Returns null when the buffer does not hold
// a complete frame yet.
//
// The payload length field and the trailing checksum are both optional: a
// message without a payload carries no length field, and the checksum only
// appears when there are bytes left for it. The vacuum sends a bare
// acknowledgement with neither, so assuming a checksum is always there
// silently breaks the parse of every response.
function parseFrame(buffer) {
  if (buffer.length < 4) return null;
  const length = buffer.readUInt32BE(0);
  if (length < 17 || buffer.length < 4 + length) return null;

  const body = buffer.subarray(4, 4 + length);
  const header = body.subarray(0, 17);

  const frame = {
    version: header.toString("latin1", 0, 3),
    seq: header.readUInt32BE(3),
    random: header.readUInt32BE(7),
    timestamp: header.readUInt32BE(11),
    protocol: header.readUInt16BE(15),
    payload: null,
    crcOk: null,
  };

  let rest = body.subarray(17);
  if (rest.length >= 2) {
    const payloadLen = rest.readUInt16BE(0);
    frame.payload = rest.subarray(2, 2 + payloadLen);
    rest = rest.subarray(2 + payloadLen);
  }
  if (rest.length >= 4) {
    const expected = rest.readUInt32BE(0);
    const checked = body.subarray(0, body.length - 4);
    frame.crcOk = (zlib.crc32(checked) >>> 0) === expected;
  }

  frame.rest = buffer.subarray(4 + length);
  return frame;
}

class RoborockLocal {
  // The port is the vacuum's own; only the test's stand-in vacuum overrides
  // it.
  constructor({ host, port = LOCAL_PORT, localKey, duid, log }) {
    this.host = host;
    this.port = port;
    this.localKey = localKey;
    this.duid = duid;
    this.log = log || { info() {}, warn() {}, error() {}, debug() {} };

    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.connectPromise = null;
    this.pending = new Map();
    this.requestId = 10000 + Math.floor(Math.random() * 20000);
    this.pingTimer = null;
    this.handshake = null;
  }

  get isConnected() {
    return Boolean(this.socket && !this.socket.destroyed);
  }

  // Open the socket and run the HELLO handshake. Concurrent callers share
  // one in-flight attempt.
  connect() {
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this._connect().catch((err) => {
      this.connectPromise = null;
      throw err;
    });
    return this.connectPromise;
  }

  _connect() {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      this.handshake = { resolve, reject, timer: null };

      this.handshake.timer = setTimeout(
        () => this._failHandshake(new Error(`Local connect to ${this.host}:${this.port} timed out`)),
        CONNECT_TIMEOUT_MS,
      );

      socket.once("error", (err) => this._failHandshake(new Error(`Local connect failed: ${err.message}`)));
      socket.once("close", () => {
        if (this.handshake) this._failHandshake(new Error("Local connection closed during handshake"));
        else this._teardown();
      });

      socket.on("data", (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        this._drain();
      });

      socket.once("connect", () => {
        this._send(buildFrame({
          seq: 1,
          random: 10000 + Math.floor(Math.random() * 20000),
          timestamp: Math.floor(Date.now() / 1000),
          protocol: PROTOCOL.HELLO_REQUEST,
        }));
      });
    });
  }

  _failHandshake(err) {
    if (!this.handshake) return;
    const { reject, timer } = this.handshake;
    this.handshake = null;
    clearTimeout(timer);
    this._teardown();
    reject(err);
  }

  _drain() {
    for (;;) {
      const frame = parseFrame(this.buffer);
      if (!frame) return;
      this.buffer = frame.rest;
      this._handleFrame(frame);
    }
  }

  _handleFrame(frame) {
    if (frame.protocol === PROTOCOL.HELLO_RESPONSE) {
      this._completeHandshake();
      return;
    }
    if (frame.protocol === PROTOCOL.PING_RESPONSE) return;

    let payload = frame.payload;
    if (payload && payload.length) {
      try {
        payload = decryptPayload(payload, frame.timestamp, this.localKey).toString("utf8");
        payload = JSON.parse(payload);
      } catch (err) {
        this.log.debug(`Local decode failed for ${this.duid}: ${err.message}`);
        return;
      }
    }

    const rpc = payload && payload.dps ? payload.dps[String(PROTOCOL.RPC_RESPONSE)] : null;
    if (!rpc) return;

    let parsed;
    try {
      parsed = typeof rpc === "string" ? JSON.parse(rpc) : rpc;
    } catch (_) {
      return;
    }

    const pending = this.pending.get(parsed.id);
    if (!pending) return;
    this.pending.delete(parsed.id);
    clearTimeout(pending.timer);
    if (parsed.error) {
      pending.reject(new Error(parsed.error.message || "Local command failed"));
      return;
    }
    pending.resolve(parsed.result);
  }

  _completeHandshake() {
    if (!this.handshake) return;
    const { resolve, timer } = this.handshake;
    this.handshake = null;
    clearTimeout(timer);
    this._startKeepAlive();
    resolve(this);
  }

  _send(buffer) {
    if (!this.socket || this.socket.destroyed) throw new Error("Local socket is not connected");
    this.socket.write(buffer);
  }

  _startKeepAlive() {
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => {
      if (!this.isConnected) return;
      try {
        this._send(buildFrame({
          seq: this._nextSeq(),
          random: this._nextSeq(),
          timestamp: Math.floor(Date.now() / 1000),
          protocol: PROTOCOL.PING_REQUEST,
        }));
      } catch (_) {
        /* the close handler tears the channel down */
      }
    }, PING_INTERVAL_MS);
    this.pingTimer.unref();
  }

  _nextSeq() {
    this.requestId = (this.requestId + 1) % 0xffffffff;
    return this.requestId;
  }

  // Run one RPC over the local socket. The request carries the same payload
  // shape the cloud transport uses; only the message protocol differs
  // (GENERAL_REQUEST instead of RPC_REQUEST).
  //
  // The payload's own id is what correlates the answer, so the frame's seq is
  // kept independent of it: the vacuum acknowledges a request with a bare
  // frame that echoes the seq, and an id that matched it would resolve the
  // request with no data before the real answer arrived.
  request(method, params = []) {
    return new Promise((resolve, reject) => {
      if (!this.isConnected) {
        reject(new Error("Local socket is not connected"));
        return;
      }

      const id = this._nextSeq();
      const timestamp = Math.floor(Date.now() / 1000);
      const inner = JSON.stringify({ id, method, params: params || [] });
      const payload = JSON.stringify({ dps: { 101: inner }, t: timestamp });
      const encrypted = encryptPayload(payload, timestamp, this.localKey);

      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Local command ${method} timed out`));
      }, REQUEST_TIMEOUT_MS);

      this.pending.set(id, { resolve, reject, timer });

      try {
        this._send(buildFrame({
          seq: this._nextSeq(),
          random: this._nextSeq(),
          timestamp,
          protocol: PROTOCOL.GENERAL_REQUEST,
          payload: encrypted,
        }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  _teardown() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Local connection closed"));
    }
    this.pending.clear();
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
    this.socket = null;
  }

  close() {
    this.connectPromise = null;
    this._teardown();
  }
}

module.exports = { RoborockLocal, buildFrame, buildBody, parseFrame, encryptPayload, decryptPayload, PROTOCOL, LOCAL_PORT };
