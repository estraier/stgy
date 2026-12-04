// STF Manual gate image-sized operations run outside the browser UI thread.
import {
  buildStfManualGateMask8, isStfManualMaskSpecified,
  applyStfManualGammaInPlace, stfManualGateMask8ToFloat32,
  type StfManualStroke,
} from "../stack/stf-manual-gate";

type Request =
  | { type: "build"; strokes: readonly StfManualStroke[]; width: number; height: number }
  | { type: "gamma"; mask: Uint8Array; ratioBuffer: ArrayBuffer; strength: 1 | 2 | 3 }
  | { type: "dominant"; mask: Uint8Array };
type Response = { type: "result"; buffer: ArrayBuffer; specified?: boolean } |
  { type: "error"; message: string };

type Scope = {
  onmessage: ((event: MessageEvent<Request>) => void) | null;
  postMessage: (message: Response, transfer?: Transferable[]) => void;
};
const scope = globalThis as unknown as Scope;
scope.onmessage = (event) => {
  try {
    const message = event.data;
    if (message.type === "build") {
      const mask = buildStfManualGateMask8(message.strokes, message.width, message.height);
      const specified = isStfManualMaskSpecified(mask);
      scope.postMessage({ type: "result", buffer: mask.buffer as ArrayBuffer, specified },
        [mask.buffer as ArrayBuffer]);
      return;
    }
    if (!(message.mask instanceof Uint8Array)) throw new Error("Invalid STF Manual gate mask.");
    if (message.type === "dominant") {
      const ratio = stfManualGateMask8ToFloat32(message.mask);
      scope.postMessage({ type: "result", buffer: ratio.buffer as ArrayBuffer }, [ratio.buffer as ArrayBuffer]);
      return;
    }
    if (message.type === "gamma") {
      const ratio = new Float32Array(message.ratioBuffer);
      applyStfManualGammaInPlace(ratio, message.mask, message.strength);
      scope.postMessage({ type: "result", buffer: ratio.buffer as ArrayBuffer }, [ratio.buffer as ArrayBuffer]);
      return;
    }
    throw new Error("Unknown STF Manual gate operation.");
  } catch (error) {
    scope.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
};
