/* Fero Storage Engine — Persistent IndexedDB Vault + Local Folder / Picked Directory Adapter */
import {
  normalizePath, joinPath, parentPath, baseName, sanitizeName, guessMime,
} from './utils.js';
import { logger } from './logger.js';

const DB_NAME = 'fero-vault';
const DB_VERSION = 1;
const STORE_ENTRIES = 'entries';
const STORE_BLOBS = 'blobs';
const STORE_CHUNKS = 'chunks';
const STORE_META = 'meta';

const CHUNKED_THRESHOLD = 16 * 1024 * 1024; // Files > 16 MB stored in chunks automatically

export class VaultStorage {
  constructor() {
    this.db = null;
  }

  async init() {
    if (this.db) return this.db;
    this.db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_ENTRIES)) {
          const s = db.createObjectStore(STORE_ENTRIES, { keyPath: 'path' });
          s.createIndex('parent', 'parent', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          db.createObjectStore(STORE_BLOBS, { keyPath: 'path' });
        }
        if (!db.objectStoreNames.contains(STORE_CHUNKS)) {
          db.createObjectStore(STORE_CHUNKS, { keyPath: ['path', 'index'] });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    await this._seedIfFirstRun();
    logger.storage('vault', 'Vault IndexedDB ready');
    return this.db;
  }

  _tx(stores, mode = 'readonly') {
    return this.db.transaction(stores, mode);
  }

  async _getMeta(key) {
    return new Promise((resolve) => {
      const tx = this._tx([STORE_META]);
      const req = tx.objectStore(STORE_META).get(key);
      req.onsuccess = () => resolve(req.result?.value);
      req.onerror = () => resolve(undefined);
    });
  }

  async _setMeta(key, value) {
    return new Promise((resolve, reject) => {
      const tx = this._tx([STORE_META], 'readwrite');
      tx.objectStore(STORE_META).put({ key, value });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async _seedIfFirstRun() {
    const seeded = await this._getMeta('seeded');
    if (seeded) return;

    await this.mkdir('/Inbox');
    await this.mkdir('/Samples');

    const welcomeMd = [
      '# Welcome to Fero',
      '',
      'Fero is a **zero-backend**, offline-capable PWA for browsing and',
      'sharing files directly between devices.',
      '',
      '## How to Share Files',
      '1. Click **Connect** in the top bar.',
      '2. Choose **Same Device** to link two browser tabs instantly, or',
      '   **Direct QR / Code** to pair any phone, tablet, or laptop over WebRTC.',
      '3. Browse your peer\'s shared shelf, preview files, or drag-and-drop to send.',
      '',
      '## Privacy & Storage',
      '- Your Vault is stored locally in IndexedDB inside this browser.',
      '- No server ever sees your files, names, or pairing tokens.',
      '- Toggle **Dev** (or press `Ctrl/Cmd+Shift+D`) to inspect live WebRTC',
      '  metrics, protocol logs, chunk tuning, and browser capabilities.',
      '',
    ].join('\n');

    await this.putFile(
      '/Samples/Welcome.md',
      new Blob([welcomeMd], { type: 'text/markdown;charset=utf-8' })
    );

    const sampleJson = JSON.stringify({
      app: 'Fero',
      mode: 'serverless-p2p',
      protocol: 'binary-framed-v1',
      features: ['offline-pwa', 'remote-browse', 'chunked-transfer', 'sha256-verify', 'zip-export', 'developer-mode'],
      chunkDefaults: { sizeBytes: 65536, highWaterMark: 1048576 },
    }, null, 2);

    await this.putFile(
      '/Samples/fero-config.json',
      new Blob([sampleJson], { type: 'application/json;charset=utf-8' })
    );

    const sampleCsv = [
      'Device,Transport,Direct LAN,Mobile Ready',
      'Laptop Chrome,WebRTC / FS Access,Yes,Yes',
      'iPhone Safari,WebRTC / Vault,Yes,Yes',
      'Android Chrome,WebRTC / Share Target,Yes,Yes',
      'Desktop Firefox,WebRTC / Vault,Yes,Yes',
    ].join('\n');

    await this.putFile(
      '/Samples/compatibility.csv',
      new Blob([sampleCsv], { type: 'text/csv;charset=utf-8' })
    );

    await this._setMeta('seeded', true);
    logger.storage('vault', 'Seeded initial sample folder');
  }

  async ensureParents(fullPath) {
    const norm = normalizePath(fullPath);
    const parts = norm.split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur += '/' + parts[i];
      await this.mkdir(cur);
    }
  }

  async mkdir(dirPath) {
    const norm = normalizePath(dirPath);
    if (norm === '/') return { path: '/', parent: null, name: '/', isDir: true, size: 0, lastModified: Date.now() };
    const existing = await this.stat(norm);
    if (existing) return existing;
    await this.ensureParents(norm);
    const entry = {
      path: norm,
      parent: parentPath(norm),
      name: baseName(norm),
      isDir: true,
      size: 0,
      mime: 'inode/directory',
      lastModified: Date.now(),
      sha256: null,
      chunked: false,
      chunkCount: 0,
    };
    await new Promise((resolve, reject) => {
      const tx = this._tx([STORE_ENTRIES], 'readwrite');
      tx.objectStore(STORE_ENTRIES).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    logger.storage('vault', `mkdir ${norm}`);
    return entry;
  }

  async stat(targetPath) {
    const norm = normalizePath(targetPath);
    if (norm === '/') return { path: '/', parent: null, name: '/', isDir: true, size: 0, lastModified: Date.now() };
    return new Promise((resolve, reject) => {
      const tx = this._tx([STORE_ENTRIES]);
      const req = tx.objectStore(STORE_ENTRIES).get(norm);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async listDir(dirPath = '/') {
    const norm = normalizePath(dirPath);
    return new Promise((resolve, reject) => {
      const tx = this._tx([STORE_ENTRIES]);
      const idx = tx.objectStore(STORE_ENTRIES).index('parent');
      const req = idx.getAll(norm);
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async uniquePath(desiredPath) {
    const norm = normalizePath(desiredPath);
    const exists = await this.stat(norm);
    if (!exists) return norm;
    const parent = parentPath(norm);
    const name = baseName(norm);
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    for (let i = 1; i < 999; i++) {
      const cand = joinPath(parent, `${stem} (${i})${ext}`);
      if (!(await this.stat(cand))) return cand;
    }
    return joinPath(parent, `${stem}-${Date.now()}${ext}`);
  }

  async putFile(targetPath, blob, meta = {}) {
    const norm = normalizePath(targetPath);
    await this.ensureParents(norm);
    // Clean any old chunks/blob if overwriting
    await this._deleteDataOnly(norm);

    const mime = meta.mime || blob.type || guessMime(baseName(norm));
    const chunked = blob.size > CHUNKED_THRESHOLD;
    let chunkCount = 0;

    if (chunked) {
      const chunkSize = 4 * 1024 * 1024;
      for (let off = 0; off < blob.size; off += chunkSize) {
        const part = blob.slice(off, Math.min(off + chunkSize, blob.size));
        await new Promise((resolve, reject) => {
          const tx = this._tx([STORE_CHUNKS], 'readwrite');
          tx.objectStore(STORE_CHUNKS).put({ path: norm, index: chunkCount, blob: part, size: part.size });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        chunkCount++;
      }
    } else {
      await new Promise((resolve, reject) => {
        const tx = this._tx([STORE_BLOBS], 'readwrite');
        tx.objectStore(STORE_BLOBS).put({ path: norm, blob });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }

    const entry = {
      path: norm,
      parent: parentPath(norm),
      name: baseName(norm),
      isDir: false,
      size: blob.size,
      mime,
      lastModified: meta.lastModified || blob.lastModified || Date.now(),
      sha256: meta.sha256 || null,
      chunked,
      chunkCount,
    };

    await new Promise((resolve, reject) => {
      const tx = this._tx([STORE_ENTRIES], 'readwrite');
      tx.objectStore(STORE_ENTRIES).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    logger.storage('vault', `putFile ${norm}`, { size: entry.size, chunked, chunkCount });
    return entry;
  }

  async beginChunkedWrite(targetPath, meta = {}) {
    const norm = await this.uniquePath(normalizePath(targetPath));
    await this.ensureParents(norm);
    return { path: norm, chunksWritten: 0, bytesWritten: 0, mime: meta.mime || guessMime(baseName(norm)), lastModified: meta.lastModified || Date.now() };
  }

  async writeChunk(path, index, bytes) {
    const part = bytes instanceof Blob ? bytes : new Blob([bytes]);
    await new Promise((resolve, reject) => {
      const tx = this._tx([STORE_CHUNKS], 'readwrite');
      tx.objectStore(STORE_CHUNKS).put({ path, index, blob: part, size: part.size });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async finalizeChunkedWrite(path, meta) {
    const norm = normalizePath(path);
    const entry = {
      path: norm,
      parent: parentPath(norm),
      name: baseName(norm),
      isDir: false,
      size: meta.size,
      mime: meta.mime || guessMime(baseName(norm)),
      lastModified: meta.lastModified || Date.now(),
      sha256: meta.sha256 || null,
      chunked: true,
      chunkCount: meta.chunkCount,
    };
    await new Promise((resolve, reject) => {
      const tx = this._tx([STORE_ENTRIES], 'readwrite');
      tx.objectStore(STORE_ENTRIES).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    logger.storage('vault', `finalize ${norm}`, { size: entry.size, chunkCount: entry.chunkCount });
    return entry;
  }

  async abortChunkedWrite(path) {
    await this._deleteDataOnly(normalizePath(path));
  }

  async getFileBlob(targetPath) {
    const norm = normalizePath(targetPath);
    const entry = await this.stat(norm);
    if (!entry || entry.isDir) return null;

    if (!entry.chunked) {
      return new Promise((resolve, reject) => {
        const tx = this._tx([STORE_BLOBS]);
        const req = tx.objectStore(STORE_BLOBS).get(norm);
        req.onsuccess = () => resolve(req.result?.blob || null);
        req.onerror = () => reject(req.error);
      });
    }

    // Reassemble chunked blob
    const parts = await this._getChunksFor(norm);
    parts.sort((a, b) => a.index - b.index);
    return new Blob(parts.map((p) => p.blob), { type: entry.mime || 'application/octet-stream' });
  }

  async readFileSlice(targetPath, start, end) {
    const norm = normalizePath(targetPath);
    const entry = await this.stat(norm);
    if (!entry || entry.isDir) return null;

    if (!entry.chunked) {
      const blob = await this.getFileBlob(norm);
      if (!blob) return null;
      return new Uint8Array(await blob.slice(start, end).arrayBuffer());
    }

    // Slice cleanly across stored chunks without loading the whole file
    const parts = await this._getChunksFor(norm);
    parts.sort((a, b) => a.index - b.index);
    const out = new Uint8Array(Math.max(0, Math.min(end, entry.size) - start));
    let cursor = 0;
    let outOff = 0;
    for (const part of parts) {
      const pEnd = cursor + part.size;
      if (pEnd <= start) {
        cursor = pEnd;
        continue;
      }
      if (cursor >= end) break;
      const s = Math.max(0, start - cursor);
      const e = Math.min(part.size, end - cursor);
      const buf = new Uint8Array(await part.blob.slice(s, e).arrayBuffer());
      out.set(buf, outOff);
      outOff += buf.length;
      cursor = pEnd;
    }
    return out.subarray(0, outOff);
  }

  async _getChunksFor(normPath) {
    return new Promise((resolve, reject) => {
      const tx = this._tx([STORE_CHUNKS]);
      const range = IDBKeyRange.bound([normPath, 0], [normPath, Number.MAX_SAFE_INTEGER]);
      const req = tx.objectStore(STORE_CHUNKS).getAll(range);
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async _deleteDataOnly(normPath) {
    await new Promise((resolve) => {
      const tx = this._tx([STORE_BLOBS, STORE_CHUNKS], 'readwrite');
      tx.objectStore(STORE_BLOBS).delete(normPath);
      const range = IDBKeyRange.bound([normPath, 0], [normPath, Number.MAX_SAFE_INTEGER]);
      tx.objectStore(STORE_CHUNKS).delete(range);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  async delete(targetPath) {
    const norm = normalizePath(targetPath);
    if (norm === '/') return;
    const entry = await this.stat(norm);
    if (!entry) return;

    const toRemove = [norm];
    if (entry.isDir) {
      const all = await this.listAllEntries();
      const prefix = norm + '/';
      for (const e of all) {
        if (e.path.startsWith(prefix)) toRemove.push(e.path);
      }
    }

    for (const p of toRemove) {
      await this._deleteDataOnly(p);
    }
    await new Promise((resolve, reject) => {
      const tx = this._tx([STORE_ENTRIES], 'readwrite');
      const store = tx.objectStore(STORE_ENTRIES);
      for (const p of toRemove) store.delete(p);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    logger.storage('vault', `delete ${norm}`, { removedCount: toRemove.length });
  }

  async rename(oldPath, newName) {
    const norm = normalizePath(oldPath);
    if (norm === '/') throw new Error('Cannot rename root.');
    const entry = await this.stat(norm);
    if (!entry) throw new Error('Entry not found.');
    const clean = sanitizeName(newName);
    const dest = joinPath(parentPath(norm), clean);
    if (dest === norm) return entry;
    if (await this.stat(dest)) throw new Error(`"${clean}" already exists.`);

    const all = await this.listAllEntries();
    const targets = entry.isDir
      ? all.filter((e) => e.path === norm || e.path.startsWith(norm + '/'))
      : [entry];

    for (const item of targets) {
      const mapped = item.path === norm ? dest : dest + item.path.slice(norm.length);
      if (!item.isDir) {
        if (item.chunked) {
          const chunks = await this._getChunksFor(item.path);
          await new Promise((resolve, reject) => {
            const tx = this._tx([STORE_CHUNKS], 'readwrite');
            const s = tx.objectStore(STORE_CHUNKS);
            for (const c of chunks) {
              s.put({ ...c, path: mapped });
              s.delete([item.path, c.index]);
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
        } else {
          const blob = await this.getFileBlob(item.path);
          if (blob) {
            await new Promise((resolve, reject) => {
              const tx = this._tx([STORE_BLOBS], 'readwrite');
              const s = tx.objectStore(STORE_BLOBS);
              s.put({ path: mapped, blob });
              s.delete(item.path);
              tx.oncomplete = () => resolve();
              tx.onerror = () => reject(tx.error);
            });
          }
        }
      }
      await new Promise((resolve, reject) => {
        const tx = this._tx([STORE_ENTRIES], 'readwrite');
        const s = tx.objectStore(STORE_ENTRIES);
        s.delete(item.path);
        s.put({
          ...item,
          path: mapped,
          parent: parentPath(mapped),
          name: baseName(mapped),
          lastModified: Date.now(),
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }
    logger.storage('vault', `rename ${norm} -> ${dest}`);
    return this.stat(dest);
  }

  async listAllEntries() {
    return new Promise((resolve, reject) => {
      const tx = this._tx([STORE_ENTRIES]);
      const req = tx.objectStore(STORE_ENTRIES).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async walkRecursive(rootPath) {
    const norm = normalizePath(rootPath);
    const entry = await this.stat(norm);
    if (!entry) return [];
    if (!entry.isDir) return [entry];
    const all = await this.listAllEntries();
    const prefix = norm === '/' ? '/' : norm + '/';
    return all
      .filter((e) => e.path === norm || e.path.startsWith(prefix))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  async getStats() {
    const entries = await this.listAllEntries();
    let totalBytes = 0;
    let fileCount = 0;
    let dirCount = 0;
    for (const e of entries) {
      if (e.isDir) dirCount++;
      else {
        fileCount++;
        totalBytes += e.size || 0;
      }
    }
    let chunkRecords = 0;
    let blobRecords = 0;
    try {
      blobRecords = await this._countStore(STORE_BLOBS);
      chunkRecords = await this._countStore(STORE_CHUNKS);
    } catch { /* noop */ }
    const estimate = (navigator.storage && navigator.storage.estimate)
      ? await navigator.storage.estimate().catch(() => null)
      : null;
    return { totalBytes, fileCount, dirCount, blobRecords, chunkRecords, estimate };
  }

  _countStore(name) {
    return new Promise((resolve) => {
      const tx = this._tx([name]);
      const req = tx.objectStore(name).count();
      req.onsuccess = () => resolve(req.result || 0);
      req.onerror = () => resolve(0);
    });
  }

  async purgeOrphans() {
    const entries = await this.listAllEntries();
    const validFiles = new Set(entries.filter((e) => !e.isDir).map((e) => e.path));
    let removed = 0;

    const blobKeys = await new Promise((resolve) => {
      const tx = this._tx([STORE_BLOBS]);
      const req = tx.objectStore(STORE_BLOBS).getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    for (const k of blobKeys) {
      if (!validFiles.has(k)) {
        await new Promise((res) => {
          const tx = this._tx([STORE_BLOBS], 'readwrite');
          tx.objectStore(STORE_BLOBS).delete(k);
          tx.oncomplete = () => res();
        });
        removed++;
      }
    }

    const chunkKeys = await new Promise((resolve) => {
      const tx = this._tx([STORE_CHUNKS]);
      const req = tx.objectStore(STORE_CHUNKS).getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    for (const k of chunkKeys) {
      if (Array.isArray(k) && !validFiles.has(k[0])) {
        await new Promise((res) => {
          const tx = this._tx([STORE_CHUNKS], 'readwrite');
          tx.objectStore(STORE_CHUNKS).delete(k);
          tx.oncomplete = () => res();
        });
        removed++;
      }
    }
    logger.storage('vault', `purgeOrphans removed ${removed}`);
    return removed;
  }

  async clearAll() {
    await new Promise((resolve, reject) => {
      const tx = this._tx([STORE_ENTRIES, STORE_BLOBS, STORE_CHUNKS], 'readwrite');
      tx.objectStore(STORE_ENTRIES).clear();
      tx.objectStore(STORE_BLOBS).clear();
      tx.objectStore(STORE_CHUNKS).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    logger.storage('vault', 'Vault cleared');
  }
}

/* Local Folder Adapter — File System Access API + Cross-Browser Input Fallback */
export class LocalFolderAdapter {
  constructor() {
    this.mode = null; // 'fsa' | 'imported' | null
    this.rootName = '';
    this.rootHandle = null;
    this.writable = false;
    // For 'imported' mode (Safari / Firefox / iOS fallback)
    this.importedFiles = new Map(); // path -> File
    this.importedDirs = new Set(['/']);
  }

  get isOpen() {
    return this.mode !== null;
  }

  get supportsNativePicker() {
    return typeof window.showDirectoryPicker === 'function';
  }

  async openNative() {
    if (!this.supportsNativePicker) {
      throw new Error('Folder Access API not available on this browser.');
    }
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' }).catch(async (err) => {
      if (err && err.name === 'AbortError') throw err;
      return window.showDirectoryPicker({ mode: 'read' });
    });
    this.mode = 'fsa';
    this.rootHandle = handle;
    this.rootName = handle.name || 'Local Folder';
    this.writable = true;
    try {
      const q = await handle.queryPermission?.({ mode: 'readwrite' });
      this.writable = q === 'granted';
    } catch {
      this.writable = false;
    }
    this.importedFiles.clear();
    this.importedDirs = new Set(['/']);
    logger.storage('fs', `Opened local folder "${this.rootName}"`, { writable: this.writable });
    return this.rootName;
  }

  openFromFileList(fileList) {
    this.mode = 'imported';
    this.rootHandle = null;
    this.writable = false;
    this.importedFiles.clear();
    this.importedDirs = new Set(['/']);

    let detectedRoot = 'Picked Folder';
    const arr = Array.from(fileList || []);
    if (arr.length > 0 && arr[0].webkitRelativePath) {
      detectedRoot = arr[0].webkitRelativePath.split('/')[0] || detectedRoot;
    }
    this.rootName = detectedRoot;

    for (const file of arr) {
      const rel = file.webkitRelativePath || file.name;
      const segs = rel.split('/').filter(Boolean);
      const inner = segs.length > 1 ? segs.slice(1) : segs;
      let cur = '';
      for (let i = 0; i < inner.length - 1; i++) {
        cur += '/' + sanitizeName(inner[i]);
        this.importedDirs.add(cur);
      }
      const filePath = (cur || '') + '/' + sanitizeName(inner[inner.length - 1]);
      this.importedFiles.set(filePath, file);
    }
    logger.storage('fs', `Imported folder "${this.rootName}"`, { files: this.importedFiles.size });
    return this.rootName;
  }

  close() {
    this.mode = null;
    this.rootName = '';
    this.rootHandle = null;
    this.importedFiles.clear();
    this.importedDirs = new Set(['/']);
  }

  async _getDirHandle(dirPath, create = false) {
    const norm = normalizePath(dirPath);
    let handle = this.rootHandle;
    if (norm === '/') return handle;
    for (const seg of norm.slice(1).split('/')) {
      handle = await handle.getDirectoryHandle(seg, { create });
    }
    return handle;
  }

  async listDir(dirPath = '/') {
    const norm = normalizePath(dirPath);
    if (!this.isOpen) return [];

    if (this.mode === 'fsa') {
      const dir = await this._getDirHandle(norm);
      const out = [];
      for await (const [name, handle] of dir.entries()) {
        const full = joinPath(norm, name);
        if (handle.kind === 'directory') {
          out.push({ path: full, parent: norm, name, isDir: true, size: 0, mime: 'inode/directory', lastModified: 0 });
        } else {
          try {
            const file = await handle.getFile();
            out.push({
              path: full,
              parent: norm,
              name,
              isDir: false,
              size: file.size,
              mime: file.type || guessMime(name),
              lastModified: file.lastModified || 0,
            });
          } catch {
            out.push({ path: full, parent: norm, name, isDir: false, size: 0, mime: guessMime(name), lastModified: 0 });
          }
        }
      }
      return out;
    }

    // Imported mode
    const out = [];
    const seenDirs = new Set();
    for (const d of this.importedDirs) {
      if (d === '/') continue;
      if (parentPath(d) === norm && !seenDirs.has(d)) {
        seenDirs.add(d);
        out.push({ path: d, parent: norm, name: baseName(d), isDir: true, size: 0, mime: 'inode/directory', lastModified: 0 });
      }
    }
    for (const [p, file] of this.importedFiles.entries()) {
      if (parentPath(p) === norm) {
        out.push({
          path: p,
          parent: norm,
          name: baseName(p),
          isDir: false,
          size: file.size,
          mime: file.type || guessMime(file.name),
          lastModified: file.lastModified || 0,
        });
      }
    }
    return out;
  }

  async stat(targetPath) {
    const norm = normalizePath(targetPath);
    if (norm === '/') return { path: '/', parent: null, name: this.rootName || '/', isDir: true, size: 0, lastModified: 0 };
    const entries = await this.listDir(parentPath(norm));
    return entries.find((e) => e.path === norm) || null;
  }

  async getFileBlob(targetPath) {
    const norm = normalizePath(targetPath);
    if (this.mode === 'fsa') {
      const dir = await this._getDirHandle(parentPath(norm));
      const fh = await dir.getFileHandle(baseName(norm));
      return fh.getFile();
    }
    return this.importedFiles.get(norm) || null;
  }

  async readFileSlice(targetPath, start, end) {
    const file = await this.getFileBlob(targetPath);
    if (!file) return null;
    return new Uint8Array(await file.slice(start, end).arrayBuffer());
  }

  async walkRecursive(rootPath) {
    const norm = normalizePath(rootPath);
    const out = [];
    const entry = await this.stat(norm);
    if (!entry) return out;
    out.push(entry);
    if (!entry.isDir) return out;

    const visit = async (dirP) => {
      const items = await this.listDir(dirP);
      items.sort((a, b) => a.name.localeCompare(b.name));
      for (const item of items) {
        out.push(item);
        if (item.isDir) await visit(item.path);
      }
    };
    await visit(norm);
    return out;
  }

  async mkdir(dirPath) {
    if (this.mode !== 'fsa') throw new Error('Picked folder is read-only. Switch to Vault or use Open Folder in Chrome/Edge.');
    await this._getDirHandle(dirPath, true);
  }

  async putFile(targetPath, blob) {
    if (this.mode !== 'fsa') throw new Error('Picked folder is read-only.');
    const norm = normalizePath(targetPath);
    const dir = await this._getDirHandle(parentPath(norm), true);
    const fh = await dir.getFileHandle(baseName(norm), { create: true });
    const w = await fh.createWritable();
    await w.write(blob);
    await w.close();
  }

  async delete(targetPath) {
    if (this.mode !== 'fsa') throw new Error('Picked folder is read-only.');
    const norm = normalizePath(targetPath);
    const dir = await this._getDirHandle(parentPath(norm));
    await dir.removeEntry(baseName(norm), { recursive: true });
  }
}

/* Drain files received via Android/Desktop PWA Share Target (stored by sw.js) */
export async function drainShareTargetInbox() {
  const SHARE_DB_NAME = 'fero-share-inbox';
  const SHARE_STORE = 'pending';
  return new Promise((resolve) => {
    const openReq = indexedDB.open(SHARE_DB_NAME, 1);
    openReq.onupgradeneeded = () => {
      const db = openReq.result;
      if (!db.objectStoreNames.contains(SHARE_STORE)) {
        db.createObjectStore(SHARE_STORE, { keyPath: 'id', autoIncrement: true });
      }
    };
    openReq.onerror = () => resolve([]);
    openReq.onsuccess = () => {
      const db = openReq.result;
      if (!db.objectStoreNames.contains(SHARE_STORE)) {
        db.close();
        resolve([]);
        return;
      }
      const tx = db.transaction(SHARE_STORE, 'readwrite');
      const store = tx.objectStore(SHARE_STORE);
      const getReq = store.getAll();
      getReq.onsuccess = () => {
        const items = getReq.result || [];
        if (items.length) store.clear();
        tx.oncomplete = () => { db.close(); resolve(items); };
      };
      getReq.onerror = () => { db.close(); resolve([]); };
    };
  });
}
