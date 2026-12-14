import {
  StfSobelRgbReadAhead, validateStfSobelRgbReadAheadDepth,
  DEFAULT_STF_SOBEL_RGB_READ_AHEAD_DEPTH,
} from "./stf-sobel-rgb-read-ahead";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("RGB prefetch validates bounded depths and defaults to the experimental two-frame candidate", () => {
  expect(DEFAULT_STF_SOBEL_RGB_READ_AHEAD_DEPTH).toBe(2);
  for (const depth of [1, 2, 3]) expect(validateStfSobelRgbReadAheadDepth(depth)).toBe(depth);
  for (const invalid of [0, 4, 1.5, NaN, "2", null]) {
    expect(() => validateStfSobelRgbReadAheadDepth(invalid)).toThrow();
  }
});

for (const depth of [1, 2, 3] as const) {
  test(`RGB read ahead ${depth}: never starts more than the bound and preserves ordered accumulation`, async () => {
    const reads = Array.from({ length: 7 }, () => deferred<Float32Array>());
    const started: number[] = [];
    const queue = new StfSobelRgbReadAhead(7, depth, (index) => {
      started.push(index);
      return reads[index].promise;
    });
    expect(started).toEqual(Array.from({ length: depth }, (_, index) => index));
    const first = queue.next();
    // Later reads may finish first: the consumer must not reorder frames.
    for (let index = depth - 1; index >= 1; index--) reads[index].resolve(new Float32Array([index + 0.1]));
    reads[0].resolve(new Float32Array([0.1]));
    const firstFrame = await first;
    expect(firstFrame[0]).toBeCloseTo(Math.fround(0.1), 5);
    let expectedNextToStart = depth;
    expect(started).toEqual(Array.from({ length: Math.min(7, depth + 1) }, (_, index) => index));
    const accepted: number[] = [firstFrame[0]];
    // Advance in source-frame order regardless of the read promise completion order.
    for (let index = 1; index < 7; index++) {
      if (index >= depth) reads[index].resolve(new Float32Array([index + 0.1]));
      const value = await queue.next();
      accepted.push(value[0]);
      expectedNextToStart++;
      expect(started.length).toBe(Math.min(7, expectedNextToStart + 1));
      expect(queue.peakPending).toBe(depth);
    }
    expect(accepted).toEqual(Array.from({ length: 7 }, (_, index) => Math.fround(index + 0.1)));
    queue.dispose();
    expect(validateStfSobelRgbReadAheadDepth(depth)).toBe(depth);
  });
}

test("read ahead propagates an early prefetched failure at the failed frame, not before", async () => {
  const reads = Array.from({ length: 3 }, () => deferred<number>());
  const queue = new StfSobelRgbReadAhead(3, 3, (i) => reads[i].promise);
  const failure = new Error("canonical chunk read failed");
  reads[2].reject(failure); // reject before first frame is consumed
  reads[0].resolve(10);
  reads[1].resolve(20);
  expect(await queue.next()).toBe(10);
  expect(await queue.next()).toBe(20);
  let caught: unknown;
  try { await queue.next(); } catch (error) { caught = error; }
  expect(caught).toBe(failure);
});

test("read ahead releases pending references on disposal and rejects further consumption", async () => {
  const queue = new StfSobelRgbReadAhead(5, 3, async (index) => index);
  expect(await queue.next()).toBe(0);
  queue.dispose();
  let raised = false;
  try { await queue.next(); } catch { raised = true; }
  expect(raised).toBe(true);
});

test("read ahead handles a synchronous read exception as a frame-specific rejection", async () => {
  const queue = new StfSobelRgbReadAhead(3, 2, (index) => {
    if (index === 1) throw new Error("bad image");
    return Promise.resolve(index);
  });
  expect(await queue.next()).toBe(0);
  let actual = "";
  try { await queue.next(); } catch (error) { actual = (error as Error).message; }
  expect(actual).toBe("bad image");
});

test("1/2/3 read-ahead modes keep Float32 weighted accumulation bit-identical", async () => {
  const frames = Array.from({ length: 7 }, (_, index) =>
    Float32Array.from({ length: 39 }, (_, pixel) => Math.fround((index + 0.17) / (pixel + 1.23))));
  const weights = Float32Array.from([0.1, 0.13, 0.17, 0.21, 0.07, 0.15, 0.17]);
  async function merge(depth: 1 | 2 | 3): Promise<Float32Array> {
    const reads = new StfSobelRgbReadAhead(frames.length, depth,
      async (index) => frames[index].slice());
    const result = new Float32Array(frames[0].length);
    try {
      for (let index = 0; index < frames.length; index++) {
        const rgb = await reads.next();
        // Keep production's source-frame summation order and Float32 writes.
        for (let pixel = 0; pixel < rgb.length; pixel++) result[pixel] += rgb[pixel] * weights[index];
      }
    } finally { reads.dispose(); }
    return result;
  }
  const reference = await merge(1);
  expect(Array.from(await merge(2))).toEqual(Array.from(reference));
  expect(Array.from(await merge(3))).toEqual(Array.from(reference));
});
