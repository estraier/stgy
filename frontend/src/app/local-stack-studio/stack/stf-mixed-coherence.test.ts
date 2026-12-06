import {
  createStfMixedDirectionEvidence, accumulateStfMixedDirectionEvidence,
  accumulateStfMixedFrameCore,
  mixStfFineWithCoherenceInPlace,
} from "./stf-mixed-coherence";

function mix(frames: Array<{ x: number; y: number; group: number }>, weights: number[], coherenceWeight = 1): number {
  const evidence = createStfMixedDirectionEvidence(1);
  const counts = new Int32Array(weights.length);
  const sumsX = new Float32Array(weights.length);
  const sumsY = new Float32Array(weights.length);
  for (const frame of frames) {
    counts[frame.group]++;
    sumsX[frame.group] += frame.x;
    sumsY[frame.group] += frame.y;
    accumulateStfMixedDirectionEvidence(evidence, Float32Array.of(frame.x), Float32Array.of(frame.y));
  }
  const output = Float32Array.of(1);
  mixStfFineWithCoherenceInPlace(output, sumsX, sumsY, counts, Float32Array.from(weights), evidence, coherenceWeight);
  return output[0];
}

describe("STF Coherence cross-real-frame directional agreement", () => {
  test("two stable frame directions retain full coherent sharpness", () => {
    expect(mix([{ x: 1, y: 0, group: 0 }, { x: 2, y: 0, group: 1 }], [0.5, 0.5]))
      .toBeCloseTo((1 + Math.sqrt(2)) / 2, 6);
  });
  test("opposite and orthogonal gradients do not falsely protect a region", () => {
    expect(mix([{ x: 1, y: 0, group: 0 }, { x: -1, y: 0, group: 1 }], [0.5, 0.5]))
      .toBeCloseTo(0.5, 6);
    expect(mix([{ x: 1, y: 0, group: 0 }, { x: 0, y: 1, group: 1 }], [0.5, 0.5]))
      .toBeCloseTo(0.5, 6);
  });
  test("same F group containing two frames still participates in all-frame agreement", () => {
    // Agreement is computed over three real frames, not two group-averages.
    const result = mix([
      { x: 1, y: 0, group: 0 }, { x: -1, y: 0, group: 0 },
      { x: 1, y: 0, group: 1 },
    ], [0.25, 0.75]);
    expect(result).toBeCloseTo(0.5, 6); // first group cancels => coherent=0
  });
  test("agreement is independent of group weighting, but sharpness is weighted", () => {
    const frames = [{ x: 1, y: 0, group: 0 }, { x: 16, y: 0, group: 1 }];
    const a = mix(frames, [0.75, 0.25]);
    const b = mix(frames, [0.25, 0.75]);
    expect(a).toBeCloseTo((1 + 2) / 2, 6);
    expect(b).toBeCloseTo((1 + 8) / 2, 6);
  });
  test("zero gradients are neutral and never turn into NaN", () => {
    expect(mix([{ x: 0, y: 0, group: 0 }, { x: 0, y: 0, group: 1 }], [0.5, 0.5]))
      .toBeCloseTo(0.5, 6);
  });
  test("fused frame-core accumulation matches independent signed/evidence passes", () => {
    const a = createStfMixedDirectionEvidence(3);
    const b = createStfMixedDirectionEvidence(3);
    const normal = Float32Array.of(2, 4, 6);
    const signedX = Float32Array.of(0, 0, 1, 2, 3);
    const signedY = Float32Array.of(0, 0, -1, -2, -3);
    const groupsX = new Float32Array(6), groupsY = new Float32Array(6);
    const target = new Float32Array(3);
    accumulateStfMixedFrameCore(target, Float32Array.of(0, 0, ...normal),
      signedX, signedY, 2, groupsX, groupsY, 1, a);
    accumulateStfMixedDirectionEvidence(b, signedX.subarray(2), signedY.subarray(2));
    expect(Array.from(target)).toEqual(Array.from(normal));
    expect(Array.from(groupsX)).toEqual([0, 0, 0, 1, 2, 3]);
    expect(Array.from(groupsY)).toEqual([0, 0, 0, -1, -2, -3]);
    expect(Array.from(a.sumSquared)).toEqual(Array.from(b.sumSquared));
    expect(Array.from(a.sumMagnitude)).toEqual(Array.from(b.sumMagnitude));
    expect(a.imageCount).toBe(1);
  });

  test("rejects malformed geometry and nonfinite inputs", () => {
    expect(() => createStfMixedDirectionEvidence(0)).toThrow();
    const evidence = createStfMixedDirectionEvidence(1);
    expect(() => accumulateStfMixedDirectionEvidence(evidence, Float32Array.of(NaN), Float32Array.of(0))).toThrow();
    expect(() => mixStfFineWithCoherenceInPlace(Float32Array.of(1), Float32Array.of(1),
      Float32Array.of(0), [1, 1], [0.5, 0.5], evidence)).toThrow();
  });
  test("all Coherence weights follow (S + w*C) / (1+w)", () => {
    const frames = [{ x: 1, y: 0, group: 0 }, { x: 4, y: 0, group: 1 }];
    const coherent = 2; // full agreement; geometric mean of group magnitudes 1 and 4
    for (const weight of [0, 0.6, 0.8, 1, 1.2, 1.4]) {
      const actual = mix(frames, [0.5, 0.5], weight);
      expect(actual).toBeCloseTo((1 + weight * coherent) / (1 + weight), 6);
    }
  });

  test("zero weight bypasses the coherent arrays and leaves ordinary Sobel unchanged", () => {
    const normal = Float32Array.of(0, 1, 3, 12);
    mixStfFineWithCoherenceInPlace(normal, new Float32Array(0), new Float32Array(0),
      [], [], createStfMixedDirectionEvidence(1), 0);
    expect(Array.from(normal)).toEqual([0, 1, 3, 12]);
  });

  test("Coherence weight 1 remains bit-exact to the previous arithmetic mean", () => {
    for (const normal of [0, 0.1, 1, 20]) {
      const evidence = createStfMixedDirectionEvidence(1);
      accumulateStfMixedDirectionEvidence(evidence, Float32Array.of(2), Float32Array.of(0));
      accumulateStfMixedDirectionEvidence(evidence, Float32Array.of(8), Float32Array.of(0));
      const out = Float32Array.of(normal);
      mixStfFineWithCoherenceInPlace(out, Float32Array.of(2, 8), Float32Array.of(0, 0),
        [1, 1], [0.5, 0.5], evidence, 1);
      expect(out[0]).toBe(Math.fround((Math.fround(normal) + 4) * 0.5));
    }
  });

  test("invalid Coherence weight is rejected", () => {
    for (const weight of [-0.1, NaN, Infinity]) {
      expect(() => mixStfFineWithCoherenceInPlace(Float32Array.of(1), new Float32Array(0),
        new Float32Array(0), [], [], createStfMixedDirectionEvidence(1), weight)).toThrow();
    }
  });

});
