import {
  buildStfPostprocessPlan, resolveStfGateExpansionMultiplier, DEFAULT_STF_POSTPROCESS_OPTIONS,
  STF_POSTPROCESS_MODE_VALUES, STF_POSTPROCESS_AREA_GUARD_VALUES,
  STF_SUBJECT_AREA_VALUES, STF_POSTPROCESS_SIGMOID_VALUES, STF_MANUAL_GATE_MODES,
  STF_COHERENCE_WEIGHT_VALUES, resolveStfFineAnalysisProfile,
} from "./stf-postprocess-mode";

describe("STF Postprocess production option specification", () => {
  test("retains ten STF Postprocess modes with Coherence weight shared by all", () => {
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
      mode: "none", subjectArea: 0.3, areaGuard: "medium", sigmoid: 75, coherenceWeight: 0.7,
    });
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

describe("STF Manual gate selection", () => {
  test("selector order is Off, Edit, Gamma 1, Gamma 2, Gamma 3, Dominant", () => {
    expect([...STF_MANUAL_GATE_MODES]).toEqual(["off", "edit", "gamma", "gamma2", "gamma3", "dominant"]);
  });
  test("Off preserves legacy plan; Edit is computed as Gamma", () => {
    const legacy = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode: "blur-medium" });
    expect(legacy.manualGate).toBe("off");
    expect(legacy.manualGateProcessMode).toBe("off");
    expect(legacy.areaExponent).toBe(0.85);
    const edit = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode: "restore", manualGate: "edit" });
    expect(edit.manualGate).toBe("edit");
    expect(edit.manualGateProcessMode).toBe("gamma");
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
  test("Coherence defaults to 0.7 and is validated for every Postprocess mode", () => {
    expect(STF_COHERENCE_WEIGHT_VALUES).toEqual([0, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5]);
    for (const mode of STF_POSTPROCESS_MODE_VALUES) {
      const implicit = buildStfPostprocessPlan({
        mode, subjectArea: 0.3, areaGuard: "medium", sigmoid: 75,
      });
      expect(implicit.coherenceWeight).toBe(0.7);
      for (const value of STF_COHERENCE_WEIGHT_VALUES) {
        const plan = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS,
          mode, coherenceWeight: value });
        expect(plan.coherenceWeight).toBe(value);
      }
      for (const value of [-0.1, 0.1, 0.4, 1.6, Number.NaN, Number.POSITIVE_INFINITY, "gm:0.7", "0.7", "gm:1.4"]) {
        expect(() => buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS,
          mode, coherenceWeight: value as never })).toThrow();
      }
    }
  });

  test("zero weight selects the original Sobel path and cache for all enabled modes", () => {
    for (const mode of STF_POSTPROCESS_MODE_VALUES) {
      if (mode === "none") continue;
      const profile = resolveStfFineAnalysisProfile(buildStfPostprocessPlan({
        ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode, coherenceWeight: 0,
      }));
      expect(profile).toEqual({ coherenceWeight: 0, cacheSuffix: "" });
    }
  });

  test("positive weights select coherence analysis with mode-independent cache keys", () => {
    const keys: string[] = [];
    const modes = STF_POSTPROCESS_MODE_VALUES.filter((mode) => mode !== "none");
    for (const weight of STF_COHERENCE_WEIGHT_VALUES.filter((value) => value > 0)) {
      const profiles = modes.map((mode) => resolveStfFineAnalysisProfile(buildStfPostprocessPlan({
        ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode, coherenceWeight: weight,
      })));
      for (const profile of profiles) {
        expect(profile.coherenceWeight).toBe(weight);
        expect(profile.cacheSuffix.length).toBeGreaterThanOrEqual(1);
        expect(profile).toEqual(profiles[0]);
      }
      keys.push(profiles[0].cacheSuffix);
    }
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("all positive weight modes retain existing blur/Restore and Gate output semantics", () => {
    for (const mode of STF_POSTPROCESS_MODE_VALUES) {
      const baseline = buildStfPostprocessPlan({
        ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode, coherenceWeight: 0,
      });
      for (const weight of STF_COHERENCE_WEIGHT_VALUES.filter((value) => value > 0)) {
        const coherent = buildStfPostprocessPlan({
          ...DEFAULT_STF_POSTPROCESS_OPTIONS, mode, coherenceWeight: weight,
        });
        expect({ ...coherent, coherenceWeight: 0 }).toEqual(baseline);
      }
    }
  });

});


describe("STF Coherence cache version isolation", () => {
  test("geometric weights cannot reuse previous arithmetic or gm diagnostic caches", () => {
    for (const weight of STF_COHERENCE_WEIGHT_VALUES.filter((value) => value > 0)) {
      const plan = buildStfPostprocessPlan({ ...DEFAULT_STF_POSTPROCESS_OPTIONS,
        mode: "gate-blur", coherenceWeight: weight });
      const key = resolveStfFineAnalysisProfile(plan).cacheSuffix;
      expect(key).toContain(":fine-coherence-gm-wasm-v2:");
      expect(key).not.toBe(`:fine-coherence-wasm-v1:coherence-weight-${weight}`);
      expect(key).not.toBe(`:fine-coherence-wasm-v1:coherence-weight-gm-${weight.toFixed(1)}`);
    }
  });
});
