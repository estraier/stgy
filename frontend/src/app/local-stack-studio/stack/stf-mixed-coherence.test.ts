import {
  createStfMixedDirectionEvidence, accumulateStfMixedDirectionEvidence,
  accumulateStfMixedFrameCore,
  mixStfFineWithCoherenceInPlace, buildStfCoherenceAgreementMap,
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
      .toBeCloseTo(Math.sqrt(Math.sqrt(2)), 6);
  });
  test("opposite and orthogonal gradients do not falsely protect a region", () => {
    expect(mix([{ x: 1, y: 0, group: 0 }, { x: -1, y: 0, group: 1 }], [0.5, 0.5]))
      .toBeCloseTo(0, 6);
    expect(mix([{ x: 1, y: 0, group: 0 }, { x: 0, y: 1, group: 1 }], [0.5, 0.5]))
      .toBeCloseTo(0, 6);
  });
  test("same F group containing two frames still participates in all-frame agreement", () => {
    // Agreement is computed over three real frames, not two group-averages.
    const result = mix([
      { x: 1, y: 0, group: 0 }, { x: -1, y: 0, group: 0 },
      { x: 1, y: 0, group: 1 },
    ], [0.25, 0.75]);
    expect(result).toBeCloseTo(0, 6); // first group cancels => coherent=0
  });
  test("agreement is independent of group weighting, but sharpness is weighted", () => {
    const frames = [{ x: 1, y: 0, group: 0 }, { x: 16, y: 0, group: 1 }];
    const a = mix(frames, [0.75, 0.25]);
    const b = mix(frames, [0.25, 0.75]);
    expect(a).toBeCloseTo(Math.sqrt(2), 6);
    expect(b).toBeCloseTo(Math.sqrt(8), 6);
  });
  test("zero gradients are neutral and never turn into NaN", () => {
    expect(mix([{ x: 0, y: 0, group: 0 }, { x: 0, y: 0, group: 1 }], [0.5, 0.5]))
      .toBeCloseTo(0, 6);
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
  test("all positive Coherence weights use the weighted geometric mean", () => {
    const frames = [{ x: 1, y: 0, group: 0 }, { x: 4, y: 0, group: 1 }];
    const coherent = 2; // full agreement; F-group geometric mean of 1 and 4
    for (const weight of [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5]) {
      const actual = mix(frames, [0.5, 0.5], weight);
      expect(actual).toBeCloseTo(Math.exp((Math.log(1) + weight * Math.log(coherent)) / (1 + weight)), 6);
    }
  });

  test("zero coherent evidence suppresses Fine for any positive weight", () => {
    for (const weight of [0.5, 0.7, 1.5]) {
      expect(mix([{ x: 1, y: 0, group: 0 }, { x: -1, y: 0, group: 1 }],
        [0.5, 0.5], weight)).toBe(0);
    }
  });

  test("zero weight bypasses the coherent arrays and leaves ordinary Sobel unchanged", () => {
    const normal = Float32Array.of(0, 1, 3, 12);
    mixStfFineWithCoherenceInPlace(normal, new Float32Array(0), new Float32Array(0),
      [], [], createStfMixedDirectionEvidence(1), 0);
    expect(Array.from(normal)).toEqual([0, 1, 3, 12]);
  });

  test("Coherence 1 matches the previous gm:1.0 geometric blend", () => {
    for (const normal of [0, 0.1, 1, 20]) {
      const evidence = createStfMixedDirectionEvidence(1);
      accumulateStfMixedDirectionEvidence(evidence, Float32Array.of(2), Float32Array.of(0));
      accumulateStfMixedDirectionEvidence(evidence, Float32Array.of(8), Float32Array.of(0));
      const out = Float32Array.of(normal);
      mixStfFineWithCoherenceInPlace(out, Float32Array.of(2, 8), Float32Array.of(0, 0),
        [1, 1], [0.5, 0.5], evidence, 1);
      expect(out[0]).toBe(normal > 0
        ? Math.fround(Math.exp((Math.log(Math.fround(normal)) + Math.log(4)) / 2)) : 0);
    }
  });

  test("invalid Coherence weight is rejected", () => {
    for (const weight of [-0.1, NaN, Infinity]) {
      expect(() => mixStfFineWithCoherenceInPlace(Float32Array.of(1), new Float32Array(0),
        new Float32Array(0), [], [], createStfMixedDirectionEvidence(1), weight)).toThrow();
    }
  });

});

describe("STF Coherence EXP standalone agreement", () => {
  test("aligned, opposite, and perpendicular real-frame gradients", () => {
    const evidence = createStfMixedDirectionEvidence(3);
    accumulateStfMixedDirectionEvidence(evidence, Float32Array.of(1, 1, 1), Float32Array.of(0, 0, 0));
    accumulateStfMixedDirectionEvidence(evidence, Float32Array.of(2, -2, 0), Float32Array.of(0, 0, 2));
    const map = buildStfCoherenceAgreementMap(
      Float32Array.of(1, 1, 1, 2, -2, 0),
      Float32Array.of(0, 0, 0, 0, 0, 2), evidence, 2);
    expect(map[0]).toBeCloseTo(1);
    expect(map[1]).toBeCloseTo(0);
    expect(map[2]).toBeCloseTo(0);
  });
  test("zero gradients are finite zero and invalid sizes fail", () => {
    const evidence = createStfMixedDirectionEvidence(1);
    accumulateStfMixedDirectionEvidence(evidence, Float32Array.of(0), Float32Array.of(0));
    accumulateStfMixedDirectionEvidence(evidence, Float32Array.of(0), Float32Array.of(0));
    expect(buildStfCoherenceAgreementMap(Float32Array.of(0, 0), Float32Array.of(0, 0), evidence, 2)[0]).toBe(0);
    expect(() => buildStfCoherenceAgreementMap(Float32Array.of(0), Float32Array.of(0), evidence, 2)).toThrow();
  });
});
