import { filterStfRestoreSupport } from "./stf-restore-support";
import { featherStfRestoreGate } from "./stf-restore-blend";

function filtered(a: Float32Array, width: number) {
  const result = a.slice();
  filterStfRestoreSupport(result, width, a.length / width, new Uint32Array(a.length).fill(0xffffffff));
  return result;
}

test.each([511, 512, 513])("area cutoff on %i pixels at the Float32 threshold", size => {
  const a = new Float32Array(800).fill(0.25);
  a.fill(0.98, 0, size);
  const below = new Float32Array([0.98]);
  new Uint32Array(below.buffer)[0]--;
  a[size] = below[0];
  for (const width of [1, a.length]) {
    const result = filtered(a, width);
    expect(result[0]).toBe(size >= 512 ? Math.fround(0.98) : 0);
    expect(result[size]).toBe(size >= 512 ? below[0] : 0);
    expect(result[size + 63]).toBe(size >= 512 ? 0.25 : 0);
    expect(result[size + 64]).toBe(0);
  }
});

test("diagonally joined 16x16 blocks, inclusive square radius and no reseeding", () => {
  const w = 256;
  const a = new Float32Array(w * w).fill(0.375);
  for (let y = 0; y < 32; y++) {
    const p = (80 + y) * w + (y < 16 ? 80 : 96);
    a.fill(1, p, p + 16);
  }
  a[175 * w + 175] = 1; // supported isolated pixel cannot spread support further
  const out = filtered(a, w);
  for (const d of [63, 64, 65]) {
    expect(out[(80 - d) * w + 80 - d]).toBe(d <= 64 ? 0.375 : 0);
    expect(out[(111 + d) * w + 111 + d]).toBe(d <= 64 ? a[(111+d)*w+111+d] : 0);
  }
  expect(out[176 * w + 175]).toBe(0);
});

test("no wrap across rows, no merging of nearby rejected components", () => {
  const a = new Float32Array(1024 * 2).fill(0.35);
  a.fill(1, 768, 1280);
  expect(filtered(a, 1024).every(v => !v)).toBe(true);
});

test("empty, full and large perforated components preserve the four corners", () => {
  const a = new Float32Array(257 * 257);
  expect(filtered(a, 257).every(v => !v)).toBe(true);
  a.fill(1);
  expect(filtered(a, 257).every(v => v === 1)).toBe(true);
  for (let i = 1; i < a.length; i += 2) a[i] = 0.25;
  expect(Buffer.from(filtered(a, 257).buffer).equals(Buffer.from(a.buffer))).toBe(true);
});

test("shape and saturation precede support, Gaussian follows it, common gate stays intact", () => {
  const input = new Float32Array(600).fill(0.7);
  input.fill(0.88, 0, 512);
  const before = input.slice();
  const raw = featherStfRestoreGate(input, 600, 1, 0);
  const smooth = featherStfRestoreGate(input, 600, 1, 2);
  expect(raw[575]).toBeGreaterThan(0);
  expect(raw[576]).toBe(0);
  expect(smooth[576]).toBeGreaterThan(0);
  expect(smooth[578]).toBe(0);
  expect(input).toEqual(before);
});

test("reject invalid geometry and aliased workspace", () => {
  const a = new Float32Array(512);
  expect(() => filterStfRestoreSupport(a, 32, 16, new Uint32Array(a.buffer))).toThrow();
  expect(() => filterStfRestoreSupport(a, 31, 16, new Uint32Array(512))).toThrow();
});
