import { StfGraphCutMaskCache, STF_GRAPH_CUT_MASK_CACHE_MAX_BYTES } from "./stf-graph-cut-mask-cache";

function entry(size: number) {
  return { mask: new Uint8Array(size), info: {
    workingWidth: size, workingHeight: 1, targetWhiteFraction: 0.3,
    achievedWhiteFraction: 0.29, cuts: 5, areaBias: 0.1,
  } };
}

test("Graph Cut LRU reuses the exact mask on A→B→A, evicts to budget and clears with session", () => {
  const cache = new StfGraphCutMaskCache(30);
  const a = entry(12), b = entry(12), c = entry(12);
  expect(cache.retain("A", a)).toBe(true);
  expect(cache.retain("B", b)).toBe(true);
  expect(cache.get("A")).toBe(a);
  expect(cache.retain("C", c)).toBe(true);
  expect(cache.get("B")).toBeNull();
  expect(cache.get("A")).toBe(a);
  expect(cache.get("C")).toBe(c);
  expect(cache.retain("oversized", entry(31))).toBe(false);
  expect(STF_GRAPH_CUT_MASK_CACHE_MAX_BYTES).toBe(512 * 1024);
  cache.clear();
  expect(cache.get("A")).toBeNull();
});

test("Graph Cut cache rejects malformed geometries and data", () => {
  const cache = new StfGraphCutMaskCache();
  expect(cache.retain("bad", { ...entry(10), info: { ...entry(10).info, workingHeight: 2 } })).toBe(false);
  expect(cache.retain("", entry(10))).toBe(false);
  expect(cache.get("bad")).toBeNull();
});
