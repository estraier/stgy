import {
  getStackScratchBufferForCanonicalSession, isStackScratchCanonicalSessionDeleted,
  openStackScratchDb, putStackScratchBuffer, stackScratchSessionIdAt,
} from "./scratch";

const RAW_RATIO_KEY_VERSION = "stf-sobel-raw-ratio-v1";
const SCRATCH_RETENTION_MS = 1_800_000;

export type StfRawRatioIdentity = {
  sessionId: string;
  sessionCreatedAt: number;
  analysisKey: string;
  width: number;
  height: number;
};

/** The complete analysis identity is retained to avoid collisions between
 * different alignments or tone settings of the same Canonical session. */
export function stfRawRatioStorageKey(identity: StfRawRatioIdentity): string {
  if (!identity.sessionId || !identity.analysisKey ||
      !Number.isSafeInteger(identity.sessionCreatedAt) || identity.sessionCreatedAt < 0 ||
      !Number.isSafeInteger(identity.width) || identity.width <= 0 ||
      !Number.isSafeInteger(identity.height) || identity.height <= 0) {
    throw new Error("Invalid STF raw Sobel ratio identity.");
  }
  return stackScratchSessionIdAt(identity.sessionCreatedAt,
    `${encodeURIComponent(identity.sessionId)}:${RAW_RATIO_KEY_VERSION}:` +
    `${identity.width}x${identity.height}:${encodeURIComponent(identity.analysisKey)}`);
}

export function validateStfRawRatio(values: Float32Array, width: number, height: number): boolean {
  if (!ArrayBuffer.isView(values) || Object.prototype.toString.call(values) !== "[object Float32Array]" ||
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) || width <= 0 || height <= 0 ||
      values.length !== width * height) return false;
  for (const value of values) {
    if (!(value >= 0 && value <= 1)) return false;
  }
  return true;
}

function validSession(identity: StfRawRatioIdentity): boolean {
  return identity.sessionCreatedAt <= Date.now() &&
    identity.sessionCreatedAt > Date.now() - SCRATCH_RETENTION_MS;
}

// The next Process must wait for a previously requested asynchronous write.
// Register the Promise synchronously, before the first IndexedDB open awaits.
type PendingWrite = {
  promise: Promise<boolean>;
  values: Float32Array;
  sessionId: string;
  sessionCreatedAt: number;
};
const pendingWrites = new Map<string, PendingWrite>();
const deletedSessionIds = new Map<string, number>();

/** Invalidate in-flight Sobel cache state synchronously before the Canonical
 * session's asynchronous IndexedDB deletion. Late writes are also rejected by
 * the scratch store's deletion tombstone. */
export function evictStfRawRatioSession(sessionId: string): void {
  if (!sessionId) return;
  deletedSessionIds.set(sessionId, Date.now());
  for (const [key, pending] of pendingWrites) {
    if (pending.sessionId === sessionId) pendingWrites.delete(key);
  }
}

/** Session creation-time expiry also releases old in-memory pending values.
 * Deletion markers may be pruned once every affected session is expired. */
export function expireStfRawRatioPending(cutoffAt: number): void {
  for (const [key, pending] of pendingWrites) {
    if (pending.sessionCreatedAt <= cutoffAt) pendingWrites.delete(key);
  }
  for (const [sessionId, deletedAt] of deletedSessionIds) {
    if (deletedAt <= cutoffAt) deletedSessionIds.delete(sessionId);
  }
}

export function persistStfRawRatio(identity: StfRawRatioIdentity, values: Float32Array): Promise<boolean> {
  let key: string;
  try { key = stfRawRatioStorageKey(identity); }
  catch { return Promise.resolve(false); }
  if (!validSession(identity) || deletedSessionIds.has(identity.sessionId) ||
      !validateStfRawRatio(values, identity.width, identity.height)) {
    return Promise.resolve(false);
  }
  const existing = pendingWrites.get(key);
  if (existing) return existing.promise;

  const pending = (async (): Promise<boolean> => {
    let db: IDBDatabase | null = null;
    try {
      // The Sobel buffer is owned by the cache and is not transferred. Avoid
      // duplicating a full-resolution buffer unless it is a subarray.
      // Avoid copying a full-size buffer in the usual case. Convert subarrays,
      // SharedArrayBuffers and arrays from other JS realms to this realm's
      // ordinary ArrayBuffer before the IndexedDB structured clone.
      let buffer: ArrayBuffer;
      if (values.buffer instanceof ArrayBuffer) {
        buffer = values.byteOffset === 0 && values.byteLength === values.buffer.byteLength
          ? values.buffer : values.buffer.slice(values.byteOffset, values.byteOffset + values.byteLength);
      } else {
        buffer = new ArrayBuffer(values.byteLength);
        new Float32Array(buffer).set(values);
      }
      db = await openStackScratchDb("STF raw Sobel cache");
      await putStackScratchBuffer(db, key, buffer, "STF raw Sobel ratio");
      return true;
    } catch {
      // IndexedDB can be unavailable, blocked, or out of space. Never fail a
      // successful image merge because its optional disk cache was rejected.
      return false;
    } finally {
      db?.close();
    }
  })();
  const entry: PendingWrite = { promise: pending, values,
    sessionId: identity.sessionId, sessionCreatedAt: identity.sessionCreatedAt };
  pendingWrites.set(key, entry);
  void pending.then(() => {
    if (pendingWrites.get(key) === entry) pendingWrites.delete(key);
  });
  return pending;
}

export async function restoreStfRawRatio(identity: StfRawRatioIdentity): Promise<Float32Array | null> {
  let key: string;
  try { key = stfRawRatioStorageKey(identity); }
  catch { return null; }
  if (!validSession(identity) || deletedSessionIds.has(identity.sessionId)) return null;

  // A second Process may start while its predecessor is still saving. Once
  // that transaction commits, reuse the already validated data directly:
  // opening a second read transaction is redundant and can miss the value in
  // mocked or cross-connection IndexedDB environments. Check the canonical
  // session tombstone first so this fast path cannot revive deleted scratch.
  const pending = pendingWrites.get(key);
  if (pending) {
    if (!await pending.promise || !validSession(identity) || deletedSessionIds.has(identity.sessionId)) return null;
    let db: IDBDatabase | null = null;
    try {
      db = await openStackScratchDb("STF raw Sobel cache");
      if (await isStackScratchCanonicalSessionDeleted(db, identity.sessionId) ||
          deletedSessionIds.has(identity.sessionId)) return null;
      return pending.values;
    } catch {
      return null;
    } finally {
      db?.close();
    }
  }

  let db: IDBDatabase | null = null;
  try {
    db = await openStackScratchDb("STF raw Sobel cache");
    const buffer = await getStackScratchBufferForCanonicalSession(db, identity.sessionId, key);
    if (!buffer || deletedSessionIds.has(identity.sessionId) ||
        buffer.byteLength !== identity.width * identity.height * Float32Array.BYTES_PER_ELEMENT) {
      return null;
    }
    const values = new Float32Array(buffer);
    return validateStfRawRatio(values, identity.width, identity.height) ? values : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}
