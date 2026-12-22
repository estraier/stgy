import { blendStfRestoreStripe, chooseStfRestoreIndex, chooseStfRestoreReferenceIndex, featherStfRestoreGate, resolveStfRestoreFeatherRadius, shapeStfRestoreGateValue, STF_RESTORE_SATURATION_THRESHOLD } from "./stf-restore-blend";

describe("STF Restore", () => {
  test("chooses the middle logarithmic F value regardless of file order", () => {
    expect(chooseStfRestoreIndex([8, 2, 4])).toBe(2);
    expect(chooseStfRestoreIndex([2, 2.8, 4, 5.6, 8])).toBe(2);
    expect(chooseStfRestoreIndex([4])).toBe(0);
    expect(() => chooseStfRestoreIndex([2, Number.NaN, 8])).toThrow();
  });

  test("manual frame rank follows aperture rather than filenames or processing order", () => {
    const apertures = [5.6, 2.8, 8, 2, 4];
    expect(chooseStfRestoreReferenceIndex(apertures, null)).toBe(4); // F4 auto
    expect(chooseStfRestoreReferenceIndex(apertures, 1)).toBe(3); // F2 widest
    expect(chooseStfRestoreReferenceIndex(apertures, 2)).toBe(1); // F2.8
    expect(chooseStfRestoreReferenceIndex(apertures, 3)).toBe(4); // F4
    expect(chooseStfRestoreReferenceIndex(apertures, 4)).toBe(0); // F5.6
    expect(chooseStfRestoreReferenceIndex(apertures, 5)).toBe(2); // F8 narrowest
  });

  test("manual reference selections validate bounds and handle equal F values deterministically", () => {
    expect(chooseStfRestoreReferenceIndex([4, 2, 2, 8], 1)).toBe(1);
    expect(chooseStfRestoreReferenceIndex([4, 2, 2, 8], 2)).toBe(2);
    for (const invalid of [-1, 0, 2.5, 5, Number.NaN]) {
      expect(() => chooseStfRestoreReferenceIndex([2, 4, 8], invalid)).toThrow();
    }
    expect(() => chooseStfRestoreReferenceIndex([2, NaN, 8], 1)).toThrow();
    expect(chooseStfRestoreReferenceIndex([4], 1)).toBe(0);
  });

  test("Gate 1 completely replaces all RGB channels", () => {
    const source = new Float32Array([0, 0.5, 1, 0.4, 0.5, 0.6]);
    const reference = new Float32Array([2, 3, 4, 1, 2, 3]);
    blendStfRestoreStripe(source, reference, new Float32Array([1, 1]), 2, 0);
    expect(Array.from(source)).toEqual(Array.from(reference));
  });

  test("Gate values directly control replacement without dividing by 0.8", () => {
    const input = new Float32Array(5 * 3).fill(0);
    const reference = new Float32Array(5 * 3).fill(4);
    const gate = new Float32Array([0, 0.2, 0.4, 0.6, 0.8]);
    blendStfRestoreStripe(input, reference, gate, 5, 0);
    for (let i = 0; i < 5; i++) {
      for (let c = 0; c < 3; c++) expect(input[i * 3 + c]).toBeCloseTo(i * 0.8, 5);
    }
    expect(gate[0]).toBe(0);
    expect(gate[4]).toBeCloseTo(0.8, 5);
  });

  test("stripe offset reads its own gate rows and does not change them", () => {
    const gate = new Float32Array([1, 1, 0, 0, 0.8, 0.4]);
    const source = new Float32Array(6).fill(1);
    const reference = new Float32Array(6).fill(3);
    blendStfRestoreStripe(source, reference, gate, 2, 2);
    for (const value of source.subarray(0, 3)) expect(value).toBeCloseTo(2.6, 6);
    for (const value of source.subarray(3)) expect(value).toBeCloseTo(1.8, 6);
    expect(Array.from(gate)).toEqual(Array.from(new Float32Array([1,1,0,0,0.8,0.4])));
  });

  test("overlapping blur halos and standalone stripes match whole-image replacement", () => {
    const width = 3, height = 6;
    const gate = new Float32Array(width * height);
    const original = new Float32Array(width * height * 3);
    const reference = new Float32Array(width * height * 3);
    for (let i = 0; i < width * height; i++) {
      gate[i] = [0, 0.2, 0.4, 0.6, 0.8, 1][i % 6];
      for (let c = 0; c < 3; c++) {
        original[3 * i + c] = i + c;
        reference[3 * i + c] = 10 + i - c;
      }
    }
    const full = original.slice();
    blendStfRestoreStripe(full, reference, gate, width, 0);
    for (const [y, rows] of [[0, 4], [2, 4], [4, 2]] as const) {
      const start = y * width * 3, end = start + rows * width * 3;
      const region = original.slice(start, end);
      blendStfRestoreStripe(region, reference.slice(start, end), gate, width, y);
      for (let i = 0; i < region.length; i++) expect(region[i]).toBeCloseTo(full[start + i], 5);
    }
  });

  test("feather radius uses image diagonal rather than the shorter side", () => {
    expect(resolveStfRestoreFeatherRadius(3000, 4000)).toBe(15);
    expect(resolveStfRestoreFeatherRadius(4000, 3000)).toBe(15);
    expect(resolveStfRestoreFeatherRadius(4000, 4000)).toBe(17);
    expect(resolveStfRestoreFeatherRadius(1, 1)).toBe(1);
    expect(() => resolveStfRestoreFeatherRadius(0, 4000)).toThrow();
  });

  test("centered feather smooths both sides of a boundary without shifting it", () => {
    const width = 11, height = 86;
    const gate = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 5; x < width; x++) gate[y * width + x] = 1;
    }
    const feathered = featherStfRestoreGate(gate, width, height, 2);
    expect(feathered[2 * width + 2]).toBe(0);
    expect(feathered[2 * width + 8]).toBe(1);
    expect(feathered[2 * width + 4]).toBeGreaterThan(0);
    expect(feathered[2 * width + 4]).toBeLessThan(0.5);
    expect(feathered[2 * width + 5]).toBeGreaterThan(0.5);
    expect(feathered[2 * width + 5]).toBeLessThan(1);
    expect(feathered[2 * width + 4] + feathered[2 * width + 5]).toBeCloseTo(1, 5);
    expect(gate[2 * width + 4]).toBe(0);
    expect(gate[2 * width + 5]).toBe(1);
  });

  test("feathering suppresses unsupported masks and does not introduce stripe seams", () => {
    const width = 9, height = 103;
    const gate = Float32Array.from({length: width * height}, (_, i) => i % width < 4 ? 0.2 : 0.9);
    const feathered = featherStfRestoreGate(gate, width, height, 2);
    for (let y = 1; y < height; y++) {
      for (let x = 0; x < width; x++) {
        expect(feathered[y * width + x]).toBeCloseTo(feathered[x], 6);
      }
    }
    const constant = featherStfRestoreGate(new Float32Array(45).fill(0.6), 9, 5, 3);
    for (const value of constant) expect(value).toBe(0);
  });


  test("Restore applies the 0.98 linear saturation after the fixed-endpoint sigmoid", () => {
    expect(STF_RESTORE_SATURATION_THRESHOLD).toBe(0.98);
    expect(shapeStfRestoreGateValue(0)).toBe(0);
    expect(shapeStfRestoreGateValue(1)).toBe(1);
    // Sigmoid maps input 0.7 to 0.5, then the linear saturation maps 0.5 to 0.5/0.98.
    expect(shapeStfRestoreGateValue(0.7)).toBeCloseTo(0.5 / 0.98, 12);
    expect(shapeStfRestoreGateValue(0.6)).toBeCloseTo(0.11920228873417801 / 0.98, 10);
    expect(shapeStfRestoreGateValue(0.8)).toBeCloseTo(0.8826895721738017 / 0.98, 10);
    // The sigmoid itself stays below 1 for these inputs, but clipping gives full Restore.
    expect(shapeStfRestoreGateValue(0.88)).toBeGreaterThan(0.99);
    expect(shapeStfRestoreGateValue(0.88)).toBeLessThan(1);
    for (const value of [0.89, 0.90, 0.95, 0.98, 0.9999, 1]) {
      expect(shapeStfRestoreGateValue(value)).toBe(1);
    }
    let previous = 0;
    for (let i = 0; i <= 1000; i++) {
      const shaped = shapeStfRestoreGateValue(i / 1000);
      expect(shaped).toBeGreaterThanOrEqual(previous - 1e-12);
      expect(shaped).toBeLessThanOrEqual(1);
      previous = shaped;
    }
    for (const invalid of [NaN, Infinity, -Infinity, -0.01, 1.01]) {
      expect(() => shapeStfRestoreGateValue(invalid)).toThrow();
    }
  });

  test("Restore saturation happens before Gaussian, retaining full replacement in the plateau", () => {
    const width = 21, height = 47;
    const gate = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 10; x < width; x++) gate[y * width + x] = 0.9;
    }
    const original = gate.slice();
    const shaped = featherStfRestoreGate(gate, width, height, 0);
    expect(shaped[2 * width + 0]).toBe(0);
    expect(shaped[2 * width + 20]).toBe(1);
    const feathered = featherStfRestoreGate(gate, width, height, 2);
    expect(feathered[2 * width + 0]).toBe(0);
    expect(feathered[2 * width + 20]).toBe(1);
    expect(feathered[2 * width + 9]).toBeGreaterThan(0);
    expect(feathered[2 * width + 9]).toBeLessThan(0.5);
    expect(feathered[2 * width + 10]).toBeGreaterThan(0.5);
    expect(feathered[2 * width + 10]).toBeLessThan(1);
    expect(gate).toEqual(original);

    // A full replacement alpha must produce exactly the reference RGB values.
    const image = new Float32Array([1, 2, 3]);
    const reference = new Float32Array([4, 5, 6]);
    blendStfRestoreStripe(image, reference, new Float32Array([feathered[2 * width + 20]]), 1, 0);
    expect(image).toEqual(reference);
  });

  test("Restore gate is sigmoid-shaped before Gaussian, with unchanged source gate", () => {
    const width = 21, height = 30;
    const gate = new Float32Array(width * height).fill(1);
    // Five weak rows, backed by a 525-pixel core outside the Gaussian.
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < width; x++) gate[y * width + x] = x < 10 ? 0.6 : 0.8;
    }
    const original = gate.slice();
    const shaped = featherStfRestoreGate(gate, width, height, 0);
    expect(shaped[2]).toBeCloseTo(shapeStfRestoreGateValue(0.6), 6);
    expect(shaped[19]).toBeCloseTo(shapeStfRestoreGateValue(0.8), 6);
    const feathered = featherStfRestoreGate(gate, width, height, 2);
    expect(feathered[0]).toBeCloseTo(shaped[0], 6);
    expect(feathered[width - 1]).toBeCloseTo(shaped[width - 1], 6);
    expect(feathered[9]).toBeGreaterThan(shaped[9]);
    expect(feathered[10]).toBeLessThan(shaped[10]);
    expect(gate).toEqual(original);
  });

  test("rejects inconsistent gate and stripe geometry", () => {
    expect(() => blendStfRestoreStripe(new Float32Array(6), new Float32Array(3), new Float32Array(2), 2, 0)).toThrow();
  });
});
