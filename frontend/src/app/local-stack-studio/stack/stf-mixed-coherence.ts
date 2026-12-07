/**
 * STF's F-weighted coherent map uses signed gradients from each *real*
 * frame. The agreement term is computed across all real frames, rather than
 * separately across exposure/aperture groups:
 *
 * A = clamp((|sum g_i|^2 - sum |g_i|^2) /
 *           ((sum |g_i|)^2 - sum |g_i|^2), 0, 1).
 *
 * Negative pairwise agreement is zeroed. The F-group magnitudes still use
 * the same weighted geometric mean as regular STF sharpness. Keep this stage
 * independent of input preparation, Worker orchestration and UI modes.
 */
export type StfMixedDirectionEvidence = {
  sumSquared: Float64Array;
  sumMagnitude: Float64Array;
  imageCount: number;
};

export function createStfMixedDirectionEvidence(pixels: number): StfMixedDirectionEvidence {
  if (!Number.isSafeInteger(pixels) || pixels < 1) throw new Error("Invalid mixed direction geometry.");
  return { sumSquared: new Float64Array(pixels), sumMagnitude: new Float64Array(pixels), imageCount: 0 };
}

export function accumulateStfMixedDirectionEvidence(
  evidence: StfMixedDirectionEvidence, gx: Float32Array, gy: Float32Array,
): void {
  const pixels = evidence.sumSquared.length;
  if (gx.length !== pixels || gy.length !== pixels || evidence.sumMagnitude.length !== pixels) {
    throw new Error("Invalid mixed direction input geometry.");
  }
  for (let i = 0; i < pixels; i++) {
    const x = gx[i], y = gy[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Nonfinite mixed signed gradient.");
    const squared = x * x + y * y;
    evidence.sumSquared[i] += squared;
    evidence.sumMagnitude[i] += Math.sqrt(squared);
  }
  evidence.imageCount++;
}

/** One traversal of a real-frame core stripe accumulates conventional
 * magnitude, signed group sums and all-real-frame direction statistics.
 * Avoids rereading the full signed maps for a separate coherence pass.
 * The caller already selected the core rows using the existing Sobel halo.
 */
export function accumulateStfMixedFrameCore(
  groupNormal: Float32Array, normalRegion: Float32Array,
  signedRegionX: Float32Array, signedRegionY: Float32Array,
  regionCoreOffset: number,
  groupedX: Float32Array, groupedY: Float32Array, groupIndex: number,
  evidence: StfMixedDirectionEvidence,
): void {
  const pixels = groupNormal.length;
  if (!Number.isSafeInteger(regionCoreOffset) || regionCoreOffset < 0 ||
      normalRegion.length !== signedRegionX.length || normalRegion.length !== signedRegionY.length ||
      regionCoreOffset + pixels > normalRegion.length || pixels < 1 ||
      groupedX.length !== groupedY.length || groupedX.length % pixels !== 0 ||
      !Number.isInteger(groupIndex) || groupIndex < 0 || groupIndex >= groupedX.length / pixels ||
      evidence.sumSquared.length !== pixels || evidence.sumMagnitude.length !== pixels) {
    throw new Error("Invalid mixed frame accumulation geometry.");
  }
  const groupOffset = groupIndex * pixels;
  for (let i = 0; i < pixels; i++) {
    const at = regionCoreOffset + i;
    const normal = normalRegion[at], x = signedRegionX[at], y = signedRegionY[at];
    if (!Number.isFinite(normal) || normal < 0 || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("Invalid mixed frame Sobel or signed gradients.");
    }
    groupNormal[i] += normal;
    groupedX[groupOffset + i] += x;
    groupedY[groupOffset + i] += y;
    const squared = x * x + y * y;
    evidence.sumSquared[i] += squared;
    evidence.sumMagnitude[i] += Math.sqrt(squared);
  }
  evidence.imageCount++;
}

/** Geometrically combine conventional group-averaged Sobel with coherent
 * signed-gradient groups directly into normalFine without a second map.
 * Group sums (not averages) are used for agreement across REAL frames.
 * The normal map must already be the official group-weighted geometric mean.
 */
export function mixStfFineWithCoherenceInPlace(
  normalFine: Float32Array, groupedX: Float32Array, groupedY: Float32Array,
  groupCounts: ArrayLike<number>, groupWeights: ArrayLike<number>,
  evidence: StfMixedDirectionEvidence,
  coherenceWeight = 1,
): void {
  if (!(Number.isFinite(coherenceWeight) && coherenceWeight >= 0)) {
    throw new Error("Invalid coherence weight.");
  }
  // The caller skips the Coherent analysis entirely when weight is zero.
  // Keep this fast path for standalone numerical use as well.
  if (coherenceWeight === 0) return;
  const pixels = normalFine.length, groups = groupCounts.length;
  if (pixels < 1 || groups < 2 || evidence.imageCount < 2 ||
      groupedX.length !== pixels * groups || groupedY.length !== pixels * groups ||
      groupWeights.length !== groups || evidence.sumSquared.length !== pixels ||
      evidence.sumMagnitude.length !== pixels) {
    throw new Error("Invalid mixed coherent group geometry.");
  }
  let weightTotal = 0, frameTotal = 0;
  for (let g = 0; g < groups; g++) {
    const count = Number(groupCounts[g]), weight = Number(groupWeights[g]);
    if (!Number.isInteger(count) || count < 1 || !(Number.isFinite(weight) && weight > 0)) {
      throw new Error("Invalid mixed coherent group count or weight.");
    }
    frameTotal += count; weightTotal += weight;
  }
  if (frameTotal !== evidence.imageCount || Math.abs(weightTotal - 1) > 1e-5) {
    throw new Error("Mixed coherent frame statistics do not match F-number groups.");
  }
  for (let p = 0; p < pixels; p++) {
    let totalX = 0, totalY = 0, groupLog = 0, usable = true;
    for (let g = 0; g < groups; g++) {
      const at = g * pixels + p;
      const x = groupedX[at], y = groupedY[at];
      totalX += x; totalY += y;
      const magnitude = Math.fround(Math.hypot(x / Number(groupCounts[g]), y / Number(groupCounts[g])));
      if (!(magnitude > 0)) { usable = false; continue; }
      groupLog += Math.log(magnitude) * Number(groupWeights[g]);
    }
    let coherent = 0;
    const squared = evidence.sumSquared[p], totalMagnitude = evidence.sumMagnitude[p];
    const denominator = totalMagnitude * totalMagnitude - squared;
    if (usable && denominator > 0) {
      const agreement = Math.max(0, Math.min(1,
        (totalX * totalX + totalY * totalY - squared) / denominator));
      coherent = Math.fround(Math.exp(groupLog) * agreement);
    }
    const normal = normalFine[p];
    if (!(Number.isFinite(normal) && normal >= 0 && Number.isFinite(coherent) && coherent >= 0)) {
      throw new Error("Nonfinite mixed sharpness.");
    }
    // Preserve F-group geometric suppression of unstable bokeh: a zero C16
    // suppresses the product; only UI weight=0 bypasses coherence entirely.
    normalFine[p] = normal > 0 && coherent > 0
      ? Math.fround(Math.exp((Math.log(normal) + coherenceWeight * Math.log(coherent)) / (1 + coherenceWeight)))
      : 0;
  }
}

/** Pure real-frame signed-gradient direction agreement, independent of
 * 16MP magnitude and of production Gate. This is the EXP (coherence) signal.
 */
export function buildStfCoherenceAgreementMap(
  groupedX: Float32Array, groupedY: Float32Array,
  evidence: StfMixedDirectionEvidence, groupCount: number,
): Float32Array {
  const pixels = evidence.sumSquared.length;
  if (!Number.isInteger(groupCount) || groupCount < 2 || evidence.imageCount < 2 ||
      groupedX.length !== pixels * groupCount || groupedY.length !== groupedX.length ||
      evidence.sumMagnitude.length !== pixels) {
    throw new Error("Invalid Coherence EXP geometry.");
  }
  const out = new Float32Array(pixels);
  for (let i = 0; i < pixels; i++) {
    let x = 0, y = 0;
    for (let group = 0; group < groupCount; group++) {
      x += groupedX[group * pixels + i];
      y += groupedY[group * pixels + i];
    }
    const squared = evidence.sumSquared[i];
    const magnitude = evidence.sumMagnitude[i];
    const denominator = magnitude * magnitude - squared;
    const value = denominator > 0 ? (x * x + y * y - squared) / denominator : 0;
    if (!Number.isFinite(value)) throw new Error("Nonfinite Coherence EXP agreement.");
    out[i] = Math.fround(Math.max(0, Math.min(1, value)));
  }
  return out;
}
