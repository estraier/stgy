// Only reusable, immutable samples. Never retain a session, render callback,
// RGBA scratch or full-resolution source through a cached result object.
type Samples = {
  previewWidth: number;
  previewHeight: number;
  previewLinearProPhotoRgb: Float32Array;
  analysisLinearProPhotoRgb: Float32Array;
};

export class InputPreviewCache {
  private entries = new Map<File, { samples: Samples; bytes: number }>();
  private used = 0;

  constructor(private readonly budget = 40 * 1024 * 1024, private readonly limit = 3) {}

  get(file: File) {
    const hit = this.entries.get(file);
    if (!hit) return;
    this.entries.delete(file);
    this.entries.set(file, hit);
    return hit.samples;
  }

  put(file: File, result: Samples) {
    this.delete(file);
    const { previewWidth, previewHeight, previewLinearProPhotoRgb: p, analysisLinearProPhotoRgb: a } = result;
    const bytes = p.buffer.byteLength + (p.buffer === a.buffer ? 0 : a.buffer.byteLength);
    if (bytes > this.budget || this.limit < 1) return;
    while (this.used + bytes > this.budget || this.entries.size >= this.limit) {
      this.delete(this.entries.keys().next().value!);
    }
    this.entries.set(file, { bytes, samples: {
      previewWidth, previewHeight, previewLinearProPhotoRgb: p, analysisLinearProPhotoRgb: a,
    } });
    this.used += bytes;
  }

  delete(file: File) {
    const hit = this.entries.get(file);
    if (hit) this.used -= hit.bytes;
    this.entries.delete(file);
  }

  clear() {
    this.entries.clear();
    this.used = 0;
  }
}
