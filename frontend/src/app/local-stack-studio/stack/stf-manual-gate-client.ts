import type { StfManualStroke, StfManualGateMask8 } from "./stf-manual-gate";

type Result = { buffer: ArrayBuffer; specified?: boolean };
function runManualGateWorker(message: object, transfer: Transferable[] = []): Promise<Result> {
  // Each operation owns its Worker. Avoid a persistent full-resolution mask or
  // stale session strokes being retained after Process finishes or fails.
  const url = new URL("/generated/local-stack-studio/stf-manual-gate.worker.js", window.location.origin);
  url.searchParams.set("revision", "stf-manual-gamma-symmetric-v4-20261220");
  const worker = new Worker(url);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      callback();
    };
    worker.onmessage = (event: MessageEvent<{ type: string; buffer?: ArrayBuffer; specified?: boolean; message?: string }>) => {
      const response = event.data;
      if (response.type === "result" && response.buffer instanceof ArrayBuffer) {
        finish(() => resolve({ buffer: response.buffer!, specified: response.specified }));
      } else {
        finish(() => reject(new Error(response.message || "Invalid STF Manual gate Worker response.")));
      }
    };
    worker.onerror = (event) => finish(() => reject(new Error(event.message || "STF Manual gate Worker failed.")));
    worker.onmessageerror = () => finish(() => reject(new Error("STF Manual gate Worker message could not be decoded.")));
    try { worker.postMessage(message, transfer); }
    catch (error) { finish(() => reject(error)); }
  });
}

export async function buildStfManualGateMaskInWorker(
  strokes: readonly StfManualStroke[], width: number, height: number,
): Promise<StfManualGateMask8> {
  const response = await runManualGateWorker({ type: "build", strokes, width, height });
  if (!response.specified) throw new Error("Manual gate is not set.");
  if (response.buffer.byteLength !== width * height) throw new Error("Invalid STF Manual gate Worker mask dimensions.");
  return new Uint8Array(response.buffer);
}

export async function applyStfManualGammaInWorker(
  rawRatio: Float32Array, mask: StfManualGateMask8, strength: 1 | 2 | 3,
): Promise<Float32Array> {
  // Preserve the cached unclosed Sobel ratio: only a private copy is transferred.
  const adjusted = rawRatio.slice();
  const response = await runManualGateWorker({ type: "gamma", mask,
    ratioBuffer: adjusted.buffer as ArrayBuffer, strength }, [adjusted.buffer as ArrayBuffer]);
  if (response.buffer.byteLength !== rawRatio.length * 4) throw new Error("Invalid STF Manual gamma Worker output.");
  return new Float32Array(response.buffer);
}

export async function expandStfManualMaskInWorker(mask: StfManualGateMask8): Promise<Float32Array> {
  const response = await runManualGateWorker({ type: "dominant", mask });
  if (response.buffer.byteLength !== mask.length * 4) throw new Error("Invalid STF Manual dominant Worker output.");
  return new Float32Array(response.buffer);
}
