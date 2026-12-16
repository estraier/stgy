import {
  buildStfPostprocessPlan, resolveStfGateExpansionMultiplier, DEFAULT_STF_POSTPROCESS_OPTIONS,
  STF_POSTPROCESS_MODE_VALUES, STF_POSTPROCESS_AREA_GUARD_VALUES,
  STF_POSTPROCESS_GAP_GUARD_VALUES, STF_POSTPROCESS_GAUSSIAN_VALUES, stfGapGuardVolumePerMP,
  STF_SUBJECT_AREA_VALUES, STF_POSTPROCESS_SIGMOID_VALUES, STF_MANUAL_GATE_MODES,
} from "./stf-postprocess-mode";

describe("STF Postprocess production option specification", () => {
  test("retains production and independent EXP modes", () => {
    expect([...STF_POSTPROCESS_MODE_VALUES]).toEqual([
      "none", "blur-weak", "blur-medium", "blur-strong", "restore",
      "restore-blur-weak", "restore-blur-medium", "restore-blur-strong", "gate-blur", "gate-restore",
      "exp-naive-fine", "exp-adjusted-fine", "exp-naive-coarse", "exp-adjusted-coarse", "exp-raw-ratio", "exp-coc2", "exp-raw-noise", "exp-denoise", "exp-raw-coc2", "exp-raw-denoise", "exp-raw-inverse-noise-c-coc2",
    ]);
    expect([...STF_POSTPROCESS_AREA_GUARD_VALUES]).toEqual(["none", "weak", "medium", "strong"]);
    expect([...STF_POSTPROCESS_GAP_GUARD_VALUES]).toEqual(["off", "weak", "medium", "strong"]);
    expect([...STF_POSTPROCESS_GAUSSIAN_VALUES]).toEqual(["off", "weak", "medium", "strong"]);
    expect(STF_SUBJECT_AREA_VALUES).toHaveLength(17);
    expect(STF_SUBJECT_AREA_VALUES[0]).toBeCloseTo(0.1);
    expect(STF_SUBJECT_AREA_VALUES[16]).toBeCloseTo(0.9);
    expect(STF_POSTPROCESS_SIGMOID_VALUES).toEqual([0, 25, 50, 75, 100, 150, 200, 250, 300]);
    expect(DEFAULT_STF_POSTPROCESS_OPTIONS).toEqual({
      mode: "none", subjectArea: 0.3, areaGuard: "medium", gaussian: "medium", gapGuard: "medium", sigmoid: 75,
    });
  });

  test("Gaussian defaults to Medium and accepts only Off/Weak/Medium/Strong", () => {
    const baseline = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode: "gate-blur", gaussian: undefined });
    expect(baseline.gaussian).toBe("medium");
    for (const gaussian of STF_POSTPROCESS_GAUSSIAN_VALUES) {
      const plan = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode: "gate-blur", gaussian });
      expect(plan.gaussian).toBe(gaussian);
      expect(plan.gapGuard).toBe("medium");
      expect(plan.areaExponent).toBe(0.85);
    }
    expect(() => buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, gaussian: "21" as never })).toThrow();
    expect(() => buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, gaussian: "invalid" as never })).toThrow();
  });

  test("Gap guard changes only the Volume Closing threshold", () => {
    for (const [guard, cost] of [["off", 0], ["weak", 128], ["medium", 256], ["strong", 512]] as const) {
      const plan = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, gapGuard: guard, mode: "gate-blur" });
      expect(plan.gapGuard).toBe(guard);
      expect(stfGapGuardVolumePerMP(plan.gapGuard)).toBe(cost);
      expect(plan.areaExponent).toBe(0.85);
      expect(plan.effectiveSubjectArea).toBe(0.3);
    }
    expect(buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, gapGuard: undefined }).gapGuard).toBe("medium");
    expect(() => buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, gapGuard: "invalid" as never })).toThrow();
  });

  test("none disables processing; Gate (blur) previews the expanded medium gate", () => {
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

  test("Gate (restore) skips source and expansion while preserving the shaping gate", () => {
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

  test("obsolete Mixed gate values are rejected rather than silently aliased", () => {
    for (const mode of ["mixed-gate-blur", "mixed-gate-restore"]) {
      expect(() => buildStfPostprocessPlan({
        ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode: mode as never,
      })).toThrow();
    }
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
        for (const sigmoid of STF_POSTPROCESS_SIGMOID_VALUES) {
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
    expect(() => buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode: "exp-deleted" as never })).toThrow();
    expect(() => buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, subjectArea: 0.475 })).toThrow();
    for (const sigmoid of [-1, 5, 74, 110, 125, 301, NaN]) {
      expect(() => buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, sigmoid })).toThrow();
    }
  });
});

describe("STF Manual gate selection", () => {
  test("selector order is Off, Edit, Weak, Medium, Strong, Dominant", () => {
    expect([...STF_MANUAL_GATE_MODES]).toEqual(["off", "edit", "gamma", "gamma2", "gamma3", "dominant"]);
  });
  test("Off preserves legacy plan; Edit is computed as Medium", () => {
    const legacy = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode: "blur-medium" });
    expect(legacy.manualGate).toBe("off");
    expect(legacy.manualGateProcessMode).toBe("off");
    expect(legacy.areaExponent).toBe(0.85);
    const edit = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode: "restore", manualGate: "edit" });
    expect(edit.manualGate).toBe("edit");
    expect(edit.manualGateProcessMode).toBe("gamma2");
    expect(edit.areaExponent).toBe(0.85);
    expect(edit.effectiveSubjectArea).toBe(0.3);
    const dominantNoSigmoid = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS,
      mode: "blur-weak", manualGate: "dominant", sigmoid: 0 });
    expect(dominantNoSigmoid.areaExponent).toBeNull();
    expect(dominantNoSigmoid.effectiveSubjectArea).toBeNull();
  });
  test("Gamma retains Area guard; unsupported values fail validation", () => {
    const gamma = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS,
      mode: "gate-restore", manualGate: "gamma" });
    expect(gamma.areaExponent).toBe(0.85);
    expect(gamma.manualGateProcessMode).toBe("gamma");
    const gamma2 = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS,
      mode: "gate-restore", manualGate: "gamma2" });
    expect(gamma2.areaExponent).toBe(gamma.areaExponent);
    expect(gamma2.manualGateProcessMode).toBe("gamma2");
    const gamma3 = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS,
      mode: "gate-restore", manualGate: "gamma3" });
    expect(gamma3.areaExponent).toBe(gamma.areaExponent);
    expect(gamma3.manualGateProcessMode).toBe("gamma3");
    expect(gamma3.enabled).toBe(true);
    expect(() => buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS,
      manualGate: "unrecognized" as never })).toThrow();
  });
  test("independent diagnostics skip source merge, gate shaping, and manual controls", () => {
    for (const [mode, experimentMode] of [
      ["exp-naive-fine", "naive-fine"], ["exp-adjusted-fine", "adjusted-fine"],
      ["exp-naive-coarse", "naive-coarse"], ["exp-adjusted-coarse", "adjusted-coarse"],
      ["exp-raw-ratio", "raw-ratio"], ["exp-coc2", "coc2"], ["exp-raw-noise", "raw-noise"],
      ["exp-denoise", "denoise"], ["exp-raw-coc2", "raw-over-coc2"],
      ["exp-raw-denoise", "raw-denoise"],
      ["exp-raw-inverse-noise-c-coc2", "raw-inverse-noise-c-over-coc2"],
    ] as const) {
      const plan = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS,
        mode, manualGate: "edit" });
      expect(plan.experimentMode).toBe(experimentMode);
      expect(plan.enabled).toBe(true);
      expect(plan.gateOnly).toBe(true);
      expect(plan.blurEnabled).toBe(false);
      expect(plan.restoreEnabled).toBe(false);
      expect(plan.manualGate).toBe("off");
      expect(plan.manualGateProcessMode).toBe("off");
      expect(plan.areaExponent).toBeNull();
      expect(plan.effectiveSubjectArea).toBeNull();
      expect(() => resolveStfGateExpansionMultiplier(plan)).toThrow();
    }
    for (const mode of STF_POSTPROCESS_MODE_VALUES.filter((mode) => !mode.startsWith("exp-"))) {
      expect(buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode }).experimentMode).toBeNull();
    }
  });
});

test("EXP (CoC) retains the adopted squared-F RMS preview", () => {
  const coc2 = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS,
    mode: "exp-coc2", manualGate: "edit" });
  expect(coc2.experimentMode).toBe("coc2");
  expect(coc2.enabled).toBe(true);
  expect(coc2.gateOnly).toBe(true);
  expect(coc2.manualGate).toBe("off");
  expect(coc2.blurEnabled).toBe(false);
  expect(coc2.restoreEnabled).toBe(false);
  expect(coc2.areaExponent).toBeNull();
  expect(coc2.effectiveSubjectArea).toBeNull();
  expect(coc2.blurStrengthMultiplier).toBeNull();
  expect(() => resolveStfGateExpansionMultiplier(coc2)).toThrow();
});


test("EXP (raw / CoC) uses an independent ungated preview", () => {
  const plan = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode: "exp-raw-coc2", manualGate: "edit" });
  expect(plan.experimentMode).toBe("raw-over-coc2");
  expect(plan.enabled).toBe(true);
  expect(plan.gateOnly).toBe(true);
  expect(plan.manualGate).toBe("off");
  expect(plan.blurEnabled).toBe(false);
  expect(plan.restoreEnabled).toBe(false);
  expect(plan.areaExponent).toBeNull();
  expect(plan.effectiveSubjectArea).toBeNull();
  expect(plan.blurStrengthMultiplier).toBeNull();
  expect(() => resolveStfGateExpansionMultiplier(plan)).toThrow();
});


test("EXP (raw noise/denoise) use independent ungated previews", () => {
  for (const [mode, experimentMode] of [["exp-raw-noise", "raw-noise"], ["exp-denoise", "denoise"], ["exp-raw-denoise", "raw-denoise"]] as const) {
    const plan = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode, manualGate: "edit" });
    expect(plan.experimentMode).toBe(experimentMode);
    expect(plan.enabled).toBe(true);
    expect(plan.gateOnly).toBe(true);
    expect(plan.manualGate).toBe("off");
    expect(plan.blurEnabled).toBe(false);
    expect(plan.restoreEnabled).toBe(false);
    expect(plan.areaExponent).toBeNull();
    expect(plan.effectiveSubjectArea).toBeNull();
    expect(plan.blurStrengthMultiplier).toBeNull();
    expect(() => resolveStfGateExpansionMultiplier(plan)).toThrow();
  }
});


test("None disables every manual gate mode without changing the selected UI value", () => {
  for (const manualGate of STF_MANUAL_GATE_MODES) {
    const options = { ...DEFAULT_STF_POSTPROCESS_OPTIONS, manualGate };
    const plan = buildStfPostprocessPlan(options);
    expect(plan.enabled).toBe(false);
    expect(plan.manualGate).toBe("off");
    expect(plan.manualGateProcessMode).toBe("off");
    expect(options.manualGate).toBe(manualGate);
  }
});
