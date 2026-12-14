/** Bounded real-frame RGB read-ahead for the production STF Sobel path.
 *
 * Reads begin in source-frame order. Results are consumed in that same order,
 * without ever sharing a mutable Float32Array between frames. `depth` counts
 * pending reads while CPU work is processing the previously returned frame.
 * The default 2 is an experimental candidate, not a measured speedup.
 */
export type StfSobelRgbReadAheadDepth = 1 | 2 | 3;
export const DEFAULT_STF_SOBEL_RGB_READ_AHEAD_DEPTH: StfSobelRgbReadAheadDepth = 2;

export function validateStfSobelRgbReadAheadDepth(value: unknown): StfSobelRgbReadAheadDepth {
  if (value === 1 || value === 2 || value === 3) return value;
  throw new Error("STF Sobel RGB read-ahead depth must be 1, 2 or 3.");
}

export class StfSobelRgbReadAhead<T> {
  private readonly pending = new Map<number, Promise<T>>();
  private nextToRead = 0;
  private nextToConsume = 0;
  private disposed = false;
  peakPending = 0;

  constructor(private readonly count: number, readonly depth: StfSobelRgbReadAheadDepth,
    private readonly read: (index: number) => Promise<T>) {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error("STF RGB frame count must be positive.");
    validateStfSobelRgbReadAheadDepth(depth);
    this.fill();
  }

  /** Wait for the next original frame; schedule another read before returning
   * so its I/O can overlap the caller's Sobel/Coarse calculations. */
  async next(): Promise<T> {
    if (this.disposed || this.nextToConsume >= this.count) {
      throw new Error("STF RGB read-ahead is exhausted or closed.");
    }
    const index = this.nextToConsume;
    const task = this.pending.get(index);
    if (!task) throw new Error("STF RGB read-ahead queue lost a frame.");
    let frame: T;
    try {
      frame = await task;
    } catch (error) {
      this.dispose();
      throw error;
    }
    this.pending.delete(index); // do not retain previous RGB frame buffers
    this.nextToConsume++;
    this.fill();
    return frame;
  }

  dispose(): void {
    this.disposed = true;
    // Reads already underway cannot be cancelled by the canonical reader;
    // each read has a rejection handler, and no resolved payload is retained.
    this.pending.clear();
  }

  private fill(): void {
    while (!this.disposed && this.nextToRead < this.count && this.pending.size < this.depth) {
      const index = this.nextToRead++;
      let task: Promise<T>;
      try {
        task = Promise.resolve(this.read(index));
      } catch (error) {
        task = Promise.reject(error);
      }
      // A read can fail before it is consumed (e.g. corrupt IDB chunk).
      // Suppress only the *unhandled rejection notification*: next() still
      // awaits the original promise and throws the exact original failure.
      void task.catch(() => undefined);
      this.pending.set(index, task);
      this.peakPending = Math.max(this.peakPending, this.pending.size);
    }
  }
}
