import {
  CANONICAL_LINEAR_RANGE_MAX,
  CANONICAL_NEGATIVE_EXCURSION_TOLERANCE,
  CANONICAL_UPPER_ROUNDING_TOLERANCE,
  CanonicalChunkCache,
  canonicalFilesSignature,
  encodeAppliedInput,
  getCanonicalLinearDecodeLut,
  normalizeCanonicalLinearSample,
  readCanonicalLinearRows,
  readCanonicalLinearRowsLowMemory,
  type CanonicalReadableSession,
  type CanonicalImageRecord,
} from "./canonical-source";

test("Canonical signature keeps the same File but separates different bytes with identical metadata", () => {
  const first = new File(["AAAA"], "same.tif", { type: "image/tiff", lastModified: 100 });
  const other = new File(["BBBB"], "same.tif", { type: "image/tiff", lastModified: 100 });
  expect(canonicalFilesSignature([first])).toBe(canonicalFilesSignature([first]));
  expect(canonicalFilesSignature([other])).not.toBe(canonicalFilesSignature([first]));
  const info = { width: 100, height: 100, isRaw: true, exposureScalar: 0.5 };
  const keyed = canonicalFilesSignature([first], [info]);
  expect(canonicalFilesSignature([first], [info])).toBe(keyed);
  expect(canonicalFilesSignature([first], [{ ...info, exposureScalar: 0.6 }])).not.toBe(keyed);
  expect(canonicalFilesSignature([first], [{ ...info, width: 101 }])).not.toBe(keyed);
});

describe("CanonicalChunkCache", () => {
  test("evicts least recently used chunks to stay within its byte limit", () => {
    const cache = new CanonicalChunkCache(8);
    const a = new Uint16Array(2); // 4 bytes
    const b = new Uint16Array(2); // 4 bytes
    const c = new Uint16Array(2); // 4 bytes
    cache.put("s:chunk:0:0", a);
    cache.put("s:chunk:0:1", b);
    expect(cache.get("s:chunk:0:0")).toBe(a); // a becomes newest
    cache.put("s:chunk:0:2", c);
    expect(cache.get("s:chunk:0:0")).toBe(a);
    expect(cache.get("s:chunk:0:1")).toBeNull();
    expect(cache.get("s:chunk:0:2")).toBe(c);
    expect(cache.sizeBytes).toBe(8);
  });

  test("keeps one oversized chunk so a read can complete", () => {
    const cache = new CanonicalChunkCache(4);
    const oversized = new Uint16Array(4); // 8 bytes
    cache.put("s:chunk:0:0", oversized);
    expect(cache.get("s:chunk:0:0")).toBe(oversized);
    expect(cache.sizeEntries).toBe(1);
    expect(cache.sizeBytes).toBe(8);
  });

  test("can clear only one canonical session", () => {
    const cache = new CanonicalChunkCache(32);
    cache.put("a:chunk:0:0", new Uint16Array(2));
    cache.put("b:chunk:0:0", new Uint16Array(2));
    cache.clearSession("a");
    expect(cache.get("a:chunk:0:0")).toBeNull();
    expect(cache.get("b:chunk:0:0")).not.toBeNull();
  });
});


describe("normalizeCanonicalLinearSample", () => {
  test("absorbs only tiny finite floating-point excursions at the storage boundaries", () => {
    expect(normalizeCanonicalLinearSample(-0.000010203495548921637)).toBe(0);
    expect(normalizeCanonicalLinearSample(-CANONICAL_NEGATIVE_EXCURSION_TOLERANCE)).toBe(0);
    expect(normalizeCanonicalLinearSample(CANONICAL_LINEAR_RANGE_MAX + CANONICAL_UPPER_ROUNDING_TOLERANCE)).toBe(CANONICAL_LINEAR_RANGE_MAX);
    expect(normalizeCanonicalLinearSample(0.18)).toBe(0.18);
    // Supported Display P3 / Rec.2020 -> ProPhoto matrices can legitimately
    // produce tiny negative channels at saturated gamut boundaries.
    expect(normalizeCanonicalLinearSample(-0.00127175)).toBe(0);
    expect(normalizeCanonicalLinearSample(-0.00233881)).toBe(0);
  });

  test("does not hide real out-of-domain or non-finite data", () => {
    expect(() => normalizeCanonicalLinearSample(-0.01)).toThrow(/outside the supported/);
    expect(() => normalizeCanonicalLinearSample(CANONICAL_LINEAR_RANGE_MAX + 0.001)).toThrow(/outside the supported/);
    expect(() => normalizeCanonicalLinearSample(Number.NaN)).toThrow(/not finite/);
    expect(() => normalizeCanonicalLinearSample(Number.POSITIVE_INFINITY)).toThrow(/not finite/);
  });
});


describe("readCanonicalLinearRowsLowMemory", () => {
  const sessionWithCachedChunks = (): CanonicalReadableSession => {
    const chunkCache = new CanonicalChunkCache(128);
    // Image: width 2, height 3, RGB 16bit; rowsPerChunk=2.
    chunkCache.put("test:chunk:0:0", new Uint16Array([
      0, 32768, 65535, 100, 200, 300,
      500, 1000, 2000, 3000, 4000, 5000,
    ]));
    chunkCache.put("test:chunk:0:1", new Uint16Array([
      6000, 7000, 8000, 9000, 10000, 11000,
    ]));
    return {
      id: "test",
      db: {} as IDBDatabase, // The cached chunks avoid IndexedDB access.
      chunkCache,
      images: [{ width: 2, height: 3, rowsPerChunk: 2, complete: true, fileName: "test.tif" } as CanonicalImageRecord],
    };
  };

  test("decodes identical Float32 values across chunk boundaries and for partial rows", async () => {
    const session = sessionWithCachedChunks();
    for (const [startRow, rowCount] of [[0, 3], [1, 2], [2, 1], [0, 0]]) {
      const oldRows = await readCanonicalLinearRows(session, 0, startRow, rowCount);
      const newRows = await readCanonicalLinearRowsLowMemory(session, 0, startRow, rowCount);
      expect(newRows).toEqual(oldRows);
    }
  });

  test("rejects out-of-bounds requests instead of masking corrupt input", async () => {
    const session = sessionWithCachedChunks();
    await expect(readCanonicalLinearRowsLowMemory(session, 0, -1, 1)).rejects.toThrow("out of bounds");
    await expect(readCanonicalLinearRowsLowMemory(session, 0, 2, 2)).rejects.toThrow("out of bounds");
  });
});

test("Apply uses canonical gamma-2 RGB16 including the linear range above white", () => {
  const source = new Float32Array([0, 0.25, 1, 1.5, 2, 4]);
  const encoded = encodeAppliedInput(source, 2, 1);
  const lut = getCanonicalLinearDecodeLut();
  for (let i = 0; i < source.length; i++) {
    expect(Math.abs(lut[encoded[i]] - source[i])).toBeLessThan(0.00007);
  }
  expect(() => encodeAppliedInput(source, 1, 1)).toThrow();
  expect(() => encodeAppliedInput(new Float32Array([0, NaN, 1]), 1, 1)).toThrow();
});
