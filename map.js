"use strict";

// Clean-room Roborock map parser and PNG renderer.
// The map blob is an RRMap container: a small header followed by blocks
// (type uint16, header length uint16, data length uint32). The IMAGE block
// carries a width*height pixel grid (one byte per cell) with room ids encoded
// in the high bits of cells whose low 3 bits are 7. Coordinates in the map
// blocks are millimetres / 50 grid units away from the image origin.

const zlib = require("zlib");

const PIL_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ROOM_COLORS = [
  [59, 130, 246, 255],
  [34, 197, 94, 255],
  [245, 158, 11, 255],
  [239, 68, 68, 255],
  [168, 85, 247, 255],
  [20, 184, 166, 255],
  [236, 72, 153, 255],
  [132, 204, 22, 255],
  [249, 115, 22, 255],
  [6, 182, 212, 255],
  [139, 92, 246, 255],
  [234, 179, 8, 255],
  [16, 185, 129, 255],
  [244, 63, 94, 255],
  [99, 102, 241, 255],
  [163, 230, 53, 255],
];
const WALL = [70, 80, 95, 255];
const GREY_WALL = [55, 64, 78, 255];
const WALL_V2 = [92, 104, 120, 255];
const INSIDE = [57, 65, 80, 255];
const SCAN = [100, 116, 139, 255];
const UNKNOWN = [122, 132, 148, 255];
const ROBOT_COLOR = [225, 29, 116, 255];
const CHARGER_COLOR = [34, 197, 94, 255];
const WHITE = [255, 255, 255, 255];

function parseMap(raw) {
  let buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = zlib.gunzipSync(buf);
  }
  if (buf.length < 20) throw new Error("Map blob is too short");
  const headerLength = buf.readUInt16LE(2);
  const parsed = {
    majorVersion: buf.readUInt16LE(8),
    minorVersion: buf.readUInt16LE(10),
    mapIndex: buf.readInt32LE(12),
    mapSequence: buf.readInt32LE(16),
    width: 0,
    height: 0,
    top: 0,
    left: 0,
    grid: null,
    robot: null,
    charger: null,
    rooms: [],
  };

  let gridBlock = null;
  let pos = headerLength;
  while (pos + 8 <= buf.length) {
    const blockType = buf.readUInt16LE(pos);
    const blockHeaderLength = buf.readUInt16LE(pos + 2);
    const dataLength = buf.readUInt32LE(pos + 4);
    if (blockHeaderLength < 8 || pos + blockHeaderLength + dataLength > buf.length) break;
    const header = buf.subarray(pos, pos + blockHeaderLength);
    const data = buf.subarray(pos + blockHeaderLength, pos + blockHeaderLength + dataLength);
    if (blockType === 2 && blockHeaderLength >= 16) {
      parsed.top = header.readInt32LE(blockHeaderLength - 16);
      parsed.left = header.readInt32LE(blockHeaderLength - 12);
      parsed.height = header.readInt32LE(blockHeaderLength - 8);
      parsed.width = header.readInt32LE(blockHeaderLength - 4);
      gridBlock = data;
    } else if (blockType === 1 && data.length >= 8) {
      parsed.charger = { x: data.readInt32LE(0), y: data.readInt32LE(4) };
    } else if (blockType === 8 && data.length >= 8) {
      parsed.robot = {
        x: data.readInt32LE(0),
        y: data.readInt32LE(4),
        angle: data.length > 8 ? data.readInt32LE(8) : null,
      };
    }
    pos += blockHeaderLength + dataLength;
  }
  if (!gridBlock || parsed.width <= 0 || parsed.height <= 0) {
    throw new Error("Map has no image block");
  }
  const size = parsed.width * parsed.height;
  if (gridBlock.length < size) throw new Error("Map image grid is truncated");
  parsed.grid = gridBlock.subarray(0, size);

  const stats = new Map();
  for (let row = 0; row < parsed.height; row++) {
    for (let x = 0; x < parsed.width; x++) {
      const v = parsed.grid[row * parsed.width + x];
      if (v === 0 || v === 1 || v === 0xff || v === 7) continue;
      if ((v & 7) !== 7) continue;
      const id = v >> 3;
      if (id <= 0) continue;
      const sy = parsed.height - 1 - row;
      const room = stats.get(id) || { id, minX: x, maxX: x, minY: sy, maxY: sy, count: 0 };
      if (x < room.minX) room.minX = x;
      if (x > room.maxX) room.maxX = x;
      if (sy < room.minY) room.minY = sy;
      if (sy > room.maxY) room.maxY = sy;
      room.count++;
      stats.set(id, room);
    }
  }
  parsed.rooms = [...stats.values()].sort((a, b) => a.id - b.id);
  return parsed;
}

function cellColor(v, roomColor) {
  if (v === 0) return null;
  if (v === 1) return WALL;
  if (v === 0xff) return INSIDE;
  if (v === 7) return SCAN;
  const obstacle = v & 7;
  if (obstacle === 7) return roomColor(v >> 3);
  if (obstacle === 0) return GREY_WALL;
  if (obstacle === 1) return WALL_V2;
  return UNKNOWN;
}

function crc32(buf) {
  return zlib.crc32(buf) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    PIL_HEADER,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function renderMapPng(parsed, options = {}) {
  const scale = Math.max(1, Math.min(4, options.scale || 2));
  const outW = parsed.width * scale;
  const outH = parsed.height * scale;
  const rgba = Buffer.alloc(outW * outH * 4);
  const colorById = new Map();
  parsed.rooms.forEach((room, index) => {
    colorById.set(room.id, ROOM_COLORS[index % ROOM_COLORS.length]);
  });
  const roomColor = (id) => colorById.get(id) || UNKNOWN;

  function putBlock(x, y, color) {
    if (x < 0 || y < 0 || x >= outW || y >= outH) return;
    const offset = (y * outW + x) * 4;
    rgba[offset] = color[0];
    rgba[offset + 1] = color[1];
    rgba[offset + 2] = color[2];
    rgba[offset + 3] = color[3];
  }

  for (let row = 0; row < parsed.height; row++) {
    const outY = (parsed.height - 1 - row) * scale;
    for (let x = 0; x < parsed.width; x++) {
      const color = cellColor(parsed.grid[row * parsed.width + x], roomColor);
      if (!color) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          putBlock(x * scale + dx, outY + dy, color);
        }
      }
    }
  }

  function pointToOutput(point) {
    const gx = point.x / 50 - parsed.left;
    const gy = point.y / 50 - parsed.top;
    return {
      x: Math.round(gx * scale),
      y: Math.round((parsed.height - 1 - gy) * scale),
    };
  }

  function drawCircle(cx, cy, radius, color) {
    const r2 = radius * radius;
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy <= r2) putBlock(cx + dx, cy + dy, color);
      }
    }
  }

  if (parsed.charger) {
    const p = pointToOutput(parsed.charger);
    drawCircle(p.x, p.y, 5 * scale, WHITE);
    drawCircle(p.x, p.y, 4 * scale, CHARGER_COLOR);
  }
  if (parsed.robot) {
    const p = pointToOutput(parsed.robot);
    drawCircle(p.x, p.y, 6 * scale, WHITE);
    drawCircle(p.x, p.y, 4 * scale, ROBOT_COLOR);
  }

  return {
    png: encodePng(outW, outH, rgba),
    width: outW,
    height: outH,
    roomCount: parsed.rooms.length,
  };
}

function buildMapPng(raw, options = {}) {
  const parsed = parseMap(raw);
  return { ...renderMapPng(parsed, options), map: parsed };
}

module.exports = { parseMap, renderMapPng, buildMapPng, encodePng };
