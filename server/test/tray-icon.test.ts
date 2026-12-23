import { expect, test } from "bun:test";
import { trayIconBytes } from "../src/tray";

const SIZES = [16, 20, 24, 32, 40, 48];
const AMBER = [229, 165, 10, 255];
const CLEAR = [0, 0, 0, 0];

interface Frame {
  size: number;
  data: Uint8Array;
}

function frames(ico: Uint8Array): Frame[] {
  const v = new DataView(ico.buffer, ico.byteOffset, ico.byteLength);
  expect([v.getUint16(0, true), v.getUint16(2, true)]).toEqual([0, 1]); // reserved, type 1 = icon
  const out: Frame[] = [];
  for (let i = 0; i < v.getUint16(4, true); i++) {
    const e = 6 + i * 16;
    const offset = v.getUint32(e + 12, true);
    out.push({ size: v.getUint8(e), data: ico.subarray(offset, offset + v.getUint32(e + 8, true)) });
  }
  return out;
}

/** RGBA of one pixel, `y` counted from the top, of a 32-bit BMP frame (stored bottom-up as BGRA). */
function pixel(f: Frame, x: number, y: number): number[] {
  const at = 40 + ((f.size - 1 - y) * f.size + x) * 4;
  const [b, g, r, a] = f.data.subarray(at, at + 4);
  return [r!, g!, b!, a!];
}

test("the tray icon has a frame for every tray size from 100% to 300% scaling", () => {
  expect(frames(trayIconBytes()).map((f) => f.size)).toEqual(SIZES);
});

test("every frame is a 32-bit BMP, the format every Windows icon loader reads", () => {
  for (const f of frames(trayIconBytes())) {
    const v = new DataView(f.data.buffer, f.data.byteOffset, f.data.byteLength);
    expect([v.getUint32(0, true), v.getInt32(4, true), v.getInt32(8, true), v.getUint16(14, true)]).toEqual([40, f.size, f.size * 2, 32]);
    const maskRow = Math.ceil(f.size / 32) * 4;
    expect(f.data.length).toBe(40 + f.size * f.size * 4 + maskRow * f.size);
  }
});

test("the 16 px frame is the shelf mark, the right way up, amber on a clear ground", () => {
  const f = frames(trayIconBytes())[0]!;
  expect(pixel(f, 0, 0)).toEqual(CLEAR);
  expect(pixel(f, 6, 4)).toEqual(AMBER); // inside the play triangle
  expect(pixel(f, 8, 8)).toEqual(AMBER); // upper shelf
  expect(pixel(f, 8, 9)).toEqual(CLEAR); // air above the middle box
  expect(pixel(f, 8, 11)).toEqual(AMBER); // the middle box
  expect(pixel(f, 6, 12)).toEqual(CLEAR); // gap between two boxes
  expect(pixel(f, 8, 14)).toEqual(AMBER); // lower shelf
  expect(pixel(f, 8, 15)).toEqual(CLEAR);
});
