import {
  applyStfFixedAutoGaussianInPlace, applyStfGateGaussianUnsharpInPlace,
} from "./stf-gate-gaussian";
import {
  buildStfNoiseCFromSpatialCoherence, buildStfRawNoiseCFromReducedLuminance,
  buildStfInverseNoiseCFromLuminanceAt4MP,
} from "./stf-noise-mask";

const fixture = (width: number, height: number) => Float32Array.from(
  { length: width * height }, (_, i) =>
    Math.fround(((i * 71 + Math.floor(i / width) * 31) % 97) / 96),
);

test("Phase 5A Gate timing is observational for Off, Weak, Medium and Strong", () => {
  const width = 33, height = 23;
  for (const strength of ["off", "weak", "medium", "strong"] as const) {
    const reference = fixture(width, height);
    const measured = reference.slice();
    applyStfGateGaussianUnsharpInPlace(reference, width, height, strength);
    const records: [string, number][] = [];
    applyStfGateGaussianUnsharpInPlace(measured, width, height, strength, undefined,
      (stage, ms) => records.push([stage, ms]));
    expect(Array.from(measured)).toEqual(Array.from(reference));
    if (strength === "off") expect(records).toHaveLength(0);
    else {
      expect(records.map(([label]) => label)).toEqual(["gaussian", "unsharp"]);
      for (const [, ms] of records) expect(ms).toBeGreaterThanOrEqual(0);
    }
  }
});

test("Phase 5A Noise C timings preserve exact raw C and denoise output", () => {
  const width = 43, height = 29;
  const spatial = fixture(width, height);
  const luminance = Float32Array.from(spatial, v => Math.fround(v * 0.2 + 0.1));
  const coarse = Float32Array.from(spatial, v => Math.fround(v * 0.5 + 0.05));
  const observed: [string, number][] = [];
  const rawReference = buildStfRawNoiseCFromReducedLuminance(luminance, coarse, width, height, 0.3);
  const rawMeasured = buildStfRawNoiseCFromReducedLuminance(luminance, coarse, width, height, 0.3,
    (label, ms) => observed.push([label, ms]));
  expect(Array.from(rawMeasured)).toEqual(Array.from(rawReference));
  expect(observed.map(([label]) => label)).toEqual([
    "spatial coherence [4MP]", "Noise B", "Gaussian 15 [4MP]",
    "edge support [4MP]", "raw Noise C total [4MP]",
  ]);
  for (const [, ms] of observed) expect(ms).toBeGreaterThanOrEqual(0);
  const spatialObserved: string[] = [];
  const rawSpatial = buildStfNoiseCFromSpatialCoherence(spatial, coarse, width, height, 0.3,
    label => spatialObserved.push(label));
  expect(rawSpatial).toHaveLength(width * height);
  expect(spatialObserved).toEqual(["Noise B", "Gaussian 15 [4MP]", "edge support [4MP]"]);
  const denoiseReference = buildStfInverseNoiseCFromLuminanceAt4MP(
    luminance, coarse, width, height, 0.3, 0.3);
  const denoiseMeasured = buildStfInverseNoiseCFromLuminanceAt4MP(
    luminance, coarse, width, height, 0.3, 0.3, undefined, undefined,
    (stage, ms) => {
      expect(stage.length).toBeGreaterThan(0);
      expect(ms).toBeGreaterThanOrEqual(0);
    });
  expect(Array.from(denoiseMeasured)).toEqual(Array.from(denoiseReference));
  const gaussianInput = fixture(width, height);
  const unmeasured = gaussianInput.slice();
  applyStfFixedAutoGaussianInPlace(gaussianInput, width, height, 15);
  applyStfFixedAutoGaussianInPlace(unmeasured, width, height, 15);
  expect(Array.from(gaussianInput)).toEqual(Array.from(unmeasured));
});
