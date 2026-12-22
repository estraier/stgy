import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import vm from "node:vm";
import ts from "typescript";
import { StfAdditionalBlurWorkerClient } from "./stf-additional-blur-client";
import * as workerProtocol from "../workers/protocols/stf-additional-blur-protocol";
import * as toneMatch from "./stf-tone-match";
import * as additionalBlur from "./stf-additional-blur";
import * as cocRms from "./stf-coc-rms";
import * as fineBrightnessLut from "./stf-fine-brightness-lut";
import * as coarseBinning from "./stf-coarse-binning";
import * as volumeClosing from "./stf-volume-closing";
import * as gapDensity from "./stf-gap-density";
import * as graphCut from "./stf-graph-cut";
import * as gateGaussian from "./stf-gate-gaussian";
import * as gateGaussianWasm from "./stf-gate-gaussian-wasm";

// The VM runs the actual Worker transpiled to CommonJS. Resolve its module
// requests to statically imported production dependencies (and the two test
// mocks below), keeping Jest's TS transformation and ESLint compatibility.
const workerDependencies: Readonly<Record<string, unknown>> = {
  "../stack/stf-tone-match": toneMatch,
  "../stack/stf-additional-blur": additionalBlur,
  "../stack/stf-coc-rms": cocRms,
  "../stack/stf-fine-brightness-lut": fineBrightnessLut,
  "../stack/stf-coarse-binning": coarseBinning,
  "../stack/stf-volume-closing": volumeClosing,
  "../stack/stf-gap-density": gapDensity,
  "../stack/stf-graph-cut": graphCut,
  "../stack/stf-gate-gaussian": gateGaussian,
  "../stack/stf-gate-gaussian-wasm": gateGaussianWasm,
  "./protocols/stf-additional-blur-protocol": workerProtocol,
};

type StfAdditionalBlurWorkerConfig = workerProtocol.StfAdditionalBlurWorkerConfig;
const { STF_ADDITIONAL_BLUR_PROTOCOL_VERSION } = workerProtocol;
const workerDir = join(__dirname, "../workers");
const width = 17, height = 13;
const fNumbers = [4, 2, 4, 8, 8, 2];
const frames = fNumbers.map((f, k) => Float32Array.from({ length: width * height * 3 }, (_, i) =>
  0.15 + ((i * 17 + k * 13) % 101) / 600 + Math.sin((i + k) * 0.13) * f / 45));
const config: StfAdditionalBlurWorkerConfig = {
  sessionId: "synthetic",
  alignmentPlan: { normalizationMode: "center-crop", targetWidth: width, targetHeight: height },
  matrices: fNumbers.map(() => null),
  gains: Float32Array.from([1, 0.97, 1.02, 1, 1.03, 1]),
  scaledLogs: new Float32Array(fNumbers.length), fNumbers,
};
const floors = fNumbers.map((): [number, number, number] => [0.01, 0.02, 0.03]);
const job = { index: 0, y: 3, height: 4 };
const tau = 0.01;

type WireMessage = Record<string, unknown>;
function harness(source = readFileSync(join(workerDir, "stf-additional-blur.worker.ts"), "utf8")) {
  const reads: number[] = [];
  const messages: Array<{ request: WireMessage; response: WireMessage; transferCount: number }> = [];
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let request: WireMessage, response: WireMessage, transferCount = 0;
  const exports = {};
  const context = vm.createContext({
    exports, module: { exports }, Float32Array, Float64Array, Int32Array, Uint32Array, Uint8Array,
    ArrayBuffer, Math, Promise, performance, console,
    require: (specifier: string) => {
      if (specifier === "../stack/worker-canonical-reader") return { WorkerCanonicalReader: {
        open: async () => ({
          width, height, imageCount: frames.length, close() {},
          async readLinearRegion(index: number, x: number, y: number, w: number, h: number) {
            expect([x, w]).toEqual([0, width]);
            reads.push(index);
            return frames[index].slice(y * width * 3, (y + h) * width * 3);
          },
        }),
      } };
      if (specifier === "../stack/stf-fine-sobel-wasm") return { StfFineSobelWasm: { load: async () => null } };
      if (!Object.prototype.hasOwnProperty.call(workerDependencies, specifier)) {
        throw new Error(`Unmapped STF Worker dependency: ${specifier}`);
      }
      return workerDependencies[specifier];
    },
    postMessage: (value: WireMessage, transfer: ArrayBuffer[]) => {
      transferCount = transfer.length;
      // Exercise real transferable buffer detachment. Convert the received
      // cross-realm ArrayBuffers to the Jest realm for the real Client.
      const { port1, port2 } = new MessageChannel();
      try {
        port1.postMessage(value, transfer);
        response = receiveMessageOnPort(port2)!.message;
        for (const key of Object.keys(value)) {
          if (value[key] instanceof ArrayBuffer) {
            expect((value[key] as ArrayBuffer).byteLength).toBe(0);
            response[key] = Uint8Array.from(new Uint8Array(response[key] as ArrayBuffer)).buffer;
          }
        }
      } finally { port1.close(); port2.close(); }
    },
  });
  vm.runInContext(code, context);
  async function send(next: WireMessage) {
    request = next;
    await context.onmessage({ data: next });
    messages.push({ request, response, transferCount });
    return response;
  }
  return { reads, messages, send };
}

test("real Worker and Client agree on dense baseline and evidence-only transfers", async () => {
  const h = harness();
  const originalWorker = globalThis.Worker;
  class LocalWorker {
    onmessage?: (event: { data: unknown }) => void;
    postMessage(message: WireMessage, transfer: ArrayBuffer[] = []) {
      if (message.type === "volume-close") {
        expect(transfer).toHaveLength(1);
        expect(transfer[0]).toBe(message.unitRatioBuffer);
        expect(transfer[0]).not.toBe((message.bottomCoC as Float32Array).buffer);
      }
      void h.send(message).then((response) => this.onmessage?.({ data: response }));
    }
    terminate() {}
  }
  globalThis.Worker = LocalWorker as unknown as typeof Worker;
  const client = new StfAdditionalBlurWorkerClient(new URL("https://example.invalid/worker.js"));
  try {
    const ready = await client.initialize(config);
    expect(ready.protocolVersion).toBe(STF_ADDITIONAL_BLUR_PROTOCOL_VERSION);
    expect(ready.groupCount).toBe(3);
    await client.configureRelativeChannelFloors(floors, floors);
    const baseline = await client.sampleCoCRmsBaselineStripe(job);
    expect(baseline.length).toBe(width * job.height);
    expect(h.reads).toEqual([3, 4]);
    expect(h.messages.at(-1)!.transferCount).toBe(1);
    expect(Object.keys(h.messages.at(-1)!.request).sort()).toEqual(["height", "requestId", "type", "y"]);
    const raw = await client.analyzeStripe(job);
    expect(h.messages.at(-1)!.transferCount).toBe(3);
    const fused = await client.analyzeRawCoC2Stripe(job, tau);
    expect(h.messages.at(-1)!.transferCount).toBe(4);
    expect(Object.keys(h.messages.at(-1)!.response).filter(k => k.endsWith("Buffer")).sort())
      .toEqual(["coarseBuffer", "coarseSamplesBuffer", "coc2Buffer", "fineBuffer"]);
    expect(raw.fine).toEqual(fused.fine);
    expect(raw.coarse).toEqual(fused.coarse);
    expect(raw.coarseSamples).toEqual(fused.coarseSamples);
    const standalone = await client.analyzeCoCRmsStripe(job, tau);
    expect(fused.coc2).toEqual(standalone);
    expect(fused.fine.length).toBe(baseline.length);
    expect(fused.coarseSamples.length).toBeGreaterThan(0);
    expect(fused.fine.some(v => v > 0)).toBe(true);
    const gate = Float32Array.from({ length: width * height }, (_, i) => (i % 17) / 16);
    const grid = new Float32Array(width * height).fill(0.5);
    const fresh = await client.volumeClose(gate.slice(), width, height, grid, true, 160, "off");
    expect(grid.byteLength).toBe(width * height * 4);
    expect(fresh.timings?.bottomAggregateMs).toBeGreaterThanOrEqual(0);
    expect(fresh.timings?.propagationMs).toBeGreaterThanOrEqual(0);
    expect(fresh.timings?.windowMs).toBeGreaterThanOrEqual(0);
    expect(h.messages.at(-1)!.transferCount).toBe(2);
    const restored = await client.applyVolumeDelta(gate.slice(), width, height, fresh.delta!, "off");
    expect(restored).toEqual(fresh.values);
    await expect(client.volumeClose(gate.slice(), width, height, new Float32Array(1))).rejects.toThrow(/Bottom CoC/);
    const before = h.reads.length;
    await expect(client.analyzeRawCoC2Stripe(job, 0)).rejects.toThrow("noise floor is invalid");
    expect(h.reads.length).toBe(before);
  } finally {
    client.terminate();
    globalThis.Worker = originalWorker;
  }
});
