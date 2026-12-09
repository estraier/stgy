import { StfRestoreReferenceWindow } from "./stf-restore-reference-window";
import { blendStfRestoreStripe } from "./stf-restore-blend";
import type { StfRestoreCoreStripe } from "./stf-restore-reference-window";

function stripes(height: number, rows: number): StfRestoreCoreStripe[] {
  const jobs: StfRestoreCoreStripe[] = [];
  for (let y = 0; y < height; y += rows) jobs.push({ y, height: Math.min(rows, height - y) });
  return jobs;
}

describe("STF Restore reference window", () => {
  it.each([[2, 11, 3, 2], [5, 19, 5, 3], [3, 23, 2, 8], [4, 7, 7, 0]])(
    "preserves corrected reference pixels including all halo boundaries (%i x %i)",
    async (width, height, rows, radius) => {
      const jobs = stripes(height, rows);
      const corrected = new Float32Array(width * height * 3);
      for (let i = 0; i < corrected.length; i++) corrected[i] = Math.fround(Math.sin(i * 0.177) * 0.4 + 0.5);
      const reads: number[] = [];
      const window = new StfRestoreReferenceWindow(jobs, width, height, radius, async (y, h) => {
        reads.push(y);
        // Stress in-flight promise sharing with out-of-order completions.
        await Promise.resolve();
        return corrected.slice(y * width * 3, (y + h) * width * 3);
      });
      const order = jobs.map((_, i) => i).reverse();
      const results = await Promise.all(order.map((index) => window.readRegion(index)));
      for (let i = 0; i < order.length; i++) {
        const job = jobs[order[i]];
        const y = Math.max(0, job.y - radius);
        const end = Math.min(height, job.y + job.height + radius);
        expect(results[i]).toEqual(corrected.slice(y * width * 3, end * width * 3));
      }
      expect(reads.sort((a,b) => a-b)).toEqual(jobs.map(j => j.y));
      expect(window.stats.coreReads).toBe(jobs.length);
      expect(window.stats.uniqueCoreBytes).toBe(corrected.byteLength);
      expect(window.stats.requestedRegionBytes).toBeGreaterThanOrEqual(corrected.byteLength);
      await expect(window.readRegion(0)).rejects.toThrow(/duplicated/);
    },
  );

  it("produces bit-identical Restore + Blur inputs without materializing reference windows", async () => {
    const width = 13, height = 27, radius = 4;
    const jobs = stripes(height, 5);
    const reference = new Float32Array(width * height * 3);
    const source = new Float32Array(reference.length);
    const gate = new Float32Array(width * height);
    for (let i = 0; i < reference.length; i++) {
      reference[i] = Math.fround(0.2 + (i % 29) * 0.019);
      source[i] = Math.fround(0.1 + (i % 17) * 0.029);
    }
    for (let i = 0; i < gate.length; i++) gate[i] = Math.fround((i % 101) / 100);
    // Tone/Restore correction is intentionally nontrivial and pixel-local;
    // both paths use the same Float32 rounding and original blending routine.
    const match = (values: Float32Array) => {
      for (let i = 0; i < values.length; i++) values[i] = Math.fround(Math.sqrt(values[i]) * 0.79 + 0.03);
    };
    const cached = new StfRestoreReferenceWindow(jobs, width, height, radius, async (y, h) => {
      const core = reference.slice(y * width * 3, (y + h) * width * 3);
      match(core);
      return core;
    });
    for (let index = 0; index < jobs.length; index++) {
      const job = jobs[index];
      const y = Math.max(0, job.y - radius);
      const end = Math.min(height, job.y + job.height + radius);
      const originalSource = source.slice(y * width * 3, end * width * 3);
      const legacyRef = reference.slice(y * width * 3, end * width * 3);
      match(legacyRef);
      blendStfRestoreStripe(originalSource, legacyRef, gate, width, y);

      const optimizedSource = source.slice(y * width * 3, end * width * 3);
      await cached.visitRegion(index, (refPart, firstY) => {
        const first = (firstY - y) * width * 3;
        blendStfRestoreStripe(optimizedSource.subarray(first, first + refPart.length), refPart, gate, width, firstY);
      });
      expect(new Uint32Array(optimizedSource.buffer)).toEqual(new Uint32Array(originalSource.buffer));
    }
    expect(cached.stats.coreReads).toBe(jobs.length);
  });

  it("shares overlapping in-flight core reads and releases cores after last consumer", async () => {
    const jobs = stripes(18, 3);
    const reads = new Map<number, number>();
    const window = new StfRestoreReferenceWindow(jobs, 4, 18, 2, async (y, h) => {
      reads.set(y, (reads.get(y) ?? 0) + 1);
      await Promise.resolve();
      return new Float32Array(4 * h * 3).fill(y + 1);
    });
    for (let i = 0; i < jobs.length; i++) await window.readRegion(i);
    expect([...reads.values()]).toEqual(jobs.map(() => 1));
    expect(window.stats.peakCachedCoreBytes).toBeLessThan(4 * 18 * 3 * 4);
  });

  it("rejects non-contiguous input and malformed core reads", async () => {
    expect(() => new StfRestoreReferenceWindow([{ y: 1, height: 3 }], 4, 3, 1,
      async () => new Float32Array(36))).toThrow(/cover/);
    const window = new StfRestoreReferenceWindow([{ y: 0, height: 3 }], 4, 3, 1,
      async () => new Float32Array(1));
    await expect(window.readRegion(0)).rejects.toThrow(/size/);
  });
});
