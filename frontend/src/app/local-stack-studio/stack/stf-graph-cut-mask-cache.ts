import type { StfGraphCutInfo } from "./stf-graph-cut";

/** Reuses small Graph Cut masks when a user returns to a previous Subject
 * area/weight or manual-gate state. The expensive max-flow result depends on
 * the closed gate and target area, not later Sigmoid/boost shaping.
 * The immutable masks are <=32K pixels; entries are session-only and bounded.
 */
export const STF_GRAPH_CUT_MASK_CACHE_MAX_BYTES = 512 * 1024;
export type StfGraphCutMaskEntry = { mask: Uint8Array; info: StfGraphCutInfo };
export class StfGraphCutMaskCache {
  private entries = new Map<string, StfGraphCutMaskEntry>();
  private bytes = 0;

  constructor(private readonly maxBytes = STF_GRAPH_CUT_MASK_CACHE_MAX_BYTES) {}

  get(key: string): StfGraphCutMaskEntry | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  retain(key: string, entry: StfGraphCutMaskEntry): boolean {
    if (!key || !(entry.mask instanceof Uint8Array) ||
        !Number.isSafeInteger(entry.info?.workingWidth) || entry.info.workingWidth <= 0 ||
        !Number.isSafeInteger(entry.info?.workingHeight) || entry.info.workingHeight <= 0 ||
        entry.mask.length !== entry.info.workingWidth * entry.info.workingHeight ||
        entry.mask.byteLength > this.maxBytes) return false;
    const previous = this.entries.get(key);
    if (previous) {
      this.bytes -= previous.mask.byteLength;
      this.entries.delete(key);
    }
    while (this.bytes + entry.mask.byteLength > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.bytes -= this.entries.get(oldest)!.mask.byteLength;
      this.entries.delete(oldest);
    }
    this.entries.set(key, entry);
    this.bytes += entry.mask.byteLength;
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }
}
