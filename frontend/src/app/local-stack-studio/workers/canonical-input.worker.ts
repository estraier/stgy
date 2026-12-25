// Decode TIFF/JPEG/PNG/etc. to Canonical RGB entirely in a dedicated Worker.
// Only the first reduced preview leaves the worker. Full images stay local.
import { sampleDecodedPreview } from "../stack/input-preview";
import { decodeCanonicalNonRawImage } from "../stack/canonical-input-decode";
import { openCanonicalWorkerWriteSession, writeCanonicalLinearImage } from "../stack/canonical-source";
import type {
  CanonicalInputWorkerRequest,
  CanonicalInputWorkerResponse,
} from "./protocols/canonical-input-protocol";

type WorkerScope = {
  onmessage: ((event: MessageEvent<CanonicalInputWorkerRequest>) => void) | null;
  postMessage: (message: CanonicalInputWorkerResponse, transfer?: Transferable[]) => void;
};

const scope = globalThis as unknown as WorkerScope;
let busy = false;

function post(message: CanonicalInputWorkerResponse): void {
  scope.postMessage(message);
}

scope.onmessage = (event) => {
  const task = event.data;
  if (task.type !== "process") return;
  if (busy) {
    post({ type: "error", requestId: task.requestId, message: "Canonical input Worker received overlapping jobs." });
    return;
  }
  busy = true;
  void (async () => {
    try {
      if (task.inputInfo.isRaw) throw new Error("RAW inputs must use the existing LibRaw pipeline.");
      const decoded = await decodeCanonicalNonRawImage(task.file, task.inputInfo.sourceColorSpace || "srgb");
      if (task.previewPixels) {
        const preview = sampleDecodedPreview(decoded.linear, decoded.width, decoded.height, task.previewPixels);
        const { port1, port2 } = new MessageChannel();
        await new Promise<void>(resolve => {
          port1.onmessage = () => { port1.close(); resolve(); };
          scope.postMessage({ type: "preview", requestId: task.requestId, preview, ack: port2 },
            [preview.data.buffer, port2]);
        });
      }
      const session = await openCanonicalWorkerWriteSession(task.sessionId);
      try {
        const record = await writeCanonicalLinearImage(
          session,
          task.imageIndex,
          task.file,
          task.inputInfo,
          decoded.width,
          decoded.height,
          decoded.linear,
          (message) => post({ type: "progress", requestId: task.requestId, message }),
        );
        post({ type: "result", requestId: task.requestId, imageIndex: task.imageIndex, record });
      } finally {
        session.db.close();
      }
    } catch (error) {
      post({
        type: "error",
        requestId: task.requestId,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      busy = false;
    }
  })();
};
