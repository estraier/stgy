import {
  buildStfPostprocessPlan, resolveStfGateExpansionMultiplier, DEFAULT_STF_POSTPROCESS_OPTIONS,
  STF_POSTPROCESS_MODE_VALUES, STF_POSTPROCESS_AREA_GUARD_VALUES,
  STF_SUBJECT_AREA_VALUES, STF_POSTPROCESS_SIGMOID_VALUES,
} from "./stf-postprocess-mode";

describe("STF Postprocess production option specification", () => {
  test("exposes exactly ten modes and a 30% default subject area", () => {
    expect([...STF_POSTPROCESS_MODE_VALUES]).toEqual([
      "none", "blur-weak", "blur-medium", "blur-strong", "restore",
      "restore-blur-weak", "restore-blur-medium", "restore-blur-strong", "gate-blur", "gate-restore",
    ]);
    expect([...STF_POSTPROCESS_AREA_GUARD_VALUES]).toEqual(["none", "weak", "medium", "strong"]);
    expect(STF_SUBJECT_AREA_VALUES).toHaveLength(17);
    expect(STF_SUBJECT_AREA_VALUES[0]).toBeCloseTo(0.1);
    expect(STF_SUBJECT_AREA_VALUES[16]).toBeCloseTo(0.9);
    expect(STF_POSTPROCESS_SIGMOID_VALUES).toHaveLength(21);
    expect(STF_POSTPROCESS_SIGMOID_VALUES[0]).toBe(0);
    expect(STF_POSTPROCESS_SIGMOID_VALUES[20]).toBe(100);
    expect(DEFAULT_STF_POSTPROCESS_OPTIONS).toEqual({
      mode: "none", subjectArea: 0.3, areaGuard: "medium", sigmoid: 75,
    });
  });

  test("obsolete experimental controls and modes remain unavailable", () => {
    for (const mode of ["restore", "blur-medium", "gate-blur"] as const) {
      const plan = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode });
      expect("mixedFloorDivisor" in plan).toBe(false);
      expect("ratio" in plan).toBe(false);
      expect("strength" in plan).toBe(false);
    }
    expect(() => buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS,
      mode: "naive-16mp" as never })).toThrow();
    expect(() => buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS,
      mode: "weak" as never })).toThrow();
  });

  test("none disables processing; Gate (Blur) previews the expanded medium gate", () => {
    const disabled = buildStfPostprocessPlan(DEFAULT_STF_POSTPROCESS_OPTIONS);
    expect(disabled.enabled).toBe(false);
    expect(disabled.blurStrengthMultiplier).toBeNull();
    expect(disabled.areaExponent).toBeNull();
    expect(disabled.effectiveSubjectArea).toBeNull();
    const gate = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode: "gate-blur" });
    expect(gate.enabled).toBe(true);
    expect(gate.gateOnly).toBe(true);
    expect(gate.blurEnabled).toBe(true);
    expect(gate.blurStrengthMultiplier).toBeNull();
    expect(gate.areaExponent).toBe(0.85);
    expect(gate.effectiveSubjectArea).toBe(0.3);
    expect(resolveStfGateExpansionMultiplier(gate)).toBe(2);
    expect(() => resolveStfGateExpansionMultiplier(disabled)).toThrow();
  });

  test("Gate (Restore) skips source and expansion while preserving the shaping gate", () => {
    const gate = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode: "gate-restore" });
    expect(gate.enabled).toBe(true);
    expect(gate.gateOnly).toBe(true);
    expect(gate.restoreGateOnly).toBe(true);
    expect(gate.restoreEnabled).toBe(false);
    expect(gate.blurEnabled).toBe(false);
    expect(gate.blurStrengthMultiplier).toBeNull();
    expect(gate.areaExponent).toBe(0.85);
    expect(gate.effectiveSubjectArea).toBe(0.3);
    expect(() => resolveStfGateExpansionMultiplier(gate)).toThrow();
  });

  test("blur strength and area-guard exponent are unchanged", () => {
    for (const [mode, multiplier] of [
      ["blur-weak", 1], ["blur-medium", 2], ["blur-strong", 3],
    ] as const) {
      for (const [areaGuard, exponent] of [
        ["none", null], ["weak", 0.95], ["medium", 0.85], ["strong", 0.75],
      ] as const) {
        const plan = buildStfPostprocessPlan({ mode, subjectArea: 0.3, areaGuard, sigmoid: 75 });
        expect(plan.enabled).toBe(true);
        expect(plan.gateOnly).toBe(false);
        expect(plan.blurStrengthMultiplier).toBe(multiplier);
        expect(resolveStfGateExpansionMultiplier(plan)).toBe(multiplier);
        expect(plan.areaExponent).toBe(exponent);
        expect(plan.effectiveSubjectArea).toBe(0.3);
      }
    }
  });

  test("subject area is inert if Graph Cut and sigmoid are both disabled", () => {
    const a = buildStfPostprocessPlan({ mode: "blur-medium", subjectArea: 0.1, areaGuard: "none", sigmoid: 0 });
    const b = buildStfPostprocessPlan({ mode: "blur-medium", subjectArea: 0.9, areaGuard: "none", sigmoid: 0 });
    expect(a.effectiveSubjectArea).toBeNull();
    expect(b.effectiveSubjectArea).toBeNull();
    expect(a.areaExponent).toBeNull();
    expect(a.blurStrengthMultiplier).toBe(2);
  });

  test("Restore skips Gaussian blur and expansion but still shapes its gate", () => {
    const restore = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode: "restore" });
    expect(restore.enabled).toBe(true);
    expect(restore.blurEnabled).toBe(false);
    expect(restore.gateOnly).toBe(false);
    expect(restore.restoreEnabled).toBe(true);
    expect(restore.blurStrengthMultiplier).toBeNull();
    expect(restore.areaExponent).toBe(0.85);
    expect(restore.effectiveSubjectArea).toBe(0.3);
    expect(() => resolveStfGateExpansionMultiplier(restore)).toThrow();
  });

  test("Restore+B(w/m/s) retain the corresponding blur radius and Restore gate", () => {
    for (const [restoreMode, blurMode, multiplier] of [
      ["restore-blur-weak", "blur-weak", 1],
      ["restore-blur-medium", "blur-medium", 2],
      ["restore-blur-strong", "blur-strong", 3],
    ] as const) {
      for (const areaGuard of STF_POSTPROCESS_AREA_GUARD_VALUES) {
        for (const sigmoid of [0, 75, 100]) {
          const settings = { ...DEFAULT_STF_POSTPROCESS_OPTIONS, areaGuard, sigmoid };
          const regular = buildStfPostprocessPlan({ ...settings, mode: blurMode });
          const restore = buildStfPostprocessPlan({ ...settings, mode: restoreMode });
          expect(restore.enabled).toBe(true);
          expect(restore.blurEnabled).toBe(true);
          expect(restore.gateOnly).toBe(false);
          expect(restore.restoreEnabled).toBe(true);
          expect(regular.restoreEnabled).toBe(false);
          expect(restore.blurStrengthMultiplier).toBe(multiplier);
          expect(restore.blurStrengthMultiplier).toBe(regular.blurStrengthMultiplier);
          expect(restore.areaExponent).toBe(regular.areaExponent);
          expect(restore.effectiveSubjectArea).toBe(regular.effectiveSubjectArea);
          expect(resolveStfGateExpansionMultiplier(restore)).toBe(multiplier);
        }
      }
    }
  });

  test("Restore with no guard and no sigmoid does not use subject area", () => {
    const a = buildStfPostprocessPlan({ mode: "restore", subjectArea: 0.1, areaGuard: "none", sigmoid: 0 });
    const b = buildStfPostprocessPlan({ mode: "restore", subjectArea: 0.9, areaGuard: "none", sigmoid: 0 });
    expect(a.enabled).toBe(true);
    expect(b.enabled).toBe(true);
    expect(a.restoreEnabled).toBe(true);
    expect(a.blurEnabled).toBe(false);
    expect(a.areaExponent).toBeNull();
    expect(a.effectiveSubjectArea).toBeNull();
    expect(b.effectiveSubjectArea).toBeNull();
  });

  test("unsupported settings are rejected", () => {
    expect(() => buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode: "invalid" as never })).toThrow();
    expect(() => buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, subjectArea: 0.475 })).toThrow();
    expect(() => buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, sigmoid: 74 })).toThrow();
  });
});
