/** Official STF additional-blur configuration (dilated 16MP^1.3 / 0.5MP). */
export const STF_BLUR_STRENGTH_VALUES = [
  "none", "weak", "medium", "strong", "restore", "restore-weak", "restore-medium", "restore-strong", "gate", "gate-restore",
  "naive-16mp", "naive-0.5mp", "naive-mixed", "enhanced-0.5mp", "enhanced-mixed",
] as const;
export const STF_BLUR_AREA_GUARD_VALUES = ["none", "weak", "medium", "strong"] as const;
export const STF_BLUR_RATIO_VALUES = Array.from({ length: 17 }, (_, i) => (10 + i * 5) / 100);
export const STF_BLUR_SIGMOID_VALUES = Array.from({ length: 21 }, (_, i) => i * 5);
export const STF_SHARPNESS_FLOOR_DIVISOR_VALUES = [8, 16, 32, 64, 128, 256, 512, 1024] as const;
export const DEFAULT_STF_FINE_FLOOR_DIVISOR = 32;
export const DEFAULT_STF_COARSE_FLOOR_DIVISOR = 128;
export const DEFAULT_STF_MIXED_FLOOR_DIVISOR = 64;
export type StfBlurStrength = (typeof STF_BLUR_STRENGTH_VALUES)[number];
export type StfBlurAreaGuard = (typeof STF_BLUR_AREA_GUARD_VALUES)[number];

export type StfAdditionalBlurOptions = {
  strength: StfBlurStrength;
  ratio: number;
  areaGuard: StfBlurAreaGuard;
  sigmoid: number;
  fineFloorDivisor?: number;
  coarseFloorDivisor?: number;
  mixedFloorDivisor?: number;
};

export type StfAdditionalBlurPlan = StfAdditionalBlurOptions & {
  fineFloorDivisor: number;
  coarseFloorDivisor: number;
  mixedFloorDivisor: number;
  enabled: boolean;
  blurEnabled: boolean;
  gateOnly: boolean;
  restoreGateOnly: boolean;
  naivePreview: "fine" | "coarse" | "mixed" | "enhanced-coarse" | "enhanced-mixed" | null;
  restoreEnabled: boolean;
  strengthMultiplier: 1 | 2 | 3 | null;
  areaExponent: number | null;
  effectiveRatio: number | null;
};

export const DEFAULT_STF_ADDITIONAL_BLUR_OPTIONS: StfAdditionalBlurOptions = {
  strength: "none", ratio: 0.7, areaGuard: "medium", sigmoid: 75,
};

export function buildStfAdditionalBlurPlan(options: StfAdditionalBlurOptions): StfAdditionalBlurPlan {
  if (!STF_BLUR_STRENGTH_VALUES.includes(options.strength) ||
      !STF_BLUR_AREA_GUARD_VALUES.includes(options.areaGuard) ||
      !STF_BLUR_RATIO_VALUES.some((v) => Math.abs(v - options.ratio) < 1e-9) ||
      !STF_BLUR_SIGMOID_VALUES.includes(options.sigmoid) ||
      !STF_SHARPNESS_FLOOR_DIVISOR_VALUES.some((v) => v === (options.fineFloorDivisor ?? DEFAULT_STF_FINE_FLOOR_DIVISOR)) ||
      !STF_SHARPNESS_FLOOR_DIVISOR_VALUES.some((v) => v === (options.coarseFloorDivisor ?? DEFAULT_STF_COARSE_FLOOR_DIVISOR)) ||
      !STF_SHARPNESS_FLOOR_DIVISOR_VALUES.some((v) => v === (options.mixedFloorDivisor ?? DEFAULT_STF_MIXED_FLOOR_DIVISOR))) {
    throw new Error("STF Additional blur options are invalid.");
  }
  const restoreGateOnly = options.strength === "gate-restore";
  const naivePreview = options.strength === "naive-16mp" ? "fine"
    : options.strength === "naive-0.5mp" ? "coarse"
    : options.strength === "naive-mixed" ? "mixed"
    : options.strength === "enhanced-0.5mp" ? "enhanced-coarse"
    : options.strength === "enhanced-mixed" ? "enhanced-mixed" : null;
  const gateOnly = options.strength === "gate" || restoreGateOnly || naivePreview !== null;
  const restoreEnabled = options.strength === "restore" || options.strength === "restore-weak" ||
    options.strength === "restore-medium" || options.strength === "restore-strong";
  // Restore without a suffix replaces the guarded region without Gaussian blur.
  // Gate (B) retains the expanded-blur-gate preview; Gate (R) needs only
  // the shaped and feathered base gate, not blur expansion or the STF source.
  const blurEnabled = options.strength !== "none" && options.strength !== "restore" && !restoreGateOnly && naivePreview === null;
  const enabled = blurEnabled || restoreEnabled || gateOnly;
  const areaExponent = !enabled || naivePreview !== null || options.areaGuard === "none" ? null
    : options.areaGuard === "weak" ? 0.95 : options.areaGuard === "medium" ? 0.85 : 0.75;
  const strengthMultiplier = !blurEnabled || gateOnly ? null
    : options.strength === "weak" || options.strength === "restore-weak" ? 1
    : options.strength === "medium" || options.strength === "restore-medium" ? 2 : 3;
  // Neither Graph Cut nor sigmoid reads Blur ratio when both are disabled.
  const effectiveRatio = enabled && naivePreview === null && (areaExponent !== null || options.sigmoid !== 0)
    ? options.ratio : null;
  return { ...options,
    fineFloorDivisor: options.fineFloorDivisor ?? DEFAULT_STF_FINE_FLOOR_DIVISOR,
    coarseFloorDivisor: options.coarseFloorDivisor ?? DEFAULT_STF_COARSE_FLOOR_DIVISOR,
    mixedFloorDivisor: options.mixedFloorDivisor ?? DEFAULT_STF_MIXED_FLOOR_DIVISOR,
    enabled, blurEnabled, gateOnly, restoreGateOnly, naivePreview, restoreEnabled, strengthMultiplier, areaExponent, effectiveRatio };
}

/** Gate-only preview uses medium-strength expansion without Gaussian blur. */
export function resolveStfGateExpansionMultiplier(plan: StfAdditionalBlurPlan): 1 | 2 | 3 {
  if (!plan.enabled || plan.restoreGateOnly || plan.naivePreview !== null) throw new Error("STF gate expansion is disabled.");
  if (plan.gateOnly) return 2;
  if (plan.strengthMultiplier === null) throw new Error("STF blur strength multiplier is missing.");
  return plan.strengthMultiplier;
}
