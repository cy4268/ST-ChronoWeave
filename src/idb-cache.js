/**
 * 浏览器本地 IndexedDB 全文索引缓存（带无 IndexedDB 环境自动内存降级）。
 *
 * 注意：IndexedDB 仅存可从原楼 100% 重建的 BM25 分词缓存，不存唯一真相；
 * 换设备或清理浏览器缓存后，引擎会在读取聊天时自动从 chat 原文瞬时重建索引，绝不丢记忆。
 */

const DB_NAME = 'chronoweave_archive_cache_v1';
const DB_VERSION = 1;
const STORE_NAME = 'chat_indexes';

const memoryFallback = new Map();
let dbOpenPromise = null;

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
