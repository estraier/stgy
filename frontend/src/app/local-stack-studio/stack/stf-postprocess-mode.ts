/** STF postprocess modes include blur, Restore, and protection-gate previews. */
export const STF_POSTPROCESS_MODE_VALUES = [
  "none", "blur-weak", "blur-medium", "blur-strong", "restore",
  "restore-blur-weak", "restore-blur-medium", "restore-blur-strong",
  "gate-blur", "gate-restore", "exp-naive-fine", "exp-adjusted-fine", "exp-naive-coarse", "exp-adjusted-coarse", "exp-raw-ratio", "exp-coc2", "exp-raw-noise", "exp-denoise", "exp-raw-coc2", "exp-raw-denoise", "exp-raw-inverse-noise-c-coc2",
] as const;
export const STF_POSTPROCESS_AREA_GUARD_VALUES = ["none", "weak", "medium", "strong"] as const;
export const STF_POSTPROCESS_GAP_GUARD_VALUES = ["off", "weak", "medium", "strong"] as const;
export type StfPostprocessGapGuard = (typeof STF_POSTPROCESS_GAP_GUARD_VALUES)[number];
/** Fixed, accurate Auto ×1.5 Gaussian + 75% Unsharp runs before Closing. */
export const STF_POSTPROCESS_GAUSSIAN_VALUES = ["off", "weak", "medium", "strong"] as const;
export type StfPostprocessGaussian = (typeof STF_POSTPROCESS_GAUSSIAN_VALUES)[number];
/** The existing Volume Closing threshold is Medium (256 per MP). */
export function stfGapGuardVolumePerMP(gapGuard: StfPostprocessGapGuard): number {
  if (!STF_POSTPROCESS_GAP_GUARD_VALUES.includes(gapGuard)) {
    throw new Error("Invalid STF Gap guard.");
  }
  return gapGuard === "off" ? 0 : gapGuard === "weak" ? 128 : gapGuard === "medium" ? 256 : 512;
}
export const STF_SUBJECT_AREA_VALUES = Array.from({ length: 17 }, (_, index) => (10 + index * 5) / 100);
export const STF_POSTPROCESS_SIGMOID_VALUES = Array.from({ length: 21 }, (_, index) => index * 5);
export type StfPostprocessMode = (typeof STF_POSTPROCESS_MODE_VALUES)[number];
export type StfPostprocessAreaGuard = (typeof STF_POSTPROCESS_AREA_GUARD_VALUES)[number];
export const STF_MANUAL_GATE_MODES = ["off", "edit", "gamma", "gamma2", "gamma3", "dominant"] as const;
export type StfManualGateMode = (typeof STF_MANUAL_GATE_MODES)[number];
/** Process from Edit uses Medium, both in the selector and the resolved plan. */
export const STF_MANUAL_GATE_EDIT_PROCESS_MODE = "gamma2" as const;

export type StfPostprocessOptions = {
  manualGate?: StfManualGateMode;
  mode: StfPostprocessMode;
  subjectArea: number;
  areaGuard: StfPostprocessAreaGuard;
  /** Optional for old callers; the resolved plan always supplies Medium. */
  gapGuard?: StfPostprocessGapGuard;
  /** Optional for old callers; production defaults to Medium. */
  gaussian?: StfPostprocessGaussian;
  sigmoid: number;
};

export type StfPostprocessPlan = StfPostprocessOptions & {
  gapGuard: StfPostprocessGapGuard;
  gaussian: StfPostprocessGaussian;
  manualGate: StfManualGateMode;
  experimentMode: "naive-fine" | "adjusted-fine" | "naive-coarse" | "adjusted-coarse" | "raw-ratio" | "coc2" | "raw-noise" | "denoise" | "raw-over-coc2" | "raw-denoise" | "raw-inverse-noise-c-over-coc2" | null;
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
  mode: "none", subjectArea: 0.3, areaGuard: "medium", gaussian: "medium", gapGuard: "medium", sigmoid: 75,
};



export function buildStfPostprocessPlan(options: StfPostprocessOptions): StfPostprocessPlan {
  if (!STF_POSTPROCESS_MODE_VALUES.includes(options.mode) ||
      !STF_POSTPROCESS_AREA_GUARD_VALUES.includes(options.areaGuard) ||
      (options.gapGuard !== undefined && !STF_POSTPROCESS_GAP_GUARD_VALUES.includes(options.gapGuard)) ||
      (options.gaussian !== undefined && !STF_POSTPROCESS_GAUSSIAN_VALUES.includes(options.gaussian)) ||
      (options.manualGate !== undefined && !STF_MANUAL_GATE_MODES.includes(options.manualGate)) ||
      !STF_SUBJECT_AREA_VALUES.some((value) => Math.abs(value - options.subjectArea) < 1e-9) ||
      !STF_POSTPROCESS_SIGMOID_VALUES.includes(options.sigmoid)) {
    throw new Error("STF Postprocess options are invalid.");
  }
  const experimentMode = options.mode === "exp-naive-fine" ? "naive-fine"
    : options.mode === "exp-adjusted-fine" ? "adjusted-fine"
    : options.mode === "exp-naive-coarse" ? "naive-coarse"
    : options.mode === "exp-adjusted-coarse" ? "adjusted-coarse"
    : options.mode === "exp-raw-ratio" ? "raw-ratio"
    : options.mode === "exp-coc2" ? "coc2"
    : options.mode === "exp-raw-noise" ? "raw-noise"
    : options.mode === "exp-denoise" ? "denoise"
    : options.mode === "exp-raw-coc2" ? "raw-over-coc2"
    : options.mode === "exp-raw-denoise" ? "raw-denoise"
    : options.mode === "exp-raw-inverse-noise-c-coc2" ? "raw-inverse-noise-c-over-coc2"
    : null;
  const manualGate = options.mode === "none" || experimentMode ? "off" : options.manualGate ?? "off";
  const manualGateProcessMode = manualGate === "edit" ? STF_MANUAL_GATE_EDIT_PROCESS_MODE : manualGate;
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
  return { ...options, experimentMode, gapGuard: options.gapGuard ?? "medium", gaussian: options.gaussian ?? "medium",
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
