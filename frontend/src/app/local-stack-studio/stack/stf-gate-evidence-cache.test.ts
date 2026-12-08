import { StfGateEvidenceCache, STF_GATE_EVIDENCE_MAX_BYTES } from "./stf-gate-evidence-cache";
import { buildStfGateEvidenceCacheKey, buildStfBaseConfidenceCacheKey } from "./stf-base-confidence";
import { buildStfFrameSet } from "./stf-frame-generation";
import { createStfSourceTonePlans, prepareStfFrameSetForTone } from "./stf-frame-density";
import { buildStfSourceCacheKey } from "./stf-process-cache";

const realFNumbers = [2, 2.8, 4, 5.6];
const alignment = { normalizationMode: "center-fit", targetWidth: 100, targetHeight: 80 };
const realAnalysisKey = "session:alignment:gain:FNumbers:CoC2-v1";

function config(radial: 0 | 2, mode: "interpolation-1" | "interpolation-3" | "extrapolation-2") {
  const prepared = prepareStfFrameSetForTone(
    buildStfFrameSet(realFNumbers, radial, mode), realFNumbers,
    createStfSourceTonePlans([1, 1, 1, 1], [0, 0, 0, 0]), 0.8, radial,
  );
  const sourceKey = buildStfSourceCacheKey({
    sessionId: "session", width: 100, height: 80, alignmentPlan: alignment,
    matrices: [[], [], [], []], gains: [1, 1, 1, 1], scaledLogs: [0, 0, 0, 0],
    weights: prepared.realWeights, toneReferenceIndex: 1, frameSet: prepared,
  });
  const gateKey = buildStfBaseConfidenceCacheKey(realAnalysisKey, 0.3, prepared.realWeights);
  return { sourceKey, gateKey, evidenceKey: buildStfGateEvidenceCacheKey(realAnalysisKey),
    weights: Array.from(prepared.realWeights) };
}

describe("STF cache identities under Process setting changes", () => {
  test("Radial attenuation A→B→A invalidates source/base but reuses real Sobel and CoC", () => {
    const a = config(0, "interpolation-1");
    const b = config(2, "interpolation-1");
    const backToA = config(0, "interpolation-1");
    expect(a.sourceKey).not.toBe(b.sourceKey);
    expect(a.gateKey).not.toBe(b.gateKey);
    expect(a.evidenceKey).toBe(b.evidenceKey);
    expect(backToA).toEqual(a);
  });
  test("Frame generation A→B→A separates generated Source and weight-dependent base", () => {
    const a = config(0, "interpolation-1");
    const b = config(0, "interpolation-3");
    const c = config(0, "extrapolation-2");
    expect(b.sourceKey).not.toBe(a.sourceKey);
    expect(c.sourceKey).not.toBe(a.sourceKey);
    expect(b.gateKey).not.toBe(a.gateKey);
    expect(c.gateKey).not.toBe(a.gateKey);
    expect(b.evidenceKey).toBe(a.evidenceKey);
    expect(c.evidenceKey).toBe(a.evidenceKey);
    expect(config(0, "interpolation-1").gateKey).toBe(a.gateKey);
  });
  test("Subject area affects denoise/base but not real-only evidence", () => {
    const source = config(0, "interpolation-1");
    expect(buildStfBaseConfidenceCacheKey(realAnalysisKey, 0.4, source.weights))
      .not.toBe(source.gateKey);
    expect(buildStfGateEvidenceCacheKey(realAnalysisKey)).toBe(source.evidenceKey);
    expect(buildStfGateEvidenceCacheKey(realAnalysisKey + ":new-tone"))
      .not.toBe(source.evidenceKey);
  });
  test("Retained evidence is bounded, keyed, and cleared on input replacement", () => {
    const cache = new StfGateEvidenceCache();
    const value = { normalizedRawOverCoC: Float32Array.of(0, 0.5, 0.7, 1),
      coarseForNoiseC: Float32Array.of(0.1, 0.25, 0.3, 0.4), coarseP50: 0.25,
      width: 2, height: 2 };
    expect(cache.retain("analysis-A", value)).toBe(true);
    expect(cache.get("analysis-A", 2, 2)).toBe(value);
    expect(cache.get("analysis-B", 2, 2)).toBeNull();
    expect(cache.get("analysis-A", 3, 2)).toBeNull();
    cache.clear();
    expect(cache.get("analysis-A", 2, 2)).toBeNull();
    expect(cache.retain("bad", { ...value, coarseP50: Number.NaN })).toBe(false);
    expect(STF_GATE_EVIDENCE_MAX_BYTES).toBe(128 * 1024 * 1024);
  });
});
