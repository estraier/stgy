import { buildStfPostprocessPlan, DEFAULT_STF_POSTPROCESS_OPTIONS } from "./stf-postprocess-mode";

test("retired Gaussian comparison BENCH cannot be selected", () => {
  expect(() => buildStfPostprocessPlan({
    ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode: "bench-gaussian" as never,
  })).toThrow();
});
