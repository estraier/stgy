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
    expect(result[size + 15]).toBe(size >= 512 ? 0.25 : 0);
    expect(result[size + 55]).toBe(size >= 512 ? 0.125 : 0);
    expect(result[size + 94]).toBe(size >= 512 ? Math.fround(0.25 / 80) : 0);
    expect(result[size + 95]).toBe(0);
  }
});

test("diagonally joined 16x16 blocks, Chamfer diagonal ramp and no reseeding", () => {
  const w = 256;
  const a = new Float32Array(w * w).fill(0.375);
  for (let y = 0; y < 32; y++) {
    const p = (80 + y) * w + (y < 16 ? 80 : 96);
    a.fill(1, p, p + 16);
  }
  a[175 * w + 175] = 1; // supported isolated pixel cannot spread support further
  const out = filtered(a, w);
  for (const d of [12, 13, 64, 71, 72, 73]) {
    const weight = Math.max(0, Math.min(1, (96 - 4*d/3) / 80));
    for (const x of [80 - d, 111 + d]) {
      const p = x * w + x;
      expect(out[p]).toBe(Math.fround(a[p] * weight));
    }
  }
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
  const input = new Float32Array(620).fill(0.7);
  input.fill(0.88, 0, 512);
  const before = input.slice();
  const raw = featherStfRestoreGate(input, 620, 1, 0);
  const smooth = featherStfRestoreGate(input, 620, 1, 2);
  expect(raw[606]).toBeGreaterThan(0);
  expect(raw[607]).toBe(0);
  expect(smooth[607]).toBeGreaterThan(0);
  expect(smooth[609]).toBe(0);
  expect(input).toEqual(before);
});

test("reject invalid geometry and aliased workspace", () => {
  const a = new Float32Array(512);
  expect(() => filterStfRestoreSupport(a, 32, 16, new Uint32Array(a.buffer))).toThrow();
  expect(() => filterStfRestoreSupport(a, 31, 16, new Uint32Array(512))).toThrow();
});

test("nearest core wins across rows, edges and unequal axial distances", () => {
  const w = 187, h = 114;
  const src = new Float32Array(w * h).fill(0.42);
  for (let y = 0; y < 16; y++) {
    src.fill(1, y*w, y*w + 32);
    src.fill(1, (h-y)*w - 32, (h-y)*w);
  }
  const distance = (x: number, y: number) => (3*Math.max(x, y) + Math.min(x, y)) / 3;
  const expected = src.slice();
  for (let p = 0; p < src.length; p++) {
    const x = p % w, y = Math.floor(p / w);
    const d = Math.min(distance(Math.max(0, x-31), Math.max(0, y-15)),
      distance(Math.max(0, w-32-x), Math.max(0, h-16-y)));
    expected[p] *= Math.max(0, Math.min(1, (96-d)/80));
  }
  expect(filtered(src, w)).toEqual(expected);
});
