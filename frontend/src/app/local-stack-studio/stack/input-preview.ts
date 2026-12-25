import { encodeStoredRgb16Channel } from "@/image/rgb16-storage";
import { CANONICAL_LINEAR_RANGE_MAX, normalizeCanonicalLinearSample, getCanonicalLinearDecodeLut, readCanonicalStoredRows, type CanonicalReadableSession } from "./canonical-source";

// Sample unaligned linear RGB at the same pixel centers as the Result preview.
// Read one stored chunk at a time, retaining the previous last row at seams.
export async function sampleInputPreview(session: CanonicalReadableSession, index: number,
  target: number, signal: AbortSignal) {
  const { width, height, rowsPerChunk } = session.images[index];
  const { width: w, height: h, data } = previewBuffer(width, height, target);
  const lut = getCanonicalLinearDecodeLut();
  const stride = width * 3;
  let y = 0;
  let previous: Uint16Array | undefined;
  for (let row = 0; row < height && y < h; row += rowsPerChunk) {
    signal.throwIfAborted();
    const count = Math.min(rowsPerChunk, height - row);
    const chunk = await readCanonicalStoredRows(session, index, row, count);
    signal.throwIfAborted();
    for (; y < h; y++) {
      const sy = (y + 0.5) * (height / h) - 0.5;
      const top = Math.floor(sy), bottom = Math.min(height - 1, top + 1);
      if (bottom >= row + count) break;
      const a = top < row ? previous! : chunk;
      const offsetA = top < row ? 0 : (top - row) * stride;
      const offsetB = (bottom - row) * stride;
      const fy = sy - top;
      for (let x = 0; x < w; x++) {
        const sx = (x + 0.5) * (width / w) - 0.5;
        const left = Math.floor(sx), right = Math.min(width - 1, left + 1);
        const fx = sx - left;
        for (let c = 0; c < 3; c++) {
          const l = left * 3 + c, r = right * 3 + c;
          data[(y * w + x) * 3 + c] =
            (lut[a[offsetA + l]] * (1 - fx) + lut[a[offsetA + r]] * fx) * (1 - fy) +
            (lut[chunk[offsetB + l]] * (1 - fx) + lut[chunk[offsetB + r]] * fx) * fy;
        }
      }
    }
    previous = chunk.slice(-stride);
  }
  return { width: w, height: h, data };
}

type StoredEdit = { bytes: Blob; width: number; height: number };

// Decode the editor's gamma-2 data in bounded strips. Its LUT differs from
// Canonical RGB. Keep one preceding row for bilinear samples crossing a strip.
async function readEditStrips(edit: StoredEdit, signal: AbortSignal,
  consume: (start: number, end: number, pixels: Uint16Array) => void) {
  const { width, height, bytes } = edit;
  const stride = width * 6;
  if (bytes.size !== stride * height) throw new Error("Invalid edited image size.");
  const rows = Math.max(1, Math.floor(4194304 / stride));
  for (let start = 0; start < height; start += rows) {
    signal.throwIfAborted();
    const end = Math.min(start + rows, height);
    const pixels = new Uint16Array(await bytes.slice(start * stride, end * stride).arrayBuffer());
    signal.throwIfAborted();
    consume(start, end, pixels);
  }
}

export async function loadEditedLinear(edit: StoredEdit, lut: Float32Array, signal: AbortSignal) {
  signal.throwIfAborted();
  const data = new Float32Array(edit.width * edit.height * 3);
  await readEditStrips(edit, signal, (start, _, pixels) => {
    const offset = start * edit.width * 3;
    for (let i = 0; i < pixels.length; i++) data[offset + i] = lut[pixels[i]];
  });
  return data;
}

export async function sampleEditedPreview(edit: StoredEdit, lut: Float32Array,
  target: number, analysisTarget: number, signal: AbortSignal) {
  const { width, height } = edit;
  const longest = Math.max(width, height);
  function sample(targetPixels: number) {
    const scale = Math.min(1, Math.max(1, Math.round(longest * Math.sqrt(targetPixels / (width * height)))) / longest);
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    return { w, h, y: 0, data: new Float32Array(w * h * 3) };
  }
  const preview = sample(target);
  const analysis = width * height <= analysisTarget && target >= analysisTarget ? preview : sample(analysisTarget);
  const outputs = preview === analysis ? [preview] : [preview, analysis];
  const stride = width * 3;
  let previous: Uint16Array;
  await readEditStrips(edit, signal, (start, end, pixels) => {
    for (const out of outputs) {
      const { w, h, data } = out;
      for (; out.y < h; out.y++) {
        const sy = (out.y + 0.5) * (height / h) - 0.5;
        const top = Math.floor(sy), bottom = Math.min(height - 1, top + 1);
        if (bottom >= end) break;
        const a = top < start ? previous : pixels;
        const offsetA = Math.max(0, top - start) * stride;
        const offsetB = (bottom - start) * stride;
        const fy = sy - top;
        for (let x = 0; x < w; x++) {
          const sx = (x + 0.5) * (width / w) - 0.5;
          const left = Math.floor(sx), right = Math.min(width - 1, left + 1);
          const fx = sx - left;
          const aa = (1-fx)*(1-fy), ab = fx*(1-fy), ba = (1-fx)*fy, bb = fx*fy;
          for (let c = 0; c < 3; c++) {
            const l = left * 3 + c, r = right * 3 + c;
            data[(out.y * w + x) * 3 + c] = lut[a[offsetA + l]] * aa + lut[a[offsetA + r]] * ab +
              lut[pixels[offsetB + l]] * ba + lut[pixels[offsetB + r]] * bb;
          }
        }
      }
    }
    previous = pixels.slice(-stride);
  });
  return { previewWidth: preview.w, previewHeight: preview.h, previewLinearProPhotoRgb: preview.data,
    analysisLinearProPhotoRgb: analysis.data };
}

export type DirectPreview = { width: number; height: number; data: Float32Array<ArrayBuffer> };

function previewBuffer(width: number, height: number, target: number): DirectPreview {
  const longest = Math.max(width, height);
  const scale = Math.min(1, Math.max(1, Math.round(longest * Math.sqrt(target / (width * height)))) / longest);
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  const data = new Float32Array(w * h * 3);
  return { width: w, height: h, data };
}

// Sample just the four pixels per output location. Quantize linear sources
// exactly as writeCanonicalLinearImage does; RAW is already in stored form.
export function sampleDecodedPreview(source: Float32Array | Uint16Array,
  width: number, height: number, target: number): DirectPreview {
  const result = previewBuffer(width, height, target);
  const { width: w, height: h, data } = result;
  const lut = getCanonicalLinearDecodeLut();
  const read = source instanceof Uint16Array
    ? (i: number) => lut[source[i]]
    : (i: number) => lut[encodeStoredRgb16Channel(normalizeCanonicalLinearSample(source[i]),
        "gamma20", CANONICAL_LINEAR_RANGE_MAX)];
  for (let y = 0; y < h; y++) {
    const sy = (y + 0.5) * (height / h) - 0.5;
    const top = Math.floor(sy), bottom = Math.min(height - 1, top + 1);
    const fy = sy - top;
    for (let x = 0; x < w; x++) {
      const sx = (x + 0.5) * (width / w) - 0.5;
      const left = Math.floor(sx), right = Math.min(width - 1, left + 1);
      const fx = sx - left;
      for (let c = 0; c < 3; c++) {
        const a = (top * width + left) * 3 + c, b = (bottom * width + left) * 3 + c;
        const dx = (right - left) * 3;
        data[(y * w + x) * 3 + c] =
          (read(a) * (1 - fx) + read(a + dx) * fx) * (1 - fy) +
          (read(b) * (1 - fx) + read(b + dx) * fx) * fy;
      }
    }
  }
  return result;
}
