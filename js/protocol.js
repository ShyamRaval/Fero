/* Fero Binary-Framed Multiplexed RPC & Chunked File Transfer Protocol */
import {
  uid, joinPath, normalizePath, sanitizeName, guessMime,
  IncrementalSha256, sha256Hex,
} from './utils.js';
import { logger } from './logger.js';

const FRAME_JSON = 0x01;
const FRAME_CHUNK = 0x02;
const FRAME_BENCH = 0x03;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function hashId32(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function encodeJsonFrame(obj) {
  const body = textEncoder.encode(JSON.stringify(obj));
  const out = new Uint8Array(1 + body.length);
  out[0] = FRAME_JSON;
  out.set(body, 1);
  return out;
}

function encodeChunkFrame(idHash, chunkIndex, offset, payload) {
  const out = new Uint8Array(17 + payload.byteLength);
  const view = new DataView(out.buffer);
  out[0] = FRAME_CHUNK;
  view.setUint32(1, idHash >>> 0, false);
  view.setUint32(5, chunkIndex >>> 0, false);
  const hi = Math.floor(offset / 0x100000000);
  const lo = offset >>> 0;
  view.setUint32(9, hi, false);
  view.setUint32(13, lo, false);
  out.set(payload, 17);
  return out;
}

export class PeerProtocol {
  constructor(transport, { getLocalSource, vault, getSettings, onEvent }) {
    this.transport = transport;
    this.getLocalSource = getLocalSource; // () => ({ adapter, label, writable })
    this.vault = vault;
    this.getSettings = getSettings;       // () => ({ deviceId, deviceName, perms, tuning })
    this.onEvent = onEvent;               // (eventName, payload)

    this.remoteInfo = null; // { deviceId, deviceName, perms, protocol }
    this.pendingRpcs = new Map(); // reqId -> { resolve, reject, timer }

    // Transfers state: id -> TransferRecord
    this.transfers = new Map();
    this._recvByHash = new Map(); // idHash -> transferId
    this._activeSendJobs = new Map(); // transferId -> { paused, canceled, resolveResume }
    this._lastEmitTs = 0;

    // Synthetic benchmark state
    this._benchState = null;

    this.transport.on('open', () => this._onTransportOpen());
    this.transport.on('close', () => this._onTransportClose());
    this.transport.on('frame', (u8) => this._onFrame(u8));
  }

  _sendJson(obj) {
    if (!this.transport.isOpen) throw new Error('Peer is not connected.');
    this.transport.sendBytes(encodeJsonFrame(obj));
  }

  _emitTransfers(force = false) {
    const now = Date.now();
    if (!force && now - this._lastEmitTs < 85) return;
    this._lastEmitTs = now;
    this.onEvent('transfers', this.getTransfersList());
  }

  getTransfersList() {
    return Array.from(this.transfers.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  _onTransportOpen() {
    const s = this.getSettings();
    this._sendJson({
      op: 'HELLO',
      protocol: 'fero/1',
      deviceId: s.deviceId,
      deviceName: s.deviceName,
      perms: { ...s.perms },
    });
    logger.proto('proto', 'Sent HELLO handshake', { perms: s.perms });
  }

  _onTransportClose() {
    this.remoteInfo = null;
    for (const [id, p] of this.pendingRpcs.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error('Connection closed.'));
      this.pendingRpcs.delete(id);
    }
    if (this._benchState) {
      clearTimeout(this._benchState.timer);
      this._benchState.reject?.(new Error('Connection closed.'));
      this._benchState = null;
    }
    this._benchRecv = null;
    // Mark in-flight transfers paused/failed safely
    let changed = false;
    for (const t of this.transfers.values()) {
      if (t.status === 'active' || t.status === 'queued') {
        t.status = 'failed';
        t.error = 'Peer disconnected';
        changed = true;
      }
    }
    if (changed) this._emitTransfers(true);
    this.onEvent('peer-info', null);
  }

  _onFrame(u8) {
    if (!u8 || u8.byteLength === 0) return;
    const type = u8[0];
    if (type === FRAME_JSON) {
      let msg;
      try {
        msg = JSON.parse(textDecoder.decode(u8.subarray(1)));
      } catch (err) {
        logger.error('proto', 'Malformed JSON frame', err);
        return;
      }
      this._handleJsonMsg(msg);
      return;
    }
    if (type === FRAME_CHUNK && u8.byteLength >= 17) {
      const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      const idHash = view.getUint32(1, false);
      const chunkIndex = view.getUint32(5, false);
      const hi = view.getUint32(9, false);
      const lo = view.getUint32(13, false);
      const offset = hi * 0x100000000 + lo;
      const payload = u8.subarray(17);
      this._handleIncomingChunk(idHash, chunkIndex, offset, payload);
      return;
    }
    if (type === FRAME_BENCH) {
      if (this._benchRecv) {
        this._benchRecv.bytes += u8.byteLength - 1;
      }
    }
  }

  async _handleJsonMsg(msg) {
    const op = msg.op;

    if (op === 'HELLO') {
      this.remoteInfo = {
        protocol: msg.protocol || 'fero/1',
        deviceId: msg.deviceId || '',
        deviceName: String(msg.deviceName || 'Peer Device'),
        perms: msg.perms || { browse: true, upload: true, delete: false },
      };
      this.transport.remotePeerName = this.remoteInfo.deviceName;
      logger.proto('proto', `Peer HELLO from "${this.remoteInfo.deviceName}"`, { perms: this.remoteInfo.perms });
      this.onEvent('peer-info', this.remoteInfo);
      return;
    }

    if (op === 'PERMS_UPDATE') {
      if (this.remoteInfo) {
        this.remoteInfo.perms = msg.perms || this.remoteInfo.perms;
        this.onEvent('peer-info', this.remoteInfo);
      }
      return;
    }

    if (op === 'LOCAL_CHANGED') {
      this.onEvent('remote-changed', msg.path || '/');
      return;
    }

    /* RPC Responses */
    if (op === 'RPC_RES' && msg.reqId) {
      const pending = this.pendingRpcs.get(msg.reqId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(msg.reqId);
      if (msg.ok) pending.resolve(msg.data);
      else pending.reject(new Error(msg.error || 'Remote error'));
      return;
    }

    /* RPC Requests */
    if (op === 'RPC_REQ' && msg.reqId) {
      await this._handleRpcRequest(msg);
      return;
    }

    /* Transfer Control Frames */
    if (op === 'XFER_INIT') { await this._handleXferInit(msg); return; }
    if (op === 'XFER_ACCEPT') { this._handleXferAccept(msg); return; }
    if (op === 'XFER_REJECT') { this._handleXferReject(msg); return; }
    if (op === 'XFER_DONE') { await this._handleXferDone(msg); return; }
    if (op === 'XFER_VERIFIED') { this._handleXferVerified(msg); return; }
    if (op === 'XFER_PAUSE') { this._handleXferPause(msg); return; }
    if (op === 'XFER_RESUME') { this._handleXferResume(msg); return; }
    if (op === 'XFER_CANCEL') { await this._handleXferCancel(msg); return; }

    /* Benchmark Frames */
    if (op === 'BENCH_START') {
      this._benchRecv = { id: msg.id, expected: msg.bytes, bytes: 0, start: performance.now() };
      logger.proto('proto', `Benchmark rx started (${msg.bytes} B)`);
      return;
    }
    if (op === 'BENCH_END') {
      const b = this._benchRecv;
      if (b && b.id === msg.id) {
        const ms = Math.max(1, performance.now() - b.start);
        const mbps = (b.bytes / (1024 * 1024)) / (ms / 1000);
        this._sendJson({ op: 'BENCH_RESULT', id: msg.id, bytes: b.bytes, ms: +ms.toFixed(1), mbs: +mbps.toFixed(2) });
        this._benchRecv = null;
      }
      return;
    }
    if (op === 'BENCH_RESULT') {
      if (this._benchState && this._benchState.id === msg.id) {
        this._benchState.resolve(msg);
        this._benchState = null;
      }
    }
  }

  broadcastPermsUpdate() {
    if (!this.transport.isOpen) return;
    const s = this.getSettings();
    this._sendJson({ op: 'PERMS_UPDATE', perms: { ...s.perms } });
  }

  notifyLocalChanged(path = '/') {
    if (!this.transport.isOpen) return;
    try { this._sendJson({ op: 'LOCAL_CHANGED', path }); } catch { /* noop */ }
  }

  /* RPC Helper */
  callRpc(action, params = {}, timeoutMs = 15000) {
    if (!this.transport.isOpen) return Promise.reject(new Error('No peer connected.'));
    const reqId = uid('rpc');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(reqId);
        reject(new Error(`RPC timeout: ${action}`));
      }, timeoutMs);
      this.pendingRpcs.set(reqId, { resolve, reject, timer });
      this._sendJson({ op: 'RPC_REQ', reqId, action, params });
    });
  }

  async _handleRpcRequest(msg) {
    const { reqId, action, params = {} } = msg;
    const s = this.getSettings();
    const { adapter, label } = this.getLocalSource();
    const replyOk = (data) => this._sendJson({ op: 'RPC_RES', reqId, ok: true, data });
    const replyErr = (error) => this._sendJson({ op: 'RPC_RES', reqId, ok: false, error: String(error?.message || error) });

    try {
      if (action === 'PING') {
        replyOk({ ts: Date.now(), echo: params.ts, deviceName: s.deviceName });
        return;
      }

      if (action === 'LIST_DIR') {
        if (!s.perms.browse) return replyErr('Peer has disabled folder browsing.');
        const path = normalizePath(params.path || '/');
        const entries = await adapter.listDir(path);
        replyOk({ path, entries, sourceLabel: label, perms: { ...s.perms } });
        return;
      }

      if (action === 'WALK_DIR') {
        if (!s.perms.browse) return replyErr('Peer has disabled folder browsing.');
        const path = normalizePath(params.path || '/');
        const entries = await adapter.walkRecursive(path);
        replyOk({ root: path, entries });
        return;
      }

      if (action === 'PREVIEW_SLICE') {
        if (!s.perms.browse) return replyErr('Peer has disabled browsing.');
        const path = normalizePath(params.path || '/');
        const maxBytes = Math.min(2 * 1024 * 1024, Math.max(1024, Number(params.maxBytes) || 524288));
        const stat = await adapter.stat(path);
        if (!stat || stat.isDir) return replyErr('File not found.');
        const slice = await adapter.readFileSlice(path, 0, Math.min(stat.size, maxBytes));
        if (!slice) return replyErr('Unable to read file.');
        // Convert small preview to base64 over JSON RPC (keeps transfer queue uncluttered)
        let bin = '';
        const step = 0x8000;
        for (let i = 0; i < slice.length; i += step) {
          bin += String.fromCharCode(...slice.subarray(i, i + step));
        }
        replyOk({
          stat,
          truncated: stat.size > slice.length,
          b64: btoa(bin),
        });
        return;
      }

      if (action === 'MKDIR') {
        if (!s.perms.upload) return replyErr('Peer shelf is read-only.');
        if (adapter !== this.vault) return replyErr('Peer is sharing a local folder (switch peer to Vault to create folders).');
        const target = joinPath(params.parent || '/', sanitizeName(params.name));
        await this.vault.mkdir(target);
        this.onEvent('local-changed', target);
        replyOk({ path: target });
        return;
      }

      if (action === 'DELETE') {
        if (!s.perms.delete) return replyErr('Peer has disabled remote deletion.');
        if (adapter !== this.vault) return replyErr('Remote deletion is only allowed inside Vault.');
        const target = normalizePath(params.path || '/');
        await this.vault.delete(target);
        this.onEvent('local-changed', target);
        replyOk({ deleted: target });
        return;
      }

      if (action === 'RENAME') {
        if (!s.perms.delete) return replyErr('Peer has disabled remote renaming.');
        if (adapter !== this.vault) return replyErr('Remote rename is only allowed inside Vault.');
        const entry = await this.vault.rename(params.path, params.newName);
        this.onEvent('local-changed', entry.path);
        replyOk({ entry });
        return;
      }

      if (action === 'PULL_REQUEST') {
        if (!s.perms.browse) return replyErr('Peer has disabled browsing.');
        const remotePath = normalizePath(params.path);
        const stat = await adapter.stat(remotePath);
        if (!stat || stat.isDir) return replyErr('File not found on peer.');
        const blob = await adapter.getFileBlob(remotePath);
        if (!blob) return replyErr('Could not read file blob.');
        // Start sending file back asynchronously to requester
        replyOk({ accepted: true, name: stat.name, size: stat.size });
        this.sendBlobToPeer(blob, {
          name: stat.name,
          mime: stat.mime || guessMime(stat.name),
          lastModified: stat.lastModified || Date.now(),
          targetDir: params.targetDir || '/Inbox',
          relativePath: params.relativePath || null,
          saveAsDownload: Boolean(params.saveAsDownload),
        }).catch((err) => logger.error('xfer', 'Pull send failed', err));
        return;
      }

      replyErr(`Unknown action: ${action}`);
    } catch (err) {
      replyErr(err);
    }
  }

  /* High-Level Remote Explorer Convenience Methods */
  listRemote(path = '/') { return this.callRpc('LIST_DIR', { path }); }
  walkRemote(path = '/') { return this.callRpc('WALK_DIR', { path }); }
  mkdirRemote(parent, name) { return this.callRpc('MKDIR', { parent, name }); }
  deleteRemote(path) { return this.callRpc('DELETE', { path }); }
  renameRemote(path, newName) { return this.callRpc('RENAME', { path, newName }); }
  ping() {
    const start = performance.now();
    return this.callRpc('PING', { ts: Date.now() }).then((res) => ({
      ...res,
      rttMs: +(performance.now() - start).toFixed(1),
    }));
  }

  async fetchRemotePreview(path, maxBytes = 524288) {
    const res = await this.callRpc('PREVIEW_SLICE', { path, maxBytes });
    const bin = atob(res.b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { stat: res.stat, truncated: res.truncated, bytes };
  }

  requestPullFile(remotePath, opts = {}) {
    return this.callRpc('PULL_REQUEST', {
      path: remotePath,
      targetDir: opts.targetDir || '/Inbox',
      relativePath: opts.relativePath || null,
      saveAsDownload: Boolean(opts.saveAsDownload),
    });
  }

  /* Sending Files to Peer */
  async sendBlobToPeer(blob, opts = {}) {
    if (!this.transport.isOpen) throw new Error('Connect a peer first.');
    const s = this.getSettings();
    const tuning = s.tuning || {};
    const chunkSize = Number(tuning.chunkSize) || 65536;
    const highWaterMark = Number(tuning.highWaterMark) || 1048576;
    const verifyHash = tuning.verifyHash !== false;
    const id = uid('tx');
    const idHash = hashId32(id);
    const name = sanitizeName(opts.name || blob.name || 'file');
    const mime = opts.mime || blob.type || guessMime(name);
    const size = blob.size;

    const record = {
      id,
      idHash,
      dir: 'up',
      name,
      mime,
      size,
      transferred: 0,
      chunkSize,
      chunksDone: 0,
      chunksTotal: Math.max(1, Math.ceil(size / chunkSize)),
      status: 'queued', // queued | active | paused | done | failed | canceled
      speedBps: 0,
      etaSec: null,
      sha256: null,
      verified: false,
      error: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      targetDir: opts.targetDir || '/Inbox',
      saveAsDownload: Boolean(opts.saveAsDownload),
    };
    this.transfers.set(id, record);
    this._emitTransfers(true);

    const job = {
      paused: false,
      canceled: false,
      accepted: false,
      acceptResolve: null,
      acceptReject: null,
      resumeOffset: 0,
      resumeResolve: null,
    };
    this._activeSendJobs.set(id, job);

    const acceptPromise = new Promise((resolve, reject) => {
      job.acceptResolve = resolve;
      job.acceptReject = reject;
    });

    this._sendJson({
      op: 'XFER_INIT',
      id,
      idHash,
      name,
      mime,
      size,
      chunkSize,
      targetDir: record.targetDir,
      relativePath: opts.relativePath || null,
      lastModified: opts.lastModified || Date.now(),
      verifyHash,
      saveAsDownload: record.saveAsDownload,
    });
    logger.proto('xfer', `XFER_INIT ↑ ${name}`, { size, chunkSize, id });

    try {
      const acceptInfo = await Promise.race([
        acceptPromise,
        new Promise((_, rej) => setTimeout(() => rej(new Error('Peer did not accept transfer in time.')), 15000)),
      ]);
      job.accepted = true;
      record.status = 'active';
      record.transferred = acceptInfo.resumeOffset || 0;
      const startTime = performance.now();
      let startOffset = record.transferred;
      const hasher = verifyHash ? new IncrementalSha256() : null;

      // If resuming mid-file with hashing, pre-hash skipped prefix
      if (hasher && startOffset > 0) {
        const pre = new Uint8Array(await blob.slice(0, startOffset).arrayBuffer());
        hasher.update(pre);
      }

      let chunkIndex = Math.floor(startOffset / chunkSize);
      let offset = startOffset;

      while (offset < size || (size === 0 && chunkIndex === 0)) {
        if (job.canceled) {
          record.status = 'canceled';
          this._emitTransfers(true);
          return record;
        }
        if (job.paused) {
          record.status = 'paused';
          record.speedBps = 0;
          record.etaSec = null;
          this._emitTransfers(true);
          await new Promise((res) => { job.resumeResolve = res; });
          if (job.canceled) {
            record.status = 'canceled';
            this._emitTransfers(true);
            return record;
          }
          record.status = 'active';
        }

        // Fault injection (Developer Mode testing tool)
        if (tuning.faultDelayMs > 0) {
          await new Promise((r) => setTimeout(r, tuning.faultDelayMs));
        }
        if (tuning.faultDropPct > 0 && Math.random() * 100 < tuning.faultDropPct) {
          throw new Error(`Simulated fault injection (${tuning.faultDropPct}% drop test)`);
        }

        await this.transport.waitForDrain(highWaterMark);

        const end = Math.min(offset + chunkSize, size);
        const buf = size === 0 ? new Uint8Array(0) : new Uint8Array(await blob.slice(offset, end).arrayBuffer());
        if (hasher && buf.length > 0) hasher.update(buf);

        const frame = encodeChunkFrame(idHash, chunkIndex, offset, buf);
        this.transport.sendBytes(frame);

        offset = end;
        chunkIndex++;
        record.transferred = offset;
        record.chunksDone = chunkIndex;
        record.updatedAt = Date.now();

        const elapsed = Math.max(0.05, (performance.now() - startTime) / 1000);
        record.speedBps = (offset - startOffset) / elapsed;
        record.etaSec = record.speedBps > 0 ? (size - offset) / record.speedBps : null;
        this._emitTransfers(false);

        if (size === 0) break;
      }

      const finalHash = hasher ? hasher.digestHex() : null;
      record.sha256 = finalHash;
      this._sendJson({ op: 'XFER_DONE', id, sha256: finalHash, totalBytes: size });
      record.status = verifyHash ? 'active' : 'done'; // waits briefly for XFER_VERIFIED if hashing
      record.etaSec = 0;
      if (!verifyHash) {
        record.speedBps = 0;
        this.onEvent('remote-changed', record.targetDir);
      }
      this._emitTransfers(true);
      logger.info('xfer', `Sent ↑ ${name}`, { size, sha256: finalHash?.slice(0, 12) });
      return record;
    } catch (err) {
      if (!job.canceled) {
        record.status = 'failed';
        record.error = String(err?.message || err);
        record.speedBps = 0;
        this._emitTransfers(true);
        logger.error('xfer', `Transfer failed ↑ ${name}`, err);
      }
      throw err;
    } finally {
      this._activeSendJobs.delete(id);
    }
  }

  /* Receiving Files */
  async _handleXferInit(msg) {
    const s = this.getSettings();
    const { id, idHash, name, mime, size, chunkSize, targetDir, relativePath, lastModified, verifyHash, saveAsDownload } = msg;

    if (!s.perms.upload && !saveAsDownload) {
      this._sendJson({ op: 'XFER_REJECT', id, reason: 'Peer Vault is read-only.' });
      logger.warn('xfer', `Rejected incoming "${name}" (read-only)`);
      return;
    }

    // Build destination path cleanly (supports nested folder drops!)
    const baseDir = normalizePath(targetDir || '/Inbox');
    let fullDest;
    if (relativePath) {
      const safeSegs = String(relativePath).split('/').filter((seg) => seg && seg !== '.' && seg !== '..').map(sanitizeName);
      fullDest = normalizePath(baseDir + '/' + safeSegs.join('/'));
    } else {
      fullDest = joinPath(baseDir, sanitizeName(name));
    }

    const useChunkedVault = !saveAsDownload && size > 2 * 1024 * 1024;
    let vaultWrite = null;
    if (!saveAsDownload && useChunkedVault) {
      vaultWrite = await this.vault.beginChunkedWrite(fullDest, { mime, lastModified });
    } else if (!saveAsDownload) {
      fullDest = await this.vault.uniquePath(fullDest);
    }

    const record = {
      id,
      idHash,
      dir: 'down',
      name: sanitizeName(name),
      mime: mime || guessMime(name),
      size: Number(size) || 0,
      transferred: 0,
      chunkSize: Number(chunkSize) || 65536,
      chunksDone: 0,
      chunksTotal: Math.max(1, Math.ceil((Number(size) || 0) / (Number(chunkSize) || 65536))),
      status: 'active',
      speedBps: 0,
      etaSec: null,
      sha256: null,
      verified: false,
      error: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      targetPath: fullDest,
      saveAsDownload: Boolean(saveAsDownload),
      _startPerf: performance.now(),
      _useChunkedVault: useChunkedVault,
      _vaultPath: vaultWrite ? vaultWrite.path : fullDest,
      _memParts: useChunkedVault ? null : [],
      _hasher: verifyHash ? new IncrementalSha256() : null,
      _writeQueue: Promise.resolve(),
    };
    this.transfers.set(id, record);
    this._recvByHash.set(idHash, id);
    this._sendJson({ op: 'XFER_ACCEPT', id, resumeOffset: 0 });
    this._emitTransfers(true);
    logger.proto('xfer', `XFER_ACCEPT ↓ ${record.name}`, { size: record.size, dest: record._vaultPath });
  }

  _handleXferAccept(msg) {
    const job = this._activeSendJobs.get(msg.id);
    if (job && job.acceptResolve) job.acceptResolve(msg);
  }

  _handleXferReject(msg) {
    const job = this._activeSendJobs.get(msg.id);
    if (job && job.acceptReject) job.acceptReject(new Error(msg.reason || 'Rejected by peer.'));
  }

  _handleIncomingChunk(idHash, chunkIndex, offset, payload) {
    const id = this._recvByHash.get(idHash);
    if (!id) return;
    const record = this.transfers.get(id);
    if (!record || record.status === 'canceled') return;

    const copy = payload.slice();
    if (record._hasher && copy.length > 0) record._hasher.update(copy);

    if (record._useChunkedVault) {
      record._writeQueue = record._writeQueue.then(() =>
        this.vault.writeChunk(record._vaultPath, chunkIndex, copy)
      );
    } else {
      record._memParts.push(copy);
    }

    record.transferred = Math.min(record.size, offset + copy.length);
    record.chunksDone = chunkIndex + 1;
    record.updatedAt = Date.now();
    const elapsed = Math.max(0.05, (performance.now() - record._startPerf) / 1000);
    record.speedBps = record.transferred / elapsed;
    record.etaSec = record.speedBps > 0 ? (record.size - record.transferred) / record.speedBps : null;
    this._emitTransfers(false);
  }

  async _handleXferDone(msg) {
    const record = this.transfers.get(msg.id);
    if (!record) return;
    try {
      await record._writeQueue;
      const localHash = record._hasher ? record._hasher.digestHex() : null;
      const hashOk = !msg.sha256 || !localHash || msg.sha256 === localHash;
      record.sha256 = localHash || msg.sha256 || null;
      record.verified = Boolean(msg.sha256 && hashOk);

      if (!hashOk) {
        record.status = 'failed';
        record.error = 'SHA-256 checksum mismatch!';
        if (record._useChunkedVault) await this.vault.abortChunkedWrite(record._vaultPath);
        this._sendJson({ op: 'XFER_VERIFIED', id: record.id, ok: false, error: record.error });
        this._emitTransfers(true);
        logger.error('xfer', `Checksum mismatch ↓ ${record.name}`, { expected: msg.sha256, got: localHash });
        return;
      }

      if (record.saveAsDownload) {
        const blob = new Blob(record._memParts || [], { type: record.mime });
        record._memParts = null;
        this.onEvent('download-ready', { blob, name: record.name });
      } else if (record._useChunkedVault) {
        await this.vault.finalizeChunkedWrite(record._vaultPath, {
          size: record.size,
          mime: record.mime,
          lastModified: Date.now(),
          sha256: record.sha256,
          chunkCount: record.chunksDone,
        });
        this.onEvent('local-changed', record._vaultPath);
      } else {
        const blob = new Blob(record._memParts || [], { type: record.mime });
        record._memParts = null;
        await this.vault.putFile(record._vaultPath, blob, {
          mime: record.mime,
          sha256: record.sha256,
          lastModified: Date.now(),
        });
        this.onEvent('local-changed', record._vaultPath);
      }

      record.status = 'done';
      record.transferred = record.size;
      record.speedBps = 0;
      record.etaSec = 0;
      this._recvByHash.delete(record.idHash);
      this._sendJson({ op: 'XFER_VERIFIED', id: record.id, ok: true, sha256: record.sha256 });
      this._emitTransfers(true);
      logger.info('xfer', `Received ↓ ${record.name}`, { size: record.size, verified: record.verified });
    } catch (err) {
      record.status = 'failed';
      record.error = String(err?.message || err);
      this._emitTransfers(true);
      logger.error('xfer', `Finalize error ↓ ${record.name}`, err);
    }
  }

  _handleXferVerified(msg) {
    const record = this.transfers.get(msg.id);
    if (!record) return;
    if (msg.ok) {
      record.status = 'done';
      record.verified = Boolean(msg.sha256);
      record.speedBps = 0;
      record.etaSec = 0;
      this.onEvent('remote-changed', record.targetDir);
    } else {
      record.status = 'failed';
      record.error = msg.error || 'Integrity check failed on peer.';
    }
    this._emitTransfers(true);
  }

  _handleXferPause(msg) {
    const job = this._activeSendJobs.get(msg.id);
    if (job) job.paused = true;
    const rec = this.transfers.get(msg.id);
    if (rec && rec.status === 'active') {
      rec.status = 'paused';
      rec.speedBps = 0;
      this._emitTransfers(true);
    }
  }

  _handleXferResume(msg) {
    const job = this._activeSendJobs.get(msg.id);
    if (job && job.paused) {
      job.paused = false;
      if (job.resumeResolve) { job.resumeResolve(); job.resumeResolve = null; }
    }
    const rec = this.transfers.get(msg.id);
    if (rec && rec.status === 'paused') {
      rec.status = 'active';
      this._emitTransfers(true);
    }
  }

  async _handleXferCancel(msg) {
    const job = this._activeSendJobs.get(msg.id);
    if (job) {
      job.canceled = true;
      if (job.resumeResolve) job.resumeResolve();
    }
    const rec = this.transfers.get(msg.id);
    if (rec) {
      rec.status = 'canceled';
      rec.speedBps = 0;
      this._recvByHash.delete(rec.idHash);
      if (rec._writeQueue) {
        await rec._writeQueue.catch(() => {});
      }
      if (rec._useChunkedVault) await this.vault.abortChunkedWrite(rec._vaultPath);
      rec._memParts = null;
      this._emitTransfers(true);
    }
  }

  /* User Controls for Transfers */
  pauseTransfer(id) {
    const rec = this.transfers.get(id);
    if (!rec) return;
    if (rec.dir === 'up') {
      const job = this._activeSendJobs.get(id);
      if (job) job.paused = true;
    } else {
      try { this._sendJson({ op: 'XFER_PAUSE', id }); } catch { /* noop */ }
    }
    rec.status = 'paused';
    rec.speedBps = 0;
    this._emitTransfers(true);
  }

  resumeTransfer(id) {
    const rec = this.transfers.get(id);
    if (!rec) return;
    if (rec.dir === 'up') {
      const job = this._activeSendJobs.get(id);
      if (job) {
        job.paused = false;
        if (job.resumeResolve) { job.resumeResolve(); job.resumeResolve = null; }
      }
    } else {
      try { this._sendJson({ op: 'XFER_RESUME', id }); } catch { /* noop */ }
    }
    rec.status = 'active';
    this._emitTransfers(true);
  }

  async cancelTransfer(id) {
    const rec = this.transfers.get(id);
    if (!rec) return;
    try { this._sendJson({ op: 'XFER_CANCEL', id }); } catch { /* noop */ }
    await this._handleXferCancel({ id });
  }

  clearCompletedTransfers() {
    for (const [id, r] of this.transfers.entries()) {
      if (r.status === 'done' || r.status === 'canceled' || r.status === 'failed') {
        this.transfers.delete(id);
      }
    }
    this._emitTransfers(true);
  }

  /* Developer Mode Throughput Benchmark (Memory-only, zero disk I/O) */
  async runBenchmark(sizeBytes = 2 * 1024 * 1024) {
    if (!this.transport.isOpen) throw new Error('Connect a peer to run throughput benchmark.');
    const id = uid('bench');
    const chunkSize = Math.min(65536, Number(this.getSettings().tuning?.chunkSize) || 65536);
    const frame = new Uint8Array(1 + chunkSize);
    frame[0] = FRAME_BENCH;
    for (let i = 1; i < frame.length; i++) frame[i] = i & 0xff;

    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this._benchState = null; reject(new Error('Benchmark timed out.')); }, 30000);
      this._benchState = {
        id,
        timer,
        reject,
        resolve: (res) => { clearTimeout(timer); resolve(res); },
      };
    });

    const t0 = performance.now();
    this._sendJson({ op: 'BENCH_START', id, bytes: sizeBytes });
    let sent = 0;
    while (sent < sizeBytes) {
      await this.transport.waitForDrain(this.getSettings().tuning?.highWaterMark || 1048576);
      const take = Math.min(chunkSize, sizeBytes - sent);
      this.transport.sendBytes(take === chunkSize ? frame : frame.subarray(0, take + 1));
      sent += take;
    }
    this._sendJson({ op: 'BENCH_END', id });
    const res = await promise;
    const totalMs = +(performance.now() - t0).toFixed(1);
    logger.info('proto', `Benchmark completed: ${res.mbs} MB/s`, { bytes: res.bytes, rxMs: res.ms, totalMs });
    return { ...res, totalMs };
  }
}

export { sha256Hex };
