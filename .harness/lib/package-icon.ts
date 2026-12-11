import { deflateSync } from "node:zlib";

/**
 * Generates the 1024 px rounded-square app icon (tokens.css `--acc` with a
 * white check) as an antialiased 8-bit RGBA PNG for MyGo packaging.
 */
export function iconPng(size = 1024): Uint8Array {
  const background = [51, 80, 200];
  const mark = [255, 255, 255];
  const corner = 0.2237; // macOS app-icon rounded-rect corner ratio
  const stroke = [0.285, 0.535, 0.445, 0.69, 0.73, 0.35]; // check mark capsules
  const half = 0.052;
  const samples = 3;
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let inside = 0;
      let ink = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = (x + (sx + 0.5) / samples) / size;
          const v = (y + (sy + 0.5) / samples) / size;
          if (!inRoundedSquare(u, v, corner)) continue;
          inside++;
          if (
            distanceToSegment(u, v, stroke[0], stroke[1], stroke[2], stroke[3]) <= half ||
            distanceToSegment(u, v, stroke[2], stroke[3], stroke[4], stroke[5]) <= half
          ) {
            ink++;
          }
        }
      }
      const at = (y * size + x) * 4;
      const alpha = Math.round((inside / (samples * samples)) * 255);
      const mix = inside === 0 ? 0 : ink / inside;
      for (let channel = 0; channel < 3; channel++) {
        pixels[at + channel] = Math.round(background[channel] * (1 - mix) + mark[channel] * mix);
      }
      pixels[at + 3] = alpha;
    }
  }
  return png(size, pixels);
}

function inRoundedSquare(x: number, y: number, r: number): boolean {
  const dx = x - Math.min(Math.max(x, r), 1 - r);
  const dy = y - Math.min(Math.max(y, r), 1 - r);
  return dx * dx + dy * dy <= r * r;
}

function distanceToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const length = dx * dx + dy * dy;
  const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length));
  const x = ax + t * dx - px;
  const y = ay + t * dy - py;
  return Math.hypot(x, y);
}

function png(size: number, pixels: Uint8Array): Uint8Array {
  const stride = size * 4;
  const raw = new Uint8Array((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, size);
  new DataView(ihdr.buffer).setUint32(4, size);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  return concat([
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const head = new Uint8Array(4);
  new DataView(head.buffer).setUint32(0, data.byteLength);
  const body = concat([new TextEncoder().encode(type), data]);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, Bun.hash.crc32(body));
  return concat([head, body, crc]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    total.set(part, at);
    at += part.byteLength;
  }
  return total;
}
