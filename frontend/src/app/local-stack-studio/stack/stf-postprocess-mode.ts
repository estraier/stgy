/** STF postprocess modes include blur, Restore, and protection-gate previews. */
export const STF_POSTPROCESS_MODE_VALUES = [
  "none", "blur-weak", "blur-medium", "blur-strong", "restore",
  "restore-blur-weak", "restore-blur-medium", "restore-blur-strong",
  "gate-blur", "gate-restore", "exp-raw-ratio", "exp-coherence", "exp-coc", "exp-coc2", "exp-raw-coc2", "exp-raw-coherence-coc2", "exp-raw-inverse-noise-c-coc2", "exp-noise-b", "exp-noise-c", "exp-inverse-noise-c", "exp-noise-d",
] as const;
export const STF_POSTPROCESS_AREA_GUARD_VALUES = ["none", "weak", "medium", "strong"] as const;
export const STF_SUBJECT_AREA_VALUES = Array.from({ length: 17 }, (_, index) => (10 + index * 5) / 100);
export const STF_POSTPROCESS_SIGMOID_VALUES = Array.from({ length: 21 }, (_, index) => index * 5);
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
};

export type StfPostprocessPlan = StfPostprocessOptions & {
  manualGate: StfManualGateMode;
  experimentMode: "raw-ratio" | "coherence" | "coc" | "coc2" | "raw-over-coc2" | "raw-sqrt-coherence-over-coc2" | "raw-inverse-noise-c-over-coc2" | "noise-b" | "noise-c" | "inverse-noise-c" | "noise-d" | null;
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
  mode: "none", subjectArea: 0.3, areaGuard: "medium", sigmoid: 75,
};



export function buildStfPostprocessPlan(options: StfPostprocessOptions): StfPostprocessPlan {
  if (!STF_POSTPROCESS_MODE_VALUES.includes(options.mode) ||
      !STF_POSTPROCESS_AREA_GUARD_VALUES.includes(options.areaGuard) ||
      (options.manualGate !== undefined && !STF_MANUAL_GATE_MODES.includes(options.manualGate)) ||
      !STF_SUBJECT_AREA_VALUES.some((value) => Math.abs(value - options.subjectArea) < 1e-9) ||
      !STF_POSTPROCESS_SIGMOID_VALUES.includes(options.sigmoid)) {
    throw new Error("STF Postprocess options are invalid.");
  }
  const experimentMode = options.mode === "exp-raw-ratio" ? "raw-ratio"
    : options.mode === "exp-coherence" ? "coherence"
    : options.mode === "exp-coc" ? "coc"
    : options.mode === "exp-coc2" ? "coc2"
    : options.mode === "exp-raw-coc2" ? "raw-over-coc2"
    : options.mode === "exp-raw-coherence-coc2" ? "raw-sqrt-coherence-over-coc2"
    : options.mode === "exp-raw-inverse-noise-c-coc2" ? "raw-inverse-noise-c-over-coc2"
    : options.mode === "exp-noise-b" ? "noise-b"
    : options.mode === "exp-noise-c" ? "noise-c"
    : options.mode === "exp-inverse-noise-c" ? "inverse-noise-c"
    : options.mode === "exp-noise-d" ? "noise-d" : null;
  const manualGate = experimentMode ? "off" : options.manualGate ?? "off";
  const manualGateProcessMode = manualGate === "edit" ? "gamma" : manualGate;
  const restoreGateOnly = options.mode === "gate-restore";
  const gateOnly = options.mode === "gate-blur" || restoreGateOnly || experimentMode !== null;
  const restoreEnabled = options.mode === "restore" || options.mode.startsWith("restore-blur-");
  // Restore without a suffix replaces the protected region but does not blur.
  // Gate (blur) previews the expanded mask, Gate (restore) the feathered alpha.
  const blurEnabled = options.mode.startsWith("blur-") || options.mode.startsWith("restore-blur-") ||
    options.mode === "gate-blur";
  const enabled = blurEnabled || restoreEnabled || gateOnly;
  const areaExponent = !enabled || experimentMode !== null || manualGateProcessMode === "dominant" || options.areaGuard === "none" ? null
    : options.areaGuard === "weak" ? 0.95 : options.areaGuard === "medium" ? 0.85 : 0.75;
  const blurStrengthMultiplier = !blurEnabled || gateOnly ? null
    : options.mode === "blur-weak" || options.mode === "restore-blur-weak" ? 1
    : options.mode === "blur-medium" || options.mode === "restore-blur-medium" ? 2 : 3;
  // Subject area only affects Graph Cut and sigmoid, not blur radius.
  const effectiveSubjectArea = enabled && experimentMode === null && (areaExponent !== null || options.sigmoid !== 0)
    ? options.subjectArea : null;
  return { ...options, experimentMode,
    manualGate, manualGateProcessMode, enabled, blurEnabled, gateOnly, restoreGateOnly, restoreEnabled,
    blurStrengthMultiplier, areaExponent, effectiveSubjectArea };
}

/** Gate (blur) uses medium-strength expansion without a Gaussian source blur. */
export function resolveStfGateExpansionMultiplier(plan: StfPostprocessPlan): 1 | 2 | 3 {
  if (!plan.enabled || plan.restoreGateOnly || plan.experimentMode !== null) {
    throw new Error("STF gate expansion is disabled.");
  }
  if (plan.gateOnly) return 2;
  if (plan.blurStrengthMultiplier === null) throw new Error("STF blur strength multiplier is missing.");
  return plan.blurStrengthMultiplier;
}
