const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("net");

const {
  buildFrame,
  buildBody,
  parseFrame,
  encryptPayload,
  decryptPayload,
  PROTOCOL,
} = require("../roborockLocal");
const { encodeTimestamp } = require("../roborockCrypto");

const LOCAL_KEY = "0123456789abcdef";

test("the timestamp encoding shuffles the hex digits", () => {
  // The shuffle is [5, 6, 3, 7, 1, 2, 0, 4] over the zero-padded hex string.
  assert.equal(encodeTimestamp(0x12345678), "67482315");
  assert.equal(encodeTimestamp(0), "00000000");
});

test("a frame is length-prefixed and round-trips through the parser", () => {
  const payload = encryptPayload('{"hello":"world"}', 1700000000, LOCAL_KEY);
  const frame = buildFrame({
    seq: 7,
    random: 9,
    timestamp: 1700000000,
    protocol: PROTOCOL.GENERAL_REQUEST,
    payload,
  });

  // The prefix covers the body plus the trailing checksum.
  assert.equal(frame.readUInt32BE(0), frame.length - 4);

  const parsed = parseFrame(frame);
  assert.equal(parsed.protocol, PROTOCOL.GENERAL_REQUEST);
  assert.equal(parsed.seq, 7);
  assert.equal(parsed.random, 9);
  assert.equal(parsed.timestamp, 1700000000);
  assert.equal(parsed.crcOk, true);
  assert.equal(parsed.rest.length, 0);
  assert.equal(
    decryptPayload(parsed.payload, parsed.timestamp, LOCAL_KEY).toString("utf8"),
    '{"hello":"world"}',
  );
});

test("a message without a payload omits the payload length field", () => {
  const body = buildBody({ seq: 1, random: 2, timestamp: 1700000000, protocol: PROTOCOL.HELLO_REQUEST });
  assert.equal(body.length, 21); // 17 message bytes + 4 checksum bytes
  assert.equal(body.readUInt16BE(15), PROTOCOL.HELLO_REQUEST);
});

test("a frame without a checksum parses", () => {
  // The vacuum answers a request with a bare acknowledgement: a header and
  // nothing else, so there is neither a payload length nor a checksum.
  const header = Buffer.alloc(17);
  header.write("1.0", 0, "latin1");
  header.writeUInt32BE(500001, 3);
  header.writeUInt32BE(59, 7);
  header.writeUInt32BE(1700000000, 11);
  header.writeUInt16BE(PROTOCOL.GENERAL_RESPONSE, 15);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length, 0);

  const parsed = parseFrame(Buffer.concat([length, header]));
  assert.equal(parsed.protocol, PROTOCOL.GENERAL_RESPONSE);
  assert.equal(parsed.seq, 500001);
  assert.equal(parsed.payload, null);
  assert.equal(parsed.crcOk, null);
});

test("the parser waits for a whole frame", () => {
  const frame = buildFrame({ seq: 1, random: 2, timestamp: 1700000000, protocol: PROTOCOL.HELLO_REQUEST });
  assert.equal(parseFrame(frame.subarray(0, 10)), null);
  assert.equal(parseFrame(frame.subarray(0, frame.length - 1)), null);
});

test("the local channel completes the handshake and runs one RPC", async () => {
  const { RoborockLocal } = require("../roborockLocal");

  // A stand-in for the vacuum. It answers the HELLO, acknowledges the
  // request with a bare frame, and carries the result in a second frame —
  // which is how the real device behaves.
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    const send = (body) => {
      const out = Buffer.alloc(4);
      out.writeUInt32BE(body.length, 0);
      socket.write(Buffer.concat([out, body]));
    };

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const frame = parseFrame(buffer);
        if (!frame) break;
        buffer = frame.rest;

        if (frame.protocol === PROTOCOL.HELLO_REQUEST) {
          send(buildBody({
            seq: frame.seq,
            random: frame.random,
            timestamp: frame.timestamp,
            protocol: PROTOCOL.HELLO_RESPONSE,
          }));
          continue;
        }

        if (frame.protocol === PROTOCOL.GENERAL_REQUEST) {
          const request = JSON.parse(decryptPayload(frame.payload, frame.timestamp, LOCAL_KEY).toString("utf8"));
          const id = JSON.parse(request.dps["101"]).id;

          // The bare acknowledgement: a header and nothing else.
          const ack = Buffer.alloc(17);
          ack.write("1.0", 0, "latin1");
          ack.writeUInt32BE(frame.seq, 3);
          ack.writeUInt32BE(frame.random + 1, 7);
          ack.writeUInt32BE(frame.timestamp, 11);
          ack.writeUInt16BE(PROTOCOL.GENERAL_RESPONSE, 15);
          send(ack);

          // The result, in a frame of its own.
          const reply = JSON.stringify({
            dps: { 102: JSON.stringify({ id, result: [{ state: 8, battery: 87 }] }) },
            t: frame.timestamp,
          });
          send(buildBody({
            seq: 844,
            random: frame.random + 2,
            timestamp: frame.timestamp,
            protocol: PROTOCOL.GENERAL_REQUEST,
            payload: encryptPayload(reply, frame.timestamp, LOCAL_KEY),
          }));
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const channel = new RoborockLocal({ host: "127.0.0.1", port, localKey: LOCAL_KEY, duid: "test" });
  try {
    await channel.connect();
    const result = await channel.request("get_status", []);
    assert.deepEqual(result, [{ state: 8, battery: 87 }]);
  } finally {
    channel.close();
    server.close();
  }
});
