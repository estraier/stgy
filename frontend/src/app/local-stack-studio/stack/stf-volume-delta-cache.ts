import {
  getStackScratchBufferForCanonicalSession, isStackScratchCanonicalSessionDeleted,
  openStackScratchDb, putStackScratchBuffer, stackScratchSessionIdAt,
} from "./scratch";
import {
  resolveStfVolumeWorkingDimensions, STF_VOLUME_INTERPOLATED_COST_PER_MP,
  STF_VOLUME_INTERPOLATED_MAX_WORK_PIXELS,
} from "./stf-volume-closing";
import type { StfAnalysisMapIdentity } from "./stf-analysis-cache";

// Increment this identity when the downsample binning, fixed 3x3
// morphological Closing on the 2MP work grid, rim-mean Volume Closing,
// positive-delta computation, full-resolution interpolation, or same-grid
// payload changes. The base
// analysisKey already includes all Sobel inputs and analysis parameters.
const DELTA_ALGORITHM_VERSION = "stf-volume-coc-gap-guard-p3p97-scaledlog-morphclose3-v5";
const RETENTION_MS = 1_800_000;

type PendingDelta = {
  promise: Promise<boolean>;
  values: Float32Array;
  sessionId: string;
  sessionCreatedAt: number;
};
const pendingWrites = new Map<string, PendingDelta>();
const deletedSessionIds = new Map<string, number>();

export type StfVolumeDeltaIdentity = StfAnalysisMapIdentity;

export function stfVolumeDeltaGeometry(identity: StfVolumeDeltaIdentity) {
  return resolveStfVolumeWorkingDimensions(identity.width, identity.height);
}

export function stfVolumeDeltaStorageKey(identity: StfVolumeDeltaIdentity): string {
  if (!identity.sessionId || !identity.analysisKey ||
      !Number.isSafeInteger(identity.sessionCreatedAt) || identity.sessionCreatedAt < 0) {
    throw new Error("Invalid STF Volume Closing delta identity.");
  }
  const { workingWidth, workingHeight } = stfVolumeDeltaGeometry(identity);
  return stackScratchSessionIdAt(identity.sessionCreatedAt,
    `${encodeURIComponent(identity.sessionId)}:${DELTA_ALGORITHM_VERSION}:` +
    `${identity.width}x${identity.height}:${workingWidth}x${workingHeight}:` +
    `${STF_VOLUME_INTERPOLATED_MAX_WORK_PIXELS}:${STF_VOLUME_INTERPOLATED_COST_PER_MP}:` +
    encodeURIComponent(identity.analysisKey));
}

export function validateStfVolumeDelta(values: Float32Array, identity: StfVolumeDeltaIdentity): boolean {
  let count: number;
  try {
    const { workingWidth, workingHeight } = stfVolumeDeltaGeometry(identity);
    count = workingWidth * workingHeight;
  } catch { return false; }
  if (!ArrayBuffer.isView(values) || Object.prototype.toString.call(values) !== "[object Float32Array]" ||
      values.length !== count) return false;
  for (const value of values) {
    if (!(value >= 0 && value <= 1)) return false;
  }
  return true;
}

function liveSession(identity: StfVolumeDeltaIdentity): boolean {
  const now = Date.now();
  return identity.sessionCreatedAt <= now && identity.sessionCreatedAt > now - RETENTION_MS &&
    !deletedSessionIds.has(identity.sessionId);
}

/** Synchronously release buffers for a deleted Canonical session before
 * starting its asynchronous tombstone/IDB deletion. */
export function evictStfVolumeDeltaSession(sessionId: string): void {
  if (!sessionId) return;
  deletedSessionIds.set(sessionId, Date.now());
  for (const [key, value] of pendingWrites) {
    if (value.sessionId === sessionId) pendingWrites.delete(key);
  }
}

export function expireStfVolumeDeltaPending(cutoffAt: number): void {
  for (const [key, value] of pendingWrites) {
    if (value.sessionCreatedAt <= cutoffAt) pendingWrites.delete(key);
  }
  for (const [sessionId, deletedAt] of deletedSessionIds) {
    if (deletedAt <= cutoffAt) deletedSessionIds.delete(sessionId);
  }
}

/** Save only the <=2MP work-grid correction, not the 20MP closedRatio. The write
 * is asynchronous and shares the Canonical session's scratch tombstone. */
export function persistStfVolumeDelta(
  identity: StfVolumeDeltaIdentity, values: Float32Array,
): Promise<boolean> {
  let key: string;
  try { key = stfVolumeDeltaStorageKey(identity); }
  catch { return Promise.resolve(false); }
  if (!liveSession(identity) || !validateStfVolumeDelta(values, identity)) return Promise.resolve(false);
  const existing = pendingWrites.get(key);
  if (existing) return existing.promise;

  const pending = (async (): Promise<boolean> => {
    let db: IDBDatabase | null = null;
    try {
      let buffer: ArrayBuffer;
      if (values.buffer instanceof ArrayBuffer) {
        buffer = values.byteOffset === 0 && values.byteLength === values.buffer.byteLength
          ? values.buffer : values.buffer.slice(values.byteOffset, values.byteOffset + values.byteLength);
      } else {
        buffer = new ArrayBuffer(values.byteLength);
        new Float32Array(buffer).set(values);
      }
      db = await openStackScratchDb("STF Volume Closing delta cache");
      await putStackScratchBuffer(db, key, buffer, "STF Volume Closing delta");
      return true;
    } catch {
      return false; // Optional cache: never fail image processing on quota/IDB errors.
    } finally {
      db?.close();
    }
  })();
  const entry: PendingDelta = { promise: pending, values,
    sessionId: identity.sessionId, sessionCreatedAt: identity.sessionCreatedAt };
  pendingWrites.set(key, entry);
  void pending.then(() => {
    if (pendingWrites.get(key) === entry) pendingWrites.delete(key);
  });
  return pending;
}

/** Await same-session in-flight saves; a cold read checks the deletion
 * tombstone and loads the small delta in a single readonly transaction. */
export async function restoreStfVolumeDelta(identity: StfVolumeDeltaIdentity): Promise<Float32Array | null> {
  let key: string;
  try { key = stfVolumeDeltaStorageKey(identity); }
  catch { return null; }
  if (!liveSession(identity)) return null;
  const pending = pendingWrites.get(key);
  if (pending) {
    if (!await pending.promise || !liveSession(identity)) return null;
    let db: IDBDatabase | null = null;
    try {
      db = await openStackScratchDb("STF Volume Closing delta cache");
      if (await isStackScratchCanonicalSessionDeleted(db, identity.sessionId) ||
          !liveSession(identity)) return null;
      return pending.values;
    } catch { return null; }
    finally { db?.close(); }
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openStackScratchDb("STF Volume Closing delta cache");
    const buffer = await getStackScratchBufferForCanonicalSession(db, identity.sessionId, key);
    if (!buffer || !liveSession(identity)) return null;
    const { workingWidth, workingHeight } = stfVolumeDeltaGeometry(identity);
    if (buffer.byteLength !== workingWidth * workingHeight * Float32Array.BYTES_PER_ELEMENT) return null;
    const values = new Float32Array(buffer);
    return validateStfVolumeDelta(values, identity) ? values : null;
  } catch { return null; }
  finally { db?.close(); }
}
