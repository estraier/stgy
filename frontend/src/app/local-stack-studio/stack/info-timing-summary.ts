import type { StackInfoTiming } from "./info-report";

/**
 * Keep Info at the same, user-oriented level across merge modes. The processing
 * pipeline still collects fine-grained timings; only the completed Info report
 * is compacted. Child steps are included in the displayed Merge wall time.
 * Never sum overlapping Worker/stripe times or time intervals from independent
 * source/virtual-frame branches.
 */
export function summarizeStackInfoTimings(
  timings: readonly StackInfoTiming[],
  mode: string,
): StackInfoTiming[] {
  const summary: StackInfoTiming[] = [];
  const latest = (predicate: (label: string) => boolean): StackInfoTiming | undefined => {
    for (let i = timings.length - 1; i >= 0; i--) {
      if (predicate(timings[i].label)) return timings[i];
    }
    return undefined;
  };
  const exact = (label: string) => latest((value) => value === label);
  const append = (label: string, source: StackInfoTiming | undefined, includedIn?: string) => {
    if (source) summary.push({ label, durationMs: source.durationMs,
      ...(includedIn ? { includedIn } : {}) });
  };
  // Skip sub-10 ms housekeeping but retain material metadata and RAW reads.
  const metadata = exact("Input metadata");
  if (metadata && metadata.durationMs >= 10) append("Input metadata", metadata);
  const input = exact("Input preparation and canonical cache");
  if (input && input.durationMs >= 10) append("Input preparation", input);
  append("Alignment", exact("Alignment frames and transforms"));

  if (mode === "stf") {
    const confidence = latest((label) => /^STF P5 base confidence (?:total \[|\[RAM hit\])/.test(label));
    if (confidence) {
      const reused = /\[(?:RAM hit|IDB hit|evidence hit)\]/.test(confidence.label);
      append(reused ? "STF subject analysis (cached)" : "STF subject analysis", confidence, "Merge");
    }
    // These two sequential intervals cover smoothing/Closing, then Graph Cut,
    // Sigmoid and protection expansion. They are not overlapping Worker sums.
    const preparation = exact("STF Gate preparation");
    const shaping = exact("STF protection gate");
    if (preparation || shaping) {
      summary.push({ label: "STF protection mask", durationMs:
        (preparation?.durationMs ?? 0) + (shaping?.durationMs ?? 0), includedIn: "Merge" });
    }
    const rendering = exact("STF source merge and blur") ?? exact("STF Restore");
    if (rendering) {
      // Plain Restore has a separate preceding Source merge; its time is not
      // part of the Restore timer and must be included when displaying both.
      const separateSource = rendering.label === "STF Restore"
        ? exact("STF P5 real Source merge [fresh]") : undefined;
      summary.push({ label: "STF image rendering", durationMs:
        rendering.durationMs + (separateSource?.durationMs ?? 0), includedIn: "Merge" });
    } else {
      append("STF gate preview", exact("STF P5 Gate preview encoding"), "Merge");
      const diagnostic = latest((label) => label.startsWith("STF EXP "));
      if (diagnostic) append("STF diagnostic output", diagnostic, "Merge");
    }
  } else if (mode === "focus") {
    append("Focus analysis", exact("Focus sharpness analysis"), "Merge");
    append("Focus blending", exact("Focus weighted merge"), "Merge");
  } else if (mode === "hdr1") {
    append("HDR response analysis", exact("HDR response analysis"), "Merge");
    append("HDR radiance calculation", exact("HDR radiance pass"), "Merge");
  } else if (mode === "hdr2") {
    append("HDR exposure analysis", exact("HDR exposure weights"), "Merge");
    append("HDR image blending", exact("HDR pyramid composition"), "Merge");
  }

  // Panorama and synthetic one-shot HDR use their own outer wall-time timer.
  // All other modes use Merge and result generation (which includes the
  // selected mode-specific steps above).
  const overallMerge = exact("Merge and result generation") ??
    exact("Panorama stitching") ?? exact("HDR merge");
  append(overallMerge?.label === "Panorama stitching" ? "Panorama stitching" :
    overallMerge?.label === "HDR merge" ? "HDR merging" : "Merge and result generation", overallMerge);
  append("Preview", exact("Preview preparation and display"));
  return summary;
}
