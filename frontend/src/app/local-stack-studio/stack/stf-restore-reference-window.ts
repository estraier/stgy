/**
 * Bounded, per-merge reuse of tone-matched Restore reference stripes.
 *
 * Gaussian blur jobs overlap their neighbours by a halo. Reading and tone/
 * color-correcting the same halo once per blur job repeats expensive aligned
 * canonical reads and per-pixel Restore calculations. Instead, read each
 * non-overlapping core stripe exactly once, and assemble the same halo-inclusive
 * region as before. Release a core as soon as its last consumer has assembled
 * its region. No full-size reference image is retained or persisted.
 */
export type StfRestoreCoreStripe = { y: number; height: number };

export type StfRestoreReferenceWindowStats = {
  coreReads: number;
  peakCachedCoreBytes: number;
  requestedRegionBytes: number;
  uniqueCoreBytes: number;
};

export class StfRestoreReferenceWindow {
  private readonly pending = new Map<number, Promise<Float32Array>>();
  private readonly usesRemaining: number[];
  private readonly requests: number[][];
  private cachedCoreBytes = 0;
  private readonly used = new Set<number>();
  readonly stats: StfRestoreReferenceWindowStats = {
    coreReads: 0, peakCachedCoreBytes: 0, requestedRegionBytes: 0, uniqueCoreBytes: 0,
  };

  constructor(
    private readonly jobs: readonly StfRestoreCoreStripe[],
    private readonly width: number,
    private readonly fullHeight: number,
    private readonly halo: number,
    private readonly readAndCorrectCore: (y: number, height: number) => Promise<Float32Array>,
  ) {
    if (!Number.isInteger(width) || width < 1 || !Number.isInteger(fullHeight) || fullHeight < 1 ||
        !Number.isInteger(halo) || halo < 0 || jobs.length === 0) {
      throw new Error("STF Restore reference window geometry is invalid.");
    }
    let nextY = 0;
    for (const job of jobs) {
      if (!Number.isInteger(job.y) || !Number.isInteger(job.height) || job.y !== nextY || job.height < 1) {
        throw new Error("STF Restore reference core stripes must cover the image in order.");
      }
      nextY += job.height;
    }
    if (nextY !== fullHeight) throw new Error("STF Restore reference core stripes do not cover the image.");
    this.usesRemaining = jobs.map(() => 0);
    this.requests = jobs.map((job) => {
      const first = Math.max(0, job.y - halo);
      const end = Math.min(fullHeight, job.y + job.height + halo);
      const indices: number[] = [];
      for (let k = 0; k < jobs.length; k++) {
        if (jobs[k].y < end && jobs[k].y + jobs[k].height > first) {
          indices.push(k);
          this.usesRemaining[k]++;
        }
      }
      return indices;
    });
    this.stats.uniqueCoreBytes = width * fullHeight * 3 * Float32Array.BYTES_PER_ELEMENT;
    this.stats.requestedRegionBytes = jobs.reduce((sum, job) => sum +
      (Math.min(fullHeight, job.y + job.height + halo) - Math.max(0, job.y - halo)) * width * 3 * 4, 0);
  }

  /**
   * Visits already-corrected reference segments covering a blur region. The
   * caller can blend directly into its source stripe without allocating a
   * second, halo-inclusive reference buffer. Each segment uses the original
   * absolute Y coordinate, preserving gate indexing and per-pixel math.
   */
  async visitRegion(jobIndex: number,
    visit: (reference: Float32Array, startY: number) => void): Promise<void> {
    if (!Number.isInteger(jobIndex) || jobIndex < 0 || jobIndex >= this.jobs.length || this.used.has(jobIndex)) {
      throw new Error("STF Restore reference window job index is invalid or duplicated.");
    }
    this.used.add(jobIndex);
    const job = this.jobs[jobIndex];
    const start = Math.max(0, job.y - this.halo);
    const end = Math.min(this.fullHeight, job.y + job.height + this.halo);
    const indices = this.requests[jobIndex];
    const cores = await Promise.all(indices.map((index) => this.obtainCore(index)));
    try {
      for (let i = 0; i < indices.length; i++) {
        const coreIndex = indices[i];
        const core = this.jobs[coreIndex];
        const overlapStart = Math.max(start, core.y);
        const overlapEnd = Math.min(end, core.y + core.height);
        const rowValues = this.width * 3;
        visit(cores[i].subarray((overlapStart - core.y) * rowValues,
          (overlapEnd - core.y) * rowValues), overlapStart);
      }
    } finally {
      for (let i = 0; i < indices.length; i++) {
        const index = indices[i];
        if (--this.usesRemaining[index] === 0) {
          this.pending.delete(index);
          this.cachedCoreBytes -= cores[i].byteLength;
        }
      }
    }
  }

  /** Test/reference adapter: materialize the legacy contiguous window. */
  async readRegion(jobIndex: number): Promise<Float32Array> {
    const job = this.jobs[jobIndex];
    if (!job) throw new Error("STF Restore reference window job index is invalid.");
    const start = Math.max(0, job.y - this.halo);
    const end = Math.min(this.fullHeight, job.y + job.height + this.halo);
    const output = new Float32Array((end - start) * this.width * 3);
    await this.visitRegion(jobIndex, (reference, firstY) => {
      output.set(reference, (firstY - start) * this.width * 3);
    });
    return output;
  }

  private obtainCore(index: number): Promise<Float32Array> {
    const existing = this.pending.get(index);
    if (existing) return existing;
    const job = this.jobs[index];
    // Install the promise synchronously, before any asynchronous read begins.
    const promise = Promise.resolve().then(() => this.readAndCorrectCore(job.y, job.height)).then((values) => {
      if (values.length !== this.width * job.height * 3) {
        throw new Error("STF Restore reference core stripe size is invalid.");
      }
      this.stats.coreReads++;
      this.cachedCoreBytes += values.byteLength;
      this.stats.peakCachedCoreBytes = Math.max(this.stats.peakCachedCoreBytes, this.cachedCoreBytes);
      return values;
    });
    this.pending.set(index, promise);
    return promise;
  }
}
