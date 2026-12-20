const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("zlib");

const { parseMap, buildMapPng } = require("../map");

function block(type, data, headerExtra) {
  const headerLength = 8 + (headerExtra ? headerExtra.length : 0);
  const header = Buffer.alloc(headerLength);
  header.writeUInt16LE(type, 0);
  header.writeUInt16LE(headerLength, 2);
  header.writeUInt32LE(data.length, 4);
  if (headerExtra) headerExtra.copy(header, 8);
  return Buffer.concat([header, data]);
}

function imageBlock(width, height, top, left, pixels) {
  const extra = Buffer.alloc(20);
  extra.writeInt32LE(top, 4);
  extra.writeInt32LE(left, 8);
  extra.writeInt32LE(height, 12);
  extra.writeInt32LE(width, 16);
  return block(2, Buffer.from(pixels), extra);
}

function objectBlock(type, x, y) {
  const data = Buffer.alloc(12);
  data.writeInt32LE(x, 0);
  data.writeInt32LE(y, 4);
  data.writeInt32LE(-1, 8);
  return block(type, data);
}

function syntheticMap() {
  const header = Buffer.alloc(20);
  header.writeUInt16LE(20, 2);
  header.writeUInt16LE(1, 8);
  header.writeUInt16LE(2, 10);
  header.writeInt32LE(3, 12);
  header.writeInt32LE(4, 16);
  const room16 = (16 << 3) | 7;
  const room17 = (17 << 3) | 7;
  // 4x4 grid, data row 0 is the bottom row.
  const pixels = [
    0, 0, 0, 0,
    0, room16, room16, 0,
    0, room16, room16, 0,
    1, room17, 0, 0,
  ];
  return Buffer.concat([
    header,
    imageBlock(4, 4, 100, 200, pixels),
    objectBlock(1, 10100, 10100), // charger at grid (2, 2) from bottom
    objectBlock(8, 10150, 10200), // robot
    block(1024, Buffer.alloc(0)),
  ]);
}

test("parses the map grid, rooms, robot and charger", () => {
  const raw = syntheticMap();
  const map = parseMap(raw);
  assert.equal(map.width, 4);
  assert.equal(map.height, 4);
  assert.equal(map.top, 100);
  assert.equal(map.left, 200);
  assert.equal(map.mapIndex, 3);
  assert.equal(map.mapSequence, 4);
  assert.equal(map.rooms.length, 2);
  const room16 = map.rooms.find((r) => r.id === 16);
  assert.ok(room16);
  assert.equal(room16.count, 4);
  assert.deepEqual(map.charger, { x: 10100, y: 10100 });
  assert.equal(map.robot.x, 10150);
  assert.equal(map.robot.y, 10200);
  assert.ok(map.grid.length === 16);
});

test("accepts a gzip-compressed map blob", () => {
  const map = parseMap(zlib.gzipSync(syntheticMap()));
  assert.equal(map.width, 4);
  assert.equal(map.rooms.length, 2);
});

test("renders a valid PNG with the expected dimensions", () => {
  const out = buildMapPng(syntheticMap(), { scale: 2 });
  assert.equal(out.width, 8);
  assert.equal(out.height, 8);
  assert.equal(out.roomCount, 2);
  assert.equal(out.png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(out.png.readUInt32BE(16), 8); // IHDR width
  assert.equal(out.png.readUInt32BE(20), 8); // IHDR height
  assert.ok(out.png.length < 5000);
});

test("rejects a blob without an image block", () => {
  const header = Buffer.alloc(20);
  header.writeUInt16LE(20, 2);
  assert.throws(() => parseMap(header), /image block/);
  assert.throws(() => parseMap(Buffer.alloc(4)), /too short/);
});
