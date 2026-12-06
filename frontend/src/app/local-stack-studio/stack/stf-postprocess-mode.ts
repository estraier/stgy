/** STF postprocess modes include blur, Restore, and protection-gate previews. */
export const STF_POSTPROCESS_MODE_VALUES = [
  "none", "blur-weak", "blur-medium", "blur-strong", "restore",
  "restore-blur-weak", "restore-blur-medium", "restore-blur-strong",
  "gate-blur", "gate-restore",
] as const;
export const STF_POSTPROCESS_AREA_GUARD_VALUES = ["none", "weak", "medium", "strong"] as const;
export const STF_SUBJECT_AREA_VALUES = Array.from({ length: 17 }, (_, index) => (10 + index * 5) / 100);
export const STF_POSTPROCESS_SIGMOID_VALUES = Array.from({ length: 21 }, (_, index) => index * 5);
export const STF_COHERENCE_WEIGHT_VALUES = [0, 0.6, 0.8, 1, 1.2, 1.4] as const;
export type StfCoherenceWeight = (typeof STF_COHERENCE_WEIGHT_VALUES)[number];
export type StfPostprocessMode = (typeof STF_POSTPROCESS_MODE_VALUES)[number];
export type StfPostprocessAreaGuard = (typeof STF_POSTPROCESS_AREA_GUARD_VALUES)[number];
export const STF_MANUAL_GATE_MODES = ["off", "edit", "gamma", "gamma2", "gamma3", "dominant"] as const;
export type StfManualGateMode = (typeof STF_MANUAL_GATE_MODES)[number];

export type StfPostprocessOptions = {
  manualGate?: StfManualGateMode;
  mode: StfPostprocessMode;
  subjectArea: number;
  areaGuard: StfPostprocessAreaGuard;
  sigmoid: number;
  coherenceWeight?: number;
};

export type StfPostprocessPlan = StfPostprocessOptions & {
  manualGate: StfManualGateMode;
  coherenceWeight: StfCoherenceWeight;
  manualGateProcessMode: "off" | "dominant" | "gamma" | "gamma2" | "gamma3";
  enabled: boolean;
  blurEnabled: boolean;
  gateOnly: boolean;
  restoreGateOnly: boolean;
  restoreEnabled: boolean;
  blurStrengthMultiplier: 1 | 2 | 3 | null;
  areaExponent: number | null;
  effectiveSubjectArea: number | null;
};

export const DEFAULT_STF_POSTPROCESS_OPTIONS: StfPostprocessOptions = {
  mode: "none", subjectArea: 0.3, areaGuard: "medium", sigmoid: 75, coherenceWeight: 0.8,
};

export function buildStfPostprocessPlan(options: StfPostprocessOptions): StfPostprocessPlan {
  const coherenceWeight = options.coherenceWeight ?? DEFAULT_STF_POSTPROCESS_OPTIONS.coherenceWeight!;
  if (!STF_COHERENCE_WEIGHT_VALUES.some((value) => value === coherenceWeight) ||
      !STF_POSTPROCESS_MODE_VALUES.includes(options.mode) ||
      !STF_POSTPROCESS_AREA_GUARD_VALUES.includes(options.areaGuard) ||
      (options.manualGate !== undefined && !STF_MANUAL_GATE_MODES.includes(options.manualGate)) ||
      !STF_SUBJECT_AREA_VALUES.some((value) => Math.abs(value - options.subjectArea) < 1e-9) ||
      !STF_POSTPROCESS_SIGMOID_VALUES.includes(options.sigmoid)) {
    throw new Error("STF Postprocess options are invalid.");
  }
  const manualGate = options.manualGate ?? "off";
  const manualGateProcessMode = manualGate === "edit" ? "gamma" : manualGate;
  const restoreGateOnly = options.mode === "gate-restore";
  const gateOnly = options.mode === "gate-blur" || restoreGateOnly;
  const restoreEnabled = options.mode === "restore" || options.mode.startsWith("restore-blur-");
  // Restore without a suffix replaces the protected region but does not blur.
  // Gate (blur) previews the expanded mask, Gate (restore) the feathered alpha.
  const blurEnabled = options.mode.startsWith("blur-") || options.mode.startsWith("restore-blur-") ||
    options.mode === "gate-blur";
  const enabled = blurEnabled || restoreEnabled || gateOnly;
  const areaExponent = !enabled || manualGateProcessMode === "dominant" || options.areaGuard === "none" ? null
    : options.areaGuard === "weak" ? 0.95 : options.areaGuard === "medium" ? 0.85 : 0.75;
  const blurStrengthMultiplier = !blurEnabled || gateOnly ? null
    : options.mode === "blur-weak" || options.mode === "restore-blur-weak" ? 1
    : options.mode === "blur-medium" || options.mode === "restore-blur-medium" ? 2 : 3;
  // Subject area only affects Graph Cut and sigmoid, not blur radius.
  const effectiveSubjectArea = enabled && (areaExponent !== null || options.sigmoid !== 0)
    ? options.subjectArea : null;
  return { ...options, coherenceWeight: coherenceWeight as StfCoherenceWeight,
    manualGate, manualGateProcessMode, enabled, blurEnabled, gateOnly, restoreGateOnly, restoreEnabled,
    blurStrengthMultiplier, areaExponent, effectiveSubjectArea };
}

/** The 16MP analysis is shared by every enabled STF Postprocess mode.
 * Coherence weight 0 reuses the unmodified Sobel analysis and cache, without
 * signed-gradient allocations or coherence arithmetic. Positive weights use
 * the fused WASM kernel and cache separately by weight (independent of mode).
 */
export function resolveStfFineAnalysisProfile(plan: StfPostprocessPlan): {
  coherenceWeight: StfCoherenceWeight; cacheSuffix: string;
} {
  if (plan.coherenceWeight === 0) return { coherenceWeight: 0, cacheSuffix: "" };
  return { coherenceWeight: plan.coherenceWeight,
    cacheSuffix: `:fine-coherence-wasm-v1:coherence-weight-${plan.coherenceWeight}` };
}

/** Gate (blur) uses medium-strength expansion without a Gaussian source blur. */
export function resolveStfGateExpansionMultiplier(plan: StfPostprocessPlan): 1 | 2 | 3 {
  if (!plan.enabled || plan.restoreGateOnly) {
    throw new Error("STF gate expansion is disabled.");
  }
  if (plan.gateOnly) return 2;
  if (plan.blurStrengthMultiplier === null) throw new Error("STF blur strength multiplier is missing.");
  return plan.blurStrengthMultiplier;
}
