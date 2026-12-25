import { InputDisplayCache } from "./input-preview-cache";

test("display frames reuse RGBA and evict by bytes in LRU order", () => {
  const cache = new InputDisplayCache(8);
  const [a, b, c] = [{}, {}, {}] as File[];
  const pixels = new Uint8ClampedArray(4);
  cache.put(a, 1, 1, pixels);
  cache.put(b, 1, 1, pixels.slice());
  expect(cache.get(a)?.rgba).toBe(pixels);
  cache.put(c, 1, 1, pixels.slice());
  expect(cache.get(b)).toBeUndefined();
  expect(cache.get(a)?.rgba).toBe(pixels);
  cache.put(a, 3, 1, new Uint8ClampedArray(12));
  expect(cache.get(a)).toBeUndefined();
  expect(cache.get(c)).toBeDefined();
  cache.clear();
  expect(cache.get(c)).toBeUndefined();
});
