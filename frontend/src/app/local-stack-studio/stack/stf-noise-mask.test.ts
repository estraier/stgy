import {
  buildStfSpatialCoherenceFromLinear,
  buildStfSpatialCoherenceFromLuminance,
  buildStfGrainMaskFromLinear,
  buildStfNoiseMaskB,
  buildStfNoiseMaskC,
  applyStfNoiseMaskSubjectAreaLinearInPlace,
  invertStfNoiseMaskInPlace,
  buildStfNoiseMaskD,
} from "./stf-noise-mask";

describe("STF noise masks", () => {
  test("spatial coherence is high on a straight edge and low on a flat field", () => {
    const width = 9;
    const height = 9;
    const flat = new Float32Array(width * height * 3);
    flat.fill(0.5);
    const edge = new Float32Array(width * height * 3);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const v = x < width / 2 ? 0 : 1;
        const i = (y * width + x) * 3;
        edge[i] = edge[i + 1] = edge[i + 2] = v;
      }
    }
    const flatCoherence = buildStfSpatialCoherenceFromLinear(flat, width, height);
    const edgeCoherence = buildStfSpatialCoherenceFromLinear(edge, width, height);
    const center = Math.floor(height / 2) * width + Math.floor(width / 2);
    expect(flatCoherence[center]).toBeLessThan(0.05);
    expect(edgeCoherence[center]).toBeGreaterThan(0.7);
  });

  test("luminance-only spatial tensor exactly matches RGB spatial tensor", () => {
    const width = 31, height = 23;
    const rgb = new Float32Array(width * height * 3);
    const luma = new Float32Array(width * height);
    for (let p = 0; p < luma.length; p++) {
      const j = 3 * p;
      rgb[j] = ((p * 17) % 47) / 47;
      rgb[j + 1] = ((p * 23 + 1) % 37) / 37;
      rgb[j + 2] = ((p * 11 + 7) % 43) / 43;
      luma[p] = Math.fround(0.2126 * rgb[j] + 0.7152 * rgb[j + 1] + 0.0722 * rgb[j + 2]);
    }
    const expected = buildStfSpatialCoherenceFromLinear(rgb, width, height);
    const inputCopy = luma.slice();
    const destination = new Float32Array(luma.length);
    expect(buildStfSpatialCoherenceFromLuminance(luma, width, height, destination)).toBe(destination);
    expect(Array.from(destination)).toEqual(Array.from(expected));
    expect(Array.from(luma)).toEqual(Array.from(inputCopy));
    expect(() => buildStfSpatialCoherenceFromLuminance(luma, width, height, luma)).toThrow();
  });

  test("noise C subject-area remapping matches sorted exact quantiles with duplicates", () => {
    for (const size of [2, 3, 8, 31, 200, 1001]) {
      const source = Float32Array.from({ length: size }, (_, i) => ((i * 31 + 7) % 29) / 29);
      const sorted = Array.from(source).sort((a, b) => a - b);
      for (const fraction of [0.1, 0.3, 0.5, 0.75, 0.9]) {
        const q = 1 - fraction;
        const position = q * (size - 1);
        const lower = Math.floor(position);
        const upper = Math.ceil(position);
        const threshold = sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
        const max = sorted[size - 1];
        const actual = applyStfNoiseMaskSubjectAreaLinearInPlace(source.slice(), fraction);
        for (let i = 0; i < size; i++) {
          const expected = max - threshold > 1e-12 ? Math.fround(Math.min(1, Math.max(0, (source[i] - threshold) / (max - threshold)))) : source[i] > threshold ? 1 : 0;
          expect(actual[i]).toBe(expected);
        }
      }
    }
    expect(() => applyStfNoiseMaskSubjectAreaLinearInPlace(Float32Array.from([0, Number.NaN, 1]), 0.3)).toThrow();
  });

  test("mask B is exactly one minus spatial coherence, independently of sharpness", () => {
    const c = Float32Array.from([0, 0.25, 0.5, 1]);
    expect(Array.from(buildStfNoiseMaskB(c))).toEqual([1, 0.75, 0.5, 0]);
    const result = new Float32Array(c.length);
    expect(buildStfNoiseMaskB(c, result)).toBe(result);
    expect(Array.from(result)).toEqual([1, 0.75, 0.5, 0]);
    expect(() => buildStfNoiseMaskB(Float32Array.of(Number.NaN))).toThrow();
    expect(() => buildStfNoiseMaskB(Float32Array.of(-0.1))).toThrow();
    expect(() => buildStfNoiseMaskB(Float32Array.of(1.1))).toThrow();
    expect(() => buildStfNoiseMaskB(Float32Array.of(0), new Float32Array(2))).toThrow();
  });

  test("mask C cannot exceed B, and B/C do not depend on Blur ratio", () => {
    const w = 7, h = 7, pixels = w * h;
    const spatial = new Float32Array(pixels);
    spatial.fill(0.2);
    const coarse = new Float32Array(pixels);
    const b = buildStfNoiseMaskB(spatial);
    const result = buildStfNoiseMaskC(b, coarse, spatial, w, h, 0.64);
    for (let i = 0; i < pixels; i++) {
      expect(result[i]).toBeLessThanOrEqual(b[i]);
      expect(result[i]).toBeGreaterThanOrEqual(0);
      expect(b[i]).toBeCloseTo(0.8, 6);
    }
  });

  test("mask C suppresses flat interiors near coherent surrounding edges", () => {
    const width = 7;
    const height = 7;
    const pixels = width * height;
    const b = new Float32Array(pixels);
    b.fill(1);
    const coarse = new Float32Array(pixels);
    const spatial = new Float32Array(pixels);
    const center = 3 * width + 3;
    // Simulated ring around the center.
    for (const index of [2 * width + 3, 4 * width + 3, 3 * width + 2, 3 * width + 4]) {
      coarse[index] = 1;
      spatial[index] = 1;
    }
    const c = buildStfNoiseMaskC(b, coarse, spatial, width, height, 0.64);
    expect(c[center]).toBeLessThan(0.6);
    expect(c[0]).toBeGreaterThan(0.75);
    for (const value of c) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });


  test("mask C surround support decays with distance instead of staying flat to the full radius", () => {
    const width = 9;
    const height = 9;
    const pixels = width * height;
    const b = new Float32Array(pixels);
    b.fill(1);
    const coarse = new Float32Array(pixels);
    const spatial = new Float32Array(pixels);
    const centerX = 4;
    const centerY = 4;
    const center = centerY * width + centerX;
    coarse[center] = 1;
    spatial[center] = 1;
    const c = buildStfNoiseMaskC(b, coarse, spatial, width, height, 0.64);
    expect(c[center]).toBeCloseTo(0, 7);
    expect(c[center + 1]).toBeLessThan(c[center + 2]);
    expect(c[center + 2]).toBeLessThanOrEqual(1);
    expect(c[center + 2]).toBeGreaterThan(0.9);
  });

  test("grain mask distinguishes speckle from a nearby smooth flat region", () => {
    const width = 15;
    const height = 15;
    const mixed = new Float32Array(width * height * 3);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const v = x < width / 2 ? 0.5 : ((x + y) & 1) === 0 ? 0.45 : 0.55;
        const i = (y * width + x) * 3;
        mixed[i] = mixed[i + 1] = mixed[i + 2] = v;
      }
    }
    const mask = buildStfGrainMaskFromLinear(mixed, width, height);
    const centerY = Math.floor(height / 2) * width;
    expect(mask[centerY + 2]).toBeLessThan(0.05);
    expect(mask[centerY + width - 3]).toBeGreaterThan(0.6);
  });

  test("mask D keeps only the grainy subset of mask C", () => {
    const c = Float32Array.from([1, 0.8, 0.2, 0]);
    const grain = Float32Array.from([0, 0.5, 1, 1]);
    const d = buildStfNoiseMaskD(c, grain);
    expect(d[0]).toBe(0);
    expect(d[1]).toBeCloseTo(0.4, 7);
    expect(d[2]).toBeCloseTo(0.2, 7);
    expect(d[3]).toBe(0);
    for (const value of d) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });


  test("noise C subject-area remap maps [P(1-s), P100] linearly to [0,1]", () => {
    const values = Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const mapped = applyStfNoiseMaskSubjectAreaLinearInPlace(values.slice(), 0.3);
    expect(Array.from(mapped.subarray(0, 7))).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(mapped[7]).toBeCloseTo(0.7 / 2.7, 7);
    expect(mapped[8]).toBeCloseTo(1.7 / 2.7, 7);
    expect(mapped[9]).toBe(1);
  });

  test("EXP (1-noise C) is the exact complement after P70-P100 linear mapping", () => {
    const structural = Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const original = applyStfNoiseMaskSubjectAreaLinearInPlace(structural, 0.3);
    const inverse = invertStfNoiseMaskInPlace(original.slice());
    expect(Array.from(inverse.subarray(0, 7))).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(inverse[7]).toBeCloseTo(1 - 0.7 / 2.7, 7);
    expect(inverse[8]).toBeCloseTo(1 - 1.7 / 2.7, 7);
    expect(inverse[9]).toBe(0);
    for (let i = 0; i < original.length; i += 1) {
      expect(inverse[i]).toBe(Math.fround(1 - original[i]));
    }
    expect(() => invertStfNoiseMaskInPlace(Float32Array.of(Number.NaN))).toThrow();
    expect(() => invertStfNoiseMaskInPlace(Float32Array.of(-0.1))).toThrow();
    expect(() => invertStfNoiseMaskInPlace(Float32Array.of(1.1))).toThrow();
  });

});
