/** Verify that the new weight-only Worker path preserves the original RGB
 * accumulation rounding; a mathematically equivalent luma-first sum is not
 * necessarily bit-identical to the existing three-channel blend. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vm from "node:vm";
import * as ts from "typescript";

const path = join(__dirname, "../workers/stf-additional-blur.worker.ts");
const source = ts.createSourceFile("stf-additional-blur.worker.ts", readFileSync(path, "utf8"),
  ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
function functionBody(name: string): string {
  const declaration = source.statements.find((n): n is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(n) && n.name?.text === name);
  if (!declaration) throw new Error(`Worker function is missing: ${name}`);
  return ts.transpileModule(declaration.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
}

test("weight-only Worker returns exactly the original RGB-first luminance for each stripe", async () => {
  const width = 13, imageCount = 3, height = 4, y = 7;
  const weights = Float32Array.of(0.157, 0.314, 0.529);
  const appliedLuts = [null, {}, {}];
  const read = (index: number, offsetY: number, rows: number): Float32Array =>
    Float32Array.from({ length: width * rows * 3 }, (_, i) =>
      Math.fround(0.02 + ((index * 29 + (i * 37) + offsetY * 17) % 103) / 103));
  const tone = (values: Float32Array, _gain: number, _scaledLog: number, lut: unknown) => {
    const factor = lut === appliedLuts[1] ? 0.9 : 1.1;
    for (let i = 0; i < values.length; i++) values[i] = Math.fround(values[i] * factor);
  };
  const reader = { width, height: 20, imageCount, readLinearRegion: async (
    index: number, _x: number, offsetY: number, _w: number, rows: number,
  ) => read(index, offsetY, rows) };
  const context = vm.createContext({
    reader, weights, gains: Float32Array.of(1, 1, 1), scaledLogs: Float32Array.of(0, 0, 0),
    toneMatchLuts: appliedLuts, applyStfToneMatchInPlace: tone,
    ensureInitialized: () => {}, Float32Array, Math,
  });
  vm.runInContext(functionBody("sampleWeightedLuminanceStripe"), context);
  const actual = await vm.runInContext(`sampleWeightedLuminanceStripe(${y}, ${height})`, context) as Float32Array;
  const rgbAccumulator = new Float32Array(width * height * 3);
  for (let image = 0; image < imageCount; image++) {
    const linear = read(image, y, height);
    if (appliedLuts[image]) tone(linear, 1, 0, appliedLuts[image]);
    for (let i = 0; i < linear.length; i++) {
      rgbAccumulator[i] += linear[i] * weights[image];
    }
  }
  const reference = new Float32Array(width * height);
  for (let i = 0; i < reference.length; i++) {
    const offset = i * 3;
    reference[i] = Math.fround(0.2126 * rgbAccumulator[offset] +
      0.7152 * rgbAccumulator[offset + 1] + 0.0722 * rgbAccumulator[offset + 2]);
  }
  expect(Array.from(actual)).toEqual(Array.from(reference));
});
