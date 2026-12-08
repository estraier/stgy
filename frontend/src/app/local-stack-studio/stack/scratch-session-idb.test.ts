import {
  createStackScratchSessionId, deleteStackScratchCanonicalSession, getStackScratchBuffers,
  openStackScratchDb, purgeExpiredStackScratchSessions, putStackScratchBuffer,
} from "./scratch";
import {
  evictStfAnalysisMapSession, expireStfAnalysisMapPending, persistStfAnalysisMap,
  restoreStfAnalysisMap, stfAnalysisMapStorageKey, validateStfAnalysisMap,
} from "./stf-analysis-cache";
import {
  evictStfVolumeDeltaSession, expireStfVolumeDeltaPending, persistStfVolumeDelta,
  restoreStfVolumeDelta, stfVolumeDeltaStorageKey, validateStfVolumeDelta,
} from "./stf-volume-delta-cache";

/** Realistic key-only cursor and key-range IndexedDB stub. It never loads any
 * scratch buffer when sweeping sessions, and preserves records of other tabs. */
function withScratchIndexedDb() {
  const originalIdb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const originalRange = Object.getOwnPropertyDescriptor(globalThis, "IDBKeyRange");
  const records = new Map<string, ArrayBuffer>();
  const tombstones = new Map<string, { sessionId: string; deletedAt: number }>();
  let upgraded = false;
  let keyCursorCount = 0;
  let bufferReadCount = 0;
  const inRange = (key: string, range?: { lower: string; upper: string }) =>
    !range || (key >= range.lower && key <= range.upper);
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => {},
    close: () => {},
    transaction() {
      let pending = 0;
      let completed = false;
      let aborted = false;
      const tx = {
        oncomplete: null as null | (() => void),
        onerror: null as null | (() => void),
        onabort: null as null | (() => void),
        error: null,
        abort() { aborted = true; queueMicrotask(() => tx.onabort?.()); },
        objectStore(name: string) {
          const store = name === "deleted-sessions" ? tombstones : records;
          const schedule = (work: () => void) => {
            pending++;
            queueMicrotask(() => {
              if (!aborted) work();
              pending--;
              if (!aborted && !completed && pending === 0) {
                completed = true;
                queueMicrotask(() => tx.oncomplete?.());
              }
            });
          };
          return {
            put(buffer: ArrayBuffer | { sessionId: string; deletedAt: number }, key?: string) {
              const actualKey = key ?? (buffer as { sessionId: string }).sessionId;
              schedule(() => (store as Map<string, unknown>).set(actualKey,
                buffer instanceof ArrayBuffer ? buffer.slice(0) : { ...buffer }));
            },
            get(key: string) {
              if (name === "tiles") bufferReadCount++;
              const req = { result: undefined as ArrayBuffer | undefined,
                onsuccess: null as null | (() => void) };
              schedule(() => {
                const result = store.get(key);
                req.result = result instanceof ArrayBuffer ? result.slice(0) : result as ArrayBuffer | undefined;
                req.onsuccess?.();
              });
              return req;
            },
            delete(key: { lower: string; upper: string } | string) {
              schedule(() => {
                if (typeof key === "string") store.delete(key);
                else for (const entry of [...store.keys()]) if (inRange(entry, key)) store.delete(entry);
              });
            },
            // A key-only cursor has no value and rejects delete() with
            // InvalidStateError. The old fake allowed it, masking the bug.
            openKeyCursor(range?: { lower: string; upper: string }) {
              if (name === "tiles") keyCursorCount++;
              const keys = [...store.keys()].filter((key) => inRange(key, range));
              let index = 0;
              const req = { result: null as null | {
                primaryKey: string; delete: () => never; continue: () => void;
              },
                onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
              const next = () => schedule(() => {
                const key = keys[index++];
                req.result = key === undefined ? null : {
                  primaryKey: key,
                  delete: () => { throw new DOMException("The cursor is a key cursor", "InvalidStateError"); },
                  continue: next,
                };
                req.onsuccess?.();
              });
              next();
              return req;
            },
            openCursor(range?: { lower: string; upper: string }) {
              const keys = [...store.keys()].filter((key) => inRange(key, range));
              let index = 0;
              const req = { result: null as null | {
                primaryKey: string; value: unknown; delete: () => void; continue: () => void;
              }, onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
              const next = () => schedule(() => {
                const key = keys[index++];
                req.result = key === undefined ? null : {
                  primaryKey: key, value: store.get(key),
                  delete: () => schedule(() => { store.delete(key); }),
                  continue: next,
                };
                req.onsuccess?.();
              });
              next();
              return req;
            },
          };
        },
      };
      return tx;
    },
  };
  Object.defineProperty(globalThis, "IDBKeyRange", { configurable: true,
    value: { bound: (lower: string, upper: string) => ({ lower, upper }) } });
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: {
    open: () => {
      const req = { result: db, onupgradeneeded: null as null | ((event: IDBVersionChangeEvent) => void),
        onsuccess: null as null | (() => void), onerror: null as null | (() => void),
        onblocked: null as null | (() => void) };
      queueMicrotask(() => {
        if (!upgraded) { upgraded = true; req.onupgradeneeded?.({ oldVersion: 0 } as IDBVersionChangeEvent); }
        req.onsuccess?.();
      });
      return req;
    },
  } });
  return { records, get keyCursorCount() { return keyCursorCount; },
    get bufferReadCount() { return bufferReadCount; },
    restore() {
      if (originalIdb) Object.defineProperty(globalThis, "indexedDB", originalIdb);
      else Reflect.deleteProperty(globalThis, "indexedDB");
      if (originalRange) Object.defineProperty(globalThis, "IDBKeyRange", originalRange);
      else Reflect.deleteProperty(globalThis, "IDBKeyRange");
    },
  };
}

test("scratch is owned by Canonical session and immediate deletion does not touch another tab", async () => {
  const fake = withScratchIndexedDb();
  try {
    const now = Date.now();
    const a = createStackScratchSessionId("tab-a", now - 1000);
    const b = createStackScratchSessionId("tab-b", now);
    const db = await openStackScratchDb();
    await putStackScratchBuffer(db, `${a}:f`, new ArrayBuffer(128));
    await putStackScratchBuffer(db, `${a}:g`, new ArrayBuffer(128));
    await putStackScratchBuffer(db, `${b}:f`, new ArrayBuffer(128));
    expect(await deleteStackScratchCanonicalSession("tab-a")).toBe(2);
    expect(fake.records.size).toBe(1);
    await expect(putStackScratchBuffer(db, `${a}:late`, new ArrayBuffer(16))).rejects.toThrow();
    expect(fake.records.size).toBe(1);
    expect(await getStackScratchBuffers(db, [`${b}:f`], "other tab")).toHaveLength(1);
    expect(fake.keyCursorCount).toBe(1);
    expect(fake.bufferReadCount).toBe(1); // Only the explicit read, not cleanup.
    db.close();
  } finally { fake.restore(); }
});

test("scratch writes started before expiry cannot repopulate a swept session", async () => {
  const fake = withScratchIndexedDb();
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    const key = `${createStackScratchSessionId("old-owner", now - 1_800_000 + 1)}:f`;
    const db = await openStackScratchDb();
    const pending = putStackScratchBuffer(db, key, new ArrayBuffer(4));
    now += 2;
    await expect(pending).rejects.toThrow();
    expect(fake.records.size).toBe(0);
    db.close();
  } finally {
    Date.now = originalNow;
    fake.restore();
  }
});

test("global expiry removes scratch by parent session creation time, not scratch job time", async () => {
  const fake = withScratchIndexedDb();
  try {
    const now = Date.now();
    const old = createStackScratchSessionId("old", now - 1000);
    const newKey = createStackScratchSessionId("new", now - 999);
    const db = await openStackScratchDb();
    await putStackScratchBuffer(db, `${old}:f`, new ArrayBuffer(32));
    await putStackScratchBuffer(db, `${newKey}:f`, new ArrayBuffer(32));
    await purgeExpiredStackScratchSessions(now - 1000);
    expect(fake.records.has(`${old}:f`)).toBe(false);
    expect(fake.records.has(`${newKey}:f`)).toBe(true);
    expect(fake.bufferReadCount).toBe(0);
    db.close();
  } finally { fake.restore(); }
});


test("STF analysis unit map survives Process cycles in session-owned IndexedDB", async () => {
  const fake = withScratchIndexedDb();
  try {
    const sessionCreatedAt = Date.now();
    const identity = { sessionId: "stf-input-a", sessionCreatedAt,
      analysisKey: "align-and-tone-v1", width: 2, height: 2 };
    const otherKey = { ...identity, analysisKey: "alignment-changed" };
    expect(stfAnalysisMapStorageKey(identity)).not.toBe(stfAnalysisMapStorageKey(otherKey));
    expect(await restoreStfAnalysisMap(identity)).toBeNull();
    const values = new Float32Array([0, 0.25, 0.5, 1]);
    const pending = persistStfAnalysisMap(identity, values);
    // A second Process waits for the in-flight IndexedDB transaction instead
    // of launching another expensive Sobel pass.
    expect(await restoreStfAnalysisMap(identity)).toEqual(values);
    // The in-flight write provides the validated buffer; no redundant tiles
    // read is needed (the first read above intentionally misses the cache).
    expect(fake.bufferReadCount).toBe(1);
    expect(await pending).toBe(true);
    expect(fake.records.size).toBe(1);
    // After the pending entry is released, a new Process must still be able
    // to reopen the committed cache through IndexedDB.
    expect(await restoreStfAnalysisMap(identity)).toEqual(values);
    expect(await restoreStfAnalysisMap(otherKey)).toBeNull();
    expect(await deleteStackScratchCanonicalSession(identity.sessionId)).toBe(1);
    const readsBeforeDeletedLookup = fake.bufferReadCount;
    expect(await restoreStfAnalysisMap(identity)).toBeNull();
    expect(fake.bufferReadCount).toBe(readsBeforeDeletedLookup); // no large read for deleted owner
    expect(await persistStfAnalysisMap(identity, values)).toBe(false); // tombstone
  } finally { fake.restore(); }
});

test("in-flight Sobel buffers are dropped on session deletion without affecting another session", async () => {
  const fake = withScratchIndexedDb();
  try {
    const sessionCreatedAt = Date.now();
    const a = { sessionId: "evicted-a", sessionCreatedAt, analysisKey: "same", width: 2, height: 2 };
    const b = { ...a, sessionId: "untouched-b" };
    const values = new Float32Array([0, 0.25, 0.5, 1]);
    const first = persistStfAnalysisMap(a, values);
    const second = persistStfAnalysisMap(b, values);
    evictStfAnalysisMapSession(a.sessionId); // Invoked synchronously by deleteLssSession
    expect(await restoreStfAnalysisMap(a)).toBeNull();
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    await deleteStackScratchCanonicalSession(a.sessionId);
    expect(await restoreStfAnalysisMap(a)).toBeNull();
    expect(await persistStfAnalysisMap(a, values)).toBe(false);
    expect(await restoreStfAnalysisMap(b)).toEqual(values);
    expireStfAnalysisMapPending(sessionCreatedAt - 1);
    expect(await restoreStfAnalysisMap(b)).toEqual(values);
  } finally { fake.restore(); }
});

test("STF analysis unit map rejects malformed and unnormalized buffers", async () => {
  const identity = { sessionId: "stf-a", sessionCreatedAt: Date.now(),
    analysisKey: "same-alignment", width: 2, height: 2 };
  expect(validateStfAnalysisMap(new Float32Array([0, 0.25, 0.5, 1]), 2, 2)).toBe(true);
  expect(validateStfAnalysisMap(new Float32Array([0, NaN, 0.5, 1]), 2, 2)).toBe(false);
  expect(validateStfAnalysisMap(new Float32Array([0, -1, 0.5, 1]), 2, 2)).toBe(false);
  expect(validateStfAnalysisMap(new Float32Array([0, 0.25, 0.5]), 2, 2)).toBe(false);
  expect(await persistStfAnalysisMap(identity, new Float32Array([0, 0.25, 1.2, 1]))).toBe(false);
});


test("Volume Closing delta persists only the work grid and reuses pending writes", async () => {
  const fake = withScratchIndexedDb();
  try {
    const sessionCreatedAt = Date.now();
    const identity = { sessionId: "volume-delta-a", sessionCreatedAt,
      analysisKey: "sober-alignment-tone-v1", width: 3, height: 4 };
    const different = { ...identity, analysisKey: "new-Sobel-parameters" };
    const delta = new Float32Array(identity.width * identity.height).fill(0.14);
    expect(stfVolumeDeltaStorageKey(identity)).not.toBe(stfVolumeDeltaStorageKey(different));
    expect(stfVolumeDeltaStorageKey(identity)).not.toBe(stfAnalysisMapStorageKey(identity));
    expect(await restoreStfVolumeDelta(identity)).toBeNull();
    const pending = persistStfVolumeDelta(identity, delta);
    expect(await restoreStfVolumeDelta(identity)).toEqual(delta);
    expect(await pending).toBe(true);
    expect(fake.records.size).toBe(1);
    expect(fake.records.get(stfVolumeDeltaStorageKey(identity))?.byteLength).toBe(delta.byteLength);
    expect(await restoreStfVolumeDelta(identity)).toEqual(delta);
    expect(await restoreStfVolumeDelta(different)).toBeNull();
    const readsBeforeDelete = fake.bufferReadCount;
    evictStfVolumeDeltaSession(identity.sessionId);
    expect(await deleteStackScratchCanonicalSession(identity.sessionId)).toBe(1);
    expect(await restoreStfVolumeDelta(identity)).toBeNull();
    expect(fake.bufferReadCount).toBe(readsBeforeDelete);
    expect(await persistStfVolumeDelta(identity, delta)).toBe(false);
  } finally { fake.restore(); }
});

test("Volume Closing deltas differ by Sobel identity while sharing the same owner", async () => {
  const fake = withScratchIndexedDb();
  try {
    const identity = { sessionId: "volume-delta-multiple", sessionCreatedAt: Date.now(),
      analysisKey: "same-unfiltered-sobel", width: 3, height: 4 };
    const variants = [
      identity,
      { ...identity, analysisKey: "same-unfiltered-sobel-v2" },
      { ...identity, analysisKey: "same-unfiltered-sobel-v3" },
    ];
    for (let i = 0; i < variants.length; i++) {
      const delta = new Float32Array(12).fill((i + 1) / 8);
      expect(await persistStfVolumeDelta(variants[i], delta)).toBe(true);
    }
    expect(fake.records.size).toBe(3);
    for (let i = 0; i < variants.length; i++) {
      expect(await restoreStfVolumeDelta(variants[i])).toEqual(new Float32Array(12).fill((i + 1) / 8));
    }
    expect(await restoreStfVolumeDelta({ ...identity, analysisKey: "same-unfiltered-sobel-v4" })).toBeNull();
    evictStfVolumeDeltaSession(identity.sessionId);
    expect(await deleteStackScratchCanonicalSession(identity.sessionId)).toBe(3);
    expect(fake.records.size).toBe(0);
    for (const variant of variants) expect(await restoreStfVolumeDelta(variant)).toBeNull();
  } finally { fake.restore(); }
});


test("Volume Closing delta rejects broken buffers, expires, and isolates another session", async () => {
  const fake = withScratchIndexedDb();
  try {
    const sessionCreatedAt = Date.now();
    const a = { sessionId: "volume-delta-expired", sessionCreatedAt,
      analysisKey: "same-sobel", width: 2, height: 2 };
    const b = { ...a, sessionId: "volume-delta-other" };
    const delta = new Float32Array([0.1, 0.2, 0.3, 0.4]);
    expect(validateStfVolumeDelta(delta, a)).toBe(true);
    expect(validateStfVolumeDelta(new Float32Array([0.1, NaN, 0.3, 0.4]), a)).toBe(false);
    expect(validateStfVolumeDelta(new Float32Array([0.1, -0.2, 0.3, 0.4]), a)).toBe(false);
    expect(validateStfVolumeDelta(new Float32Array([0.1, 0.2]), a)).toBe(false);
    expect(await persistStfVolumeDelta(a, new Float32Array([0, 2, 0, 0]))).toBe(false);
    const first = persistStfVolumeDelta(a, delta);
    const second = persistStfVolumeDelta(b, delta);
    evictStfVolumeDeltaSession(a.sessionId);
    expect(await restoreStfVolumeDelta(a)).toBeNull();
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    await deleteStackScratchCanonicalSession(a.sessionId);
    expect(await restoreStfVolumeDelta(a)).toBeNull();
    expect(await restoreStfVolumeDelta(b)).toEqual(delta);
    expireStfVolumeDeltaPending(sessionCreatedAt - 1);
    expect(await restoreStfVolumeDelta(b)).toEqual(delta);
    // Corrupted persisted delta must never be applied to a normalized ratio.
    fake.records.set(stfVolumeDeltaStorageKey(b), new Float32Array([0, NaN, 0, 1]).buffer);
    expect(await restoreStfVolumeDelta(b)).toBeNull();
  } finally { fake.restore(); }
});
