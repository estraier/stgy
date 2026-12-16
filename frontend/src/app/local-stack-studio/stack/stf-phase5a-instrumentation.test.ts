import {
  applyStfGateGaussianUnsharpInPlace,
} from "./stf-gate-gaussian";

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

