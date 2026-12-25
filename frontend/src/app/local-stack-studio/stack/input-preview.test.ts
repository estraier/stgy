import { InputPreviewCache } from "./input-preview-cache";
import { readCanonicalLinearRowsLowMemory } from "./canonical-source";
import { sampleInputPreview, sampleDecodedPreview } from "./input-preview";
import { encodeAppliedInput, getCanonicalLinearDecodeLut, type CanonicalReadableSession } from "./canonical-source";

function fixture(width: number, height: number, rowsPerChunk: number) {
  let row = 0;
  const get = jest.fn(() => {
    const start = row * width * 3;
    const count = Math.min(height - row, rowsPerChunk);
    row += count;
    return Uint16Array.from({ length: count * width * 3 }, (_, i) => start + i);
  });
  const session = { id: "test", images: [{ width, height, rowsPerChunk, complete: true }],
    chunkCache: { get } } as unknown as CanonicalReadableSession;
  return { session, get };
}

test("preview at native size preserves every channel, including single-row chunk seams", async () => {
  const { session } = fixture(3, 4, 1);
  const out = await sampleInputPreview(session, 0, 1000000, new AbortController().signal);
  expect(out.data).toEqual(getCanonicalLinearDecodeLut().slice(0, 36));
});

test("scaled preview is independent of chunk boundaries", async () => {
  const signal = new AbortController().signal;
  const whole = await sampleInputPreview(fixture(30, 20, 20).session, 0, 145, signal);
  expect(whole.width).toBe(15);
  expect(whole.height).toBe(10);
  for (const rows of [1, 2, 3, 7]) {
    expect(await sampleInputPreview(fixture(30, 20, rows).session, 0, 145, signal)).toEqual(whole);
  }
});

test("cancelled preview stops requesting rows", async () => {
  const { session, get } = fixture(5, 17, 2);
  const abort = new AbortController();
  const result = sampleInputPreview(session, 0, 50, abort.signal);
  abort.abort();
  await expect(result).rejects.toThrow();
  expect(get).toHaveBeenCalledTimes(1);
});

test("full input decode stops after the in-flight chunk on cancellation", async () => {
  const { session, get } = fixture(5, 17, 2);
  const abort = new AbortController();
  const task = readCanonicalLinearRowsLowMemory(session, 0, 0, 17, abort.signal);
  abort.abort();
  await expect(task).rejects.toThrow();
  expect(get).toHaveBeenCalledTimes(1);
});

test("preview LRU accounts for shared buffers and excludes render resources", () => {
  const cache = new InputPreviewCache(24, 2);
  const [a, b, c] = [1, 2, 3].map(() => ({ name: "same.tif" } as File));
  const p = new Float32Array(3);
  const result = { previewWidth: 1, previewHeight: 1, previewLinearProPhotoRgb: p,
    analysisLinearProPhotoRgb: p, gamma2ProPhotoRgb16: new Uint16Array(30), loadLinear: jest.fn() };
  cache.put(a, result);
  cache.put(b, result);
  expect(cache.get(a)).not.toHaveProperty("loadLinear");
  cache.put(c, result);
  expect(cache.get(b)).toBeUndefined();
  expect(cache.get(a)?.previewLinearProPhotoRgb).toBe(p);
  cache.put(c, { ...result, analysisLinearProPhotoRgb: p.slice() });
  expect(cache.get(a)).toBeUndefined();
  expect(cache.get(c)).not.toHaveProperty("gamma2ProPhotoRgb16");
  cache.put(c, { ...result, analysisLinearProPhotoRgb: new Float32Array(4) });
  expect(cache.get(c)).toBeUndefined();
  cache.put(a, result);
  cache.clear();
  expect(cache.get(a)).toBeUndefined();
});

test.each([100, 1000, 1000000])("early RAW and linear previews equal stored previews at target %i", async target => {
  const width = 47, height = 39;
  const source = Float32Array.from({ length: width * height * 3 }, (_, i) => (i * 37 % 256) / 64);
  const stored = encodeAppliedInput(source, width, height);
  const { session, get } = fixture(width, height, 3);
  let offset = 0;
  get.mockImplementation(() => {
    const start = offset;
    offset += width * 3 * 3;
    return stored.slice(start, offset);
  });
  const expected = await sampleInputPreview(session, 0, target, new AbortController().signal);
  expect(sampleDecodedPreview(source, width, height, target)).toEqual(expected);
  expect(sampleDecodedPreview(stored, width, height, target)).toEqual(expected);
});
