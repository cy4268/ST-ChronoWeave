/**
 * 浏览器本地 IndexedDB 全文索引缓存（带无 IndexedDB 环境自动内存降级）。
 *
 * 注意：IndexedDB 仅存可从原楼 100% 重建的 BM25 分词缓存，不存唯一真相；
 * 换设备或清理浏览器缓存后，引擎会在读取聊天时自动从 chat 原文瞬时重建索引，绝不丢记忆。
 */

const DB_NAME = 'chronoweave_archive_cache_v1';
const DB_VERSION = 1;
const STORE_NAME = 'chat_indexes';

const VEC_DB_NAME = 'chronoweave_vector_cache_v1';
const VEC_DB_VERSION = 1;
const VEC_STORE_NAME = 'vector_indexes';

const memoryFallback = new Map();
const memoryVectorFallback = new Map();
let dbOpenPromise = null;
let vecDbOpenPromise = null;

function hasIndexedDb() {
  return typeof globalThis.indexedDB !== 'undefined' && globalThis.indexedDB !== null;
}

function openCacheDb() {
  if (!hasIndexedDb()) return Promise.resolve(null);
  if (dbOpenPromise) return dbOpenPromise;

  dbOpenPromise = new Promise((resolve) => {
    try {
      const req = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'scopeId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbOpenPromise = null;
        resolve(null);
      };
    } catch {
      dbOpenPromise = null;
      resolve(null);
    }
  });
  return dbOpenPromise;
}

export async function loadCachedIndexSnapshot(scopeId) {
  if (!scopeId) return null;
  const db = await openCacheDb();
  if (!db) {
    return memoryFallback.get(scopeId) ?? null;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(String(scopeId));
      req.onsuccess = () => resolve(req.result?.snapshot ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveCachedIndexSnapshot(scopeId, snapshot) {
  if (!scopeId || !snapshot) return false;
  const db = await openCacheDb();
  if (!db) {
    memoryFallback.set(String(scopeId), snapshot);
    return true;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put({
        scopeId: String(scopeId),
        updatedAt: Date.now(),
        snapshot,
      });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export async function clearAllCachedIndexes() {
  memoryFallback.clear();
  const db = await openCacheDb();
  if (!db) return true;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

function openVectorCacheDb() {
  if (!hasIndexedDb()) return Promise.resolve(null);
  if (vecDbOpenPromise) return vecDbOpenPromise;

  vecDbOpenPromise = new Promise((resolve) => {
    try {
      const req = globalThis.indexedDB.open(VEC_DB_NAME, VEC_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(VEC_STORE_NAME)) {
          db.createObjectStore(VEC_STORE_NAME, { keyPath: 'scopeKey' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          vecDbOpenPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        vecDbOpenPromise = null;
        resolve(null);
      };
    } catch {
      vecDbOpenPromise = null;
      resolve(null);
    }
  });
  return vecDbOpenPromise;
}

export async function loadCachedVectorSnapshot(scopeKey) {
  if (!scopeKey) return null;
  const db = await openVectorCacheDb();
  if (!db) {
    return memoryVectorFallback.get(String(scopeKey)) ?? null;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(VEC_STORE_NAME, 'readonly');
      const req = tx.objectStore(VEC_STORE_NAME).get(String(scopeKey));
      req.onsuccess = () => resolve(req.result?.snapshot ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveCachedVectorSnapshot(scopeKey, snapshot) {
  if (!scopeKey || !snapshot) return false;
  const db = await openVectorCacheDb();
  if (!db) {
    memoryVectorFallback.set(String(scopeKey), snapshot);
    return true;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(VEC_STORE_NAME, 'readwrite');
      tx.objectStore(VEC_STORE_NAME).put({
        scopeKey: String(scopeKey),
        updatedAt: Date.now(),
        snapshot,
      });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export async function clearCachedVectorScope(scopeKey) {
  if (!scopeKey) return false;
  memoryVectorFallback.delete(String(scopeKey));
  const db = await openVectorCacheDb();
  if (!db) return true;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(VEC_STORE_NAME, 'readwrite');
      tx.objectStore(VEC_STORE_NAME).delete(String(scopeKey));
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}
