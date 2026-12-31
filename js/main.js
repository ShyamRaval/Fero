/* Fero v2.4.0 — Room-Isolated Couple & Group Sharing, 6-Char Web Mode, Auto-Save, Zero Duplication */
import {
  el, clearEl, formatBytes, formatSpeed, formatDuration, copyText, fileKind, isTextLike, downloadBlob,
} from './utils.js';
import { createQrSvgElement } from './qr.js';
import { generateDeviceName, deviceAvatarSvg } from './names.js';
import { logger } from './logger.js';
import { icon, iconForKind } from './ui/icons.js';
import { renderTransfersList } from './ui/transfers.js';
import { DevToolsPanel } from './ui/devtools.js';
import {
  isTauriRuntime, isTauriDesktop, checkForAppUpdate, installTauriUpdate, RELEASE_LATEST_PAGE,
} from './updater.js';
import { WebRtcSession } from './webrtc.js';
import { RoomSignalClient, generateRoomCode, formatRoomCode } from './signal.js';

const APP_VERSION = '2.4.0';
const LARGE_INTERNET_BYTES = 100 * 1024 * 1024;
const IS_NATIVE = isTauriRuntime();
const IS_GUEST = Boolean(document.querySelector('meta[name="fero-guest"]'));
const IS_WEB_MODE = !IS_NATIVE && !IS_GUEST && new URLSearchParams(location.search).get('web') === '1';

const metaVal = (name, fallback = '') =>
  document.querySelector(`meta[name="${name}"]`)?.getAttribute('content') || fallback;

const GUEST_HOST_NAME = metaVal('fero-host-name', 'Fero Host');
const GUEST_HOST_ID = metaVal('fero-host-id', 'host');
const GUEST_HOST_OS = metaVal('fero-host-os', 'Device');
const GUEST_HOST_VER = metaVal('fero-host-version', APP_VERSION);

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const listen = (ev, cb) => window.__TAURI__.event.listen(ev, cb);

function detectClientInfo() {
  const ua = navigator.userAgent || '';
  let os = 'Device';
  if (/android/i.test(ua)) os = 'Android';
  else if (/iphone|ipad|ipod/i.test(ua)) os = 'iOS';
  else if (/windows/i.test(ua)) os = 'Windows';
  else if (/macintosh|mac os x/i.test(ua)) os = 'macOS';
  else if (/linux/i.test(ua)) os = 'Linux';
  let browser = 'Browser';
  const mEdg = ua.match(/Edg\/(\d+)/);
  const mChr = ua.match(/Chrome\/(\d+)/);
  const mFx = ua.match(/Firefox\/(\d+)/);
  const mSaf = ua.match(/Version\/(\d+).*Safari/);
  if (mEdg) browser = `Edge ${mEdg[1]}`;
  else if (mChr) browser = `Chrome ${mChr[1]}`;
  else if (mFx) browser = `Firefox ${mFx[1]}`;
  else if (mSaf) browser = `Safari ${mSaf[1]}`;
  return { os, browser };
}

function getBrowserIdentity() {
  const info = detectClientInfo();
  let id = '', name = '';
  try {
    id = sessionStorage.getItem('fero.clientId') || '';
    name = localStorage.getItem('fero.clientName') || '';
  } catch { /* noop */ }
  if (!id) {
    id = `${IS_WEB_MODE ? 'web' : 'guest'}-${Math.random().toString(36).slice(2, 7)}${Date.now().toString(36).slice(-4)}`;
    try { sessionStorage.setItem('fero.clientId', id); } catch { /* noop */ }
  }
  if (!name) {
    name = `${generateDeviceName(id).split('·')[0].trim()} (${info.os})`;
    try { localStorage.setItem('fero.clientName', name); } catch { /* noop */ }
  }
  return { id, name, os: info.os, browser: info.browser };
}

function detectOsDownload() {
  const ua = navigator.userAgent || '';
  const base = `https://github.com/ShyamRaval/Fero/releases/download/v${APP_VERSION}`;
  if (/android/i.test(ua)) return { label: 'Android APK', url: `${base}/Fero-v${APP_VERSION}-android-arm64.apk` };
  if (/windows|win32|win64/i.test(ua)) return { label: 'Windows', url: `${base}/Fero_${APP_VERSION}_x64-setup.exe` };
  if (/macintosh|mac os x/i.test(ua)) return { label: 'macOS', url: `${base}/Fero_${APP_VERSION}_aarch64.dmg` };
  if (/linux/i.test(ua)) return { label: 'Linux', url: `${base}/Fero_${APP_VERSION}_amd64.AppImage` };
  return { label: 'Download', url: RELEASE_LATEST_PAGE };
}

function loadJson(key, fallback) {
  try { const r = localStorage.getItem(key); return r ? JSON.parse(r) : fallback; } catch { return fallback; }
}

const bIdent = !IS_NATIVE ? getBrowserIdentity() : null;
const state = {
  deviceId: bIdent?.id || '',
  deviceName: bIdent?.name || 'Fero',
  os: bIdent?.os || 'Device',
  browserLabel: bIdent?.browser || 'Fero App',
  shareDir: '',
  shareDirName: 'Fero',
  publicDir: '',
  receivedDir: '',
  localPreviewToken: '',
  perms: { browse: false, upload: true, delete: false },
  theme: loadJson('fero.theme', 'dark'),
  autoCheckUpdates: IS_NATIVE,
  devUnlocked: false,
  devMode: false,

  // Idle privacy guard
  idleTimeoutMins: Number(loadJson('fero.idleMins', 15)),
  lastActivityAt: Date.now(),
  idleWarned: false,
  lanPaused: false,

  // LAN + Internet room signaling (6-char codes!)
  lanInfo: null,
  guestPeers: [],
  mdnsPeers: new Map(),
  scanPeers: new Map(),
  connectedPeers: new Map(),   // native peer id -> record
  rtcPeers: new Map(),         // remote peer id -> WebRtcSession
  roomSignal: null,            // active RoomSignalClient
  roomCode: '',                // e.g. 'K7M-4P9'
  roomStatus: '',              // 'connecting' | 'waiting' | 'connected' | ''
  roomDirHandle: null,         // optional FileSystemDirectoryHandle on Chrome/Edge web

  // Strictly isolated per-room records (resets every session & on disconnect!)
  // scopeId ('pair:<id>' or 'grp:<id>') -> [{ id, name, size, mime, url?, blob?, relPath?, dir:'sent'|'recv', peerName, createdAt }]
  roomFiles: new Map(),
  sessionShares: [],           // Rust SharedOffer[] for guest offers
  peerStats: new Map(),
  groups: loadJson('fero.groups', []),
  scanning: false,

  // Guest host info
  guestHostInfo: {
    id: GUEST_HOST_ID, name: GUEST_HOST_NAME, os: GUEST_HOST_OS, version: GUEST_HOST_VER,
    publicEnabled: false, lanPaused: false, connectedAt: Date.now(), latencyMs: null,
  },
  guestIncomingOffers: [],
  autoSaveWeb: loadJson('fero.autoSaveWeb', true),

  // Navigation
  tab: 'home',                 // 'home' | 'connections' | 'files' | 'transfers'
  activeFileTarget: IS_NATIVE ? 'received' : 'web-received', // 'received' | 'public' | 'pair:<id>' | 'grp:<id>'
  localPath: '/',
  localEntries: [],
  localLoading: false,
  localError: null,
  localSelected: new Set(),
  searchQuery: '',
  fileCategory: 'all',
  fileSort: 'newest',
  fileViewMode: loadJson('fero.viewMode', 'list'),
  selectMode: false,

  pendingSendFiles: [],
  pendingTargetOverride: null,
  transfers: new Map(),
  availableRelease: null,
};

let devtools = null;
let scanTimer = null;
let idleTimer = null;
let guestEventSource = null;

/* Utility helpers */
function touchActivity() {
  state.lastActivityAt = Date.now();
  if (state.idleWarned) { state.idleWarned = false; updateIdleBanner(); }
}

function saveGroups() {
  try { localStorage.setItem('fero.groups', JSON.stringify(state.groups)); } catch { /* noop */ }
}

function addRoomFile(scopeId, item) {
  if (!scopeId) return;
  const list = state.roomFiles.get(scopeId) || [];
  if (!list.some((x) => x.id === item.id)) list.unshift(item);
  state.roomFiles.set(scopeId, list);
}

function clearRoomFiles(scopeId) {
  state.roomFiles.delete(scopeId);
  if (IS_NATIVE) invoke('clear_scope_shares', { scopeId }).catch(() => {});
}

function bumpPeerStat(peerName, dir, size, speedBps) {
  if (!peerName) return;
  const cur = state.peerStats.get(peerName) || { sentCount: 0, sentBytes: 0, recvCount: 0, recvBytes: 0, lastSpeedBps: 0 };
  if (dir === 'up') { cur.sentCount += 1; cur.sentBytes += size || 0; }
  else { cur.recvCount += 1; cur.recvBytes += size || 0; }
  if (speedBps > 0) cur.lastSpeedBps = speedBps;
  state.peerStats.set(peerName, cur);
}

function applyTheme() {
  const pref = state.theme;
  const resolved = pref === 'system'
    ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    : pref;
  document.documentElement.dataset.theme = resolved;
  const meta = document.getElementById('meta-theme-color');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0a0a0a' : '#fafafa');
}
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (state.theme === 'system') applyTheme();
});

function showToast(msg, kind = 'default', ms = 3000) {
  const box = document.getElementById('toast-container');
  const node = el('div', { class: `toast ${kind}`, role: 'status' }, msg);
  box.appendChild(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transition = 'opacity 180ms';
    setTimeout(() => node.remove(), 200);
  }, ms);
}

function avatarEl(seed, size = 36) {
  return el('span', { class: 'avatar-svg-wrap', style: { width: `${size}px`, height: `${size}px` } },
    deviceAvatarSvg(seed, size)
  );
}

function initIcons() {
  const put = (id, name, size = 16) => {
    const n = document.getElementById(id);
    if (n) { clearEl(n); n.appendChild(icon(name, size)); }
  };
  put('ico-home', 'laptop', 15);
  put('ico-connections', 'wifi', 15);
  put('ico-files', 'folder', 15);
  put('ico-transfers', 'swap', 15);
  put('btn-settings', 'settings', 16);
  put('mico-home', 'laptop', 19);
  put('mico-connections', 'wifi', 19);
  put('mico-files', 'folder', 19);
  put('mico-transfers', 'swap', 19);
}

/* Automatic Saving (Native -> Received/, Web -> Directory handle or auto-download) */
async function autoSaveIncomingBlob(blob, filename) {
  if (IS_NATIVE && state.lanInfo?.port && state.localPreviewToken) {
    try {
      const url = `http://127.0.0.1:${state.lanInfo.port}/api/local-save?token=${encodeURIComponent(state.localPreviewToken)}&name=${encodeURIComponent(filename)}`;
      const res = await fetch(url, { method: 'POST', body: blob });
      if (res.ok) {
        const saved = await res.json();
        showToast(`Saved ${saved.name} to Received/`, 'ok');
        refreshLocalFiles();
        return saved.path;
      }
    } catch { /* fallback below */ }
  }
  if (state.roomDirHandle) {
    try {
      const fh = await state.roomDirHandle.getFileHandle(filename, { create: true });
      const w = await fh.createWritable();
      await w.write(blob);
      await w.close();
      showToast(`Saved ${filename} to folder`, 'ok');
      return filename;
    } catch { /* fallback */ }
  }
  if (state.autoSaveWeb) {
    downloadBlob(blob, filename);
    showToast(`Downloading ${filename}`, 'ok');
  }
  return null;
}

function autoTriggerUrlSave(url, filename) {
  if (!state.autoSaveWeb) return;
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 200);
}

/* Idle Guard */
function updateIdleBanner() {
  const banner = document.getElementById('idle-banner');
  const text = document.getElementById('idle-banner-text');
  const btn = document.getElementById('btn-idle-action');
  if (!banner || !text || !btn) return;
  if (state.lanPaused && IS_NATIVE) {
    banner.classList.remove('hidden');
    text.textContent = 'Paused after idle time for privacy.';
    btn.textContent = 'Resume';
    return;
  }
  if (state.idleWarned) {
    banner.classList.remove('hidden');
    text.textContent = 'Idle — active rooms & LAN will pause soon for privacy.';
    btn.textContent = 'Stay active';
    return;
  }
  banner.classList.add('hidden');
}

function hasActiveTransfer() {
  for (const t of state.transfers.values()) if (t.status === 'active') return true;
  return false;
}

function leaveInternetRoom(silent = false) {
  if (state.roomSignal) { state.roomSignal.close(); state.roomSignal = null; }
  for (const [id, s] of state.rtcPeers) {
    s.close();
    state.roomFiles.delete(`pair:${id}`);
  }
  state.rtcPeers.clear();
  if (state.roomCode) state.roomFiles.delete(`grp:${state.roomCode}`);
  state.roomCode = '';
  state.roomStatus = '';
  if (!silent) showToast('Left internet room & cleared room files', 'info');
  updateStatusPill();
  renderCurrent();
}

function startIdleMonitor() {
  if (idleTimer) clearInterval(idleTimer);
  idleTimer = setInterval(async () => {
    const mins = Number(state.idleTimeoutMins || 0);
    if (mins <= 0 || hasActiveTransfer()) { if (hasActiveTransfer()) touchActivity(); return; }
    const hasLive = Boolean(state.roomSignal || state.rtcPeers.size > 0 || (IS_NATIVE && !state.lanPaused));
    if (!hasLive) return;
    const idleMs = Date.now() - state.lastActivityAt;
    const limitMs = mins * 60 * 1000;
    const warnMs = Math.max(limitMs - 2 * 60 * 1000, limitMs * 0.7);
    if (idleMs >= limitMs) {
      state.idleWarned = false;
      if (state.roomSignal || state.rtcPeers.size > 0) leaveInternetRoom(true);
      if (IS_NATIVE && !state.lanPaused) {
        try { state.lanInfo = await invoke('set_lan_paused', { paused: true }); state.lanPaused = true; } catch { /* noop */ }
      }
      updateIdleBanner();
      updateStatusPill();
      renderCurrent();
    } else if (idleMs >= warnMs && !state.idleWarned) {
      state.idleWarned = true;
      updateIdleBanner();
    }
  }, 15000);
}

/* Transfers */
function upsertTransfer(t) {
  if (!t || !t.id) return;
  touchActivity();
  const prev = state.transfers.get(t.id) || {};
  const merged = { ...prev, ...t };
  state.transfers.set(t.id, merged);
  if (merged.status === 'done' && prev.status !== 'done') {
    bumpPeerStat(merged.peerName, merged.dir, merged.size || merged.transferred || 0, merged.speedBps || 0);
  }
  updateTransferBadges();
  if (state.tab === 'transfers') renderTransfersTab();
}

function getTransfersSorted() {
  return Array.from(state.transfers.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function updateTransferBadges() {
  let active = 0;
  for (const t of state.transfers.values()) if (t.status === 'active') active++;
  for (const id of ['transfer-badge', 'mob-transfer-badge']) {
    const b = document.getElementById(id);
    if (!b) continue;
    b.textContent = String(active);
    b.classList.toggle('hidden', active === 0);
  }
}

/* Short 6-Character Room Signaling (Web <-> Web, App <-> Web, App <-> App) */
function makeRtcForRoom(remoteId, remoteMeta, scopeId) {
  if (state.rtcPeers.has(remoteId)) return state.rtcPeers.get(remoteId);
  const s = new WebRtcSession({
    id: remoteId,
    name: state.deviceName,
    os: state.os,
    onState: (st, session) => {
      if (st === 'connected') {
        state.roomStatus = 'connected';
        showToast(`Connected to ${session._peerMeta.name}`, 'ok');
        session.ping();
      } else if (st === 'closed' || st === 'failed') {
        state.rtcPeers.delete(remoteId);
        state.roomFiles.delete(`pair:${remoteId}`);
      }
      updateStatusPill();
      if (state.tab === 'connections' || state.tab === 'home' || state.tab === 'files') renderCurrent();
    },
    onProgress: (p) => upsertTransfer(p),
    onPong: () => { if (state.tab === 'connections') renderConnections(); },
    onFile: async (blob, meta, session) => {
      const targetScope = meta.scopeId || scopeId || `pair:${remoteId}`;
      const savedPath = await autoSaveIncomingBlob(blob, meta.name);
      addRoomFile(targetScope, {
        id: meta.id || `rx-${Date.now()}`,
        name: meta.name,
        size: meta.size,
        mime: meta.mime,
        blob,
        relPath: savedPath,
        dir: 'recv',
        peerName: session._peerMeta.name,
        createdAt: Date.now(),
      });
      if (!IS_NATIVE) {
        addRoomFile('web-received', {
          id: `wrx-${meta.id || Date.now()}`,
          name: meta.name, size: meta.size, mime: meta.mime, blob,
          dir: 'recv', peerName: session._peerMeta.name, createdAt: Date.now(),
        });
      }
      if (state.tab === 'files') renderFiles();
    },
  });
  s.scopeId = scopeId;
  s._peerMeta = { name: remoteMeta?.name || 'Remote Device', os: remoteMeta?.os || 'Device', client: remoteMeta?.client || 'Web' };
  state.rtcPeers.set(remoteId, s);
  return s;
}

async function joinInternetRoom(rawCode) {
  touchActivity();
  const formatted = formatRoomCode(rawCode);
  leaveInternetRoom(true);
  state.roomCode = formatted;
  state.roomStatus = 'connecting';
  renderCurrent();

  const sig = new RoomSignalClient({
    code: formatted,
    peerId: state.deviceId,
    name: state.deviceName,
    os: state.os,
    client: IS_NATIVE ? 'App' : state.browserLabel,
    onMessage: async (msg) => {
      if (msg.t === 'hello') {
        // Glare-free deterministic initiation: larger peerId creates the WebRTC offer
        const scopeId = `pair:${msg.from}`;
        const s = makeRtcForRoom(msg.from, msg, scopeId);
        if (state.deviceId > msg.from) {
          try {
            const sdp = await s.createOfferRaw();
            await sig.send({ t: 'offer', to: msg.from, sdp, name: state.deviceName, os: state.os });
          } catch (err) { showToast(`Offer failed: ${err.message}`, 'error'); }
        } else {
          // Re-announce once so the larger ID definitely sees us
          if (!msg.reply) sig.send({ t: 'hello', reply: 1, name: state.deviceName, os: state.os, client: IS_NATIVE ? 'App' : state.browserLabel });
        }
      } else if (msg.t === 'offer' && msg.to === state.deviceId) {
        const s = makeRtcForRoom(msg.from, msg, `pair:${msg.from}`);
        try {
          const sdp = await s.acceptOfferAndCreateAnswerRaw(msg.sdp);
          await sig.send({ t: 'answer', to: msg.from, sdp, name: state.deviceName, os: state.os });
        } catch (err) { showToast(`Answer failed: ${err.message}`, 'error'); }
      } else if (msg.t === 'answer' && msg.to === state.deviceId) {
        const s = state.rtcPeers.get(msg.from);
        if (s) {
          s._peerMeta = { name: msg.name || s._peerMeta.name, os: msg.os || s._peerMeta.os, client: 'Web' };
          try { await s.acceptAnswerRaw(msg.sdp); } catch { /* noop */ }
        }
      }
    },
  });
  state.roomSignal = sig;
  try {
    await sig.connect();
    state.roomStatus = 'waiting';
    await sig.send({ t: 'hello', name: state.deviceName, os: state.os, client: IS_NATIVE ? 'App' : state.browserLabel });
    showToast(`Room ${formatted} ready — share this 6-char code`, 'ok', 4000);
    updateStatusPill();
    renderCurrent();
  } catch (err) {
    state.roomStatus = '';
    state.roomCode = '';
    state.roomSignal = null;
    showToast(err.message || 'Could not join room', 'error', 4500);
    renderCurrent();
  }
}

/* Targets & Discovery */
function getAllTargets() {
  const out = [];
  for (const p of state.connectedPeers.values()) out.push({ kind: 'native', ...p });
  for (const g of state.guestPeers) out.push({ kind: 'guest', ...g });
  for (const r of state.rtcPeers.values()) {
    if (r.state === 'connected') {
      out.push({
        kind: 'rtc', id: r.id, name: r._peerMeta.name, os: r._peerMeta.os,
        client: r._peerMeta.client || 'Web', connectedAt: r.connectedAt, latencyMs: r.latencyMs, rtc: r,
      });
    }
  }
  return out;
}

function getNearbyPeers() {
  const byId = new Map();
  for (const p of state.mdnsPeers.values()) if (p.id !== state.deviceId) byId.set(p.id, { ...p, kind: 'native', source: 'mDNS' });
  for (const p of state.scanPeers.values()) if (p.id !== state.deviceId && !byId.has(p.id)) byId.set(p.id, { ...p, kind: 'native', source: 'LAN' });
  for (const p of state.connectedPeers.values()) byId.set(p.id, { ...p, kind: 'native', source: p.source || 'LAN' });
  for (const g of state.guestPeers) byId.set(g.id, { ...g, kind: 'guest', source: 'Browser' });
  for (const r of state.rtcPeers.values()) {
    if (r.state === 'connected') byId.set(r.id, { id: r.id, name: r._peerMeta.name, os: r._peerMeta.os, kind: 'rtc', source: 'Room' });
  }
  return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
}

async function runLanScan(quiet = false) {
  if (!IS_NATIVE || state.scanning) return;
  state.scanning = true;
  updateStatusPill();
  try {
    const found = await invoke('scan_lan_peers');
    state.scanPeers.clear();
    for (const p of found || []) if (p.id && p.id !== state.deviceId) state.scanPeers.set(p.id, { ...p, source: 'LAN' });
    if (!quiet) showToast(getNearbyPeers().length ? `Found ${getNearbyPeers().length} nearby` : 'No devices found on Wi-Fi', 'info');
  } catch { /* noop */ }
  finally {
    state.scanning = false;
    updateStatusPill();
    if (state.tab === 'home') renderHome();
  }
}

function normalizePeerUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('Enter an IP address.');
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  const u = new URL(s);
  if (!u.port) u.port = '4183';
  return `${u.protocol}//${u.host}/`;
}

async function connectToPeer(peerOrUrl, sendPending = true) {
  touchActivity();
  const url = typeof peerOrUrl === 'string' ? peerOrUrl : peerOrUrl.url;
  try {
    const info = await invoke('connect_peer', { url });
    if (!info?.id || info.id === state.deviceId) return null;
    const u = new URL(url);
    const rec = {
      id: info.id, name: info.name || 'Fero Device', os: info.os || 'Device', version: info.version || '',
      url: info.lanUrl || url, ip: u.hostname, port: Number(u.port || info.port || 4183),
      connectedAt: Date.now(), latencyMs: null, perms: info.perms || { browse: false, upload: true, delete: false },
    };
    state.connectedPeers.set(info.id, rec);
    showToast(`Connected to ${rec.name}`, 'ok');
    invoke('ping_peer', { peerUrl: rec.url }).then((ms) => { rec.latencyMs = ms; if (state.tab === 'connections') renderConnections(); }).catch(() => {});
    updateStatusPill();
    if (sendPending && state.pendingSendFiles.length > 0) {
      const files = state.pendingSendFiles.slice();
      state.pendingSendFiles = [];
      await sendPickedFilesToTargets(files, [{ kind: 'native', ...rec }], `pair:${rec.id}`);
    } else {
      renderCurrent();
    }
    return rec;
  } catch (err) {
    showToast(`Could not connect: ${err?.message || err}`, 'error');
    return null;
  }
}

async function disconnectPeer(peerId) {
  state.connectedPeers.delete(peerId);
  clearRoomFiles(`pair:${peerId}`);
  const rtc = state.rtcPeers.get(peerId);
  if (rtc) { rtc.close(); state.rtcPeers.delete(peerId); }
  if (state.activeFileTarget === `pair:${peerId}`) state.activeFileTarget = IS_NATIVE ? 'received' : 'web-received';
  if (IS_NATIVE) invoke('clear_session_shares', { targetId: peerId }).catch(() => {});
  updateStatusPill();
  showToast('Disconnected & cleared room files', 'info');
  renderCurrent();
}

/* Sending */
function confirmLargeInternetTransfer(files) {
  const total = files.reduce((s, f) => s + (f.size || 0), 0);
  if (total < LARGE_INTERNET_BYTES) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (ok) => { bd.remove(); resolve(ok); };
    const bd = el('div', { class: 'modal-backdrop' },
      el('div', { class: 'modal-dialog narrow' },
        el('div', { class: 'modal-header' }, el('h2', { class: 'modal-title' }, 'Large Internet Transfer')),
        el('div', { class: 'modal-body' },
          el('p', { class: 'hint', style: { margin: 0 } }, `Send ${formatBytes(total)} over the Internet? This may use mobile data.`)
        ),
        el('div', { class: 'modal-footer' },
          el('button', { class: 'btn btn-ghost btn-sm', onClick: () => finish(false) }, 'Cancel'),
          el('button', { class: 'btn btn-primary btn-sm', onClick: () => finish(true) }, 'Send')
        )
      )
    );
    document.body.appendChild(bd);
  });
}

async function uploadFileToUrl(targetUrl, targetName, file) {
  const cleanUrl = targetUrl.replace(/\/$/, '');
  const txId = `tx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const started = Date.now();
  upsertTransfer({ id: txId, dir: 'up', peerName: targetName, name: file.name, size: file.size, transferred: 0, status: 'active', speedBps: 0, createdAt: started });
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${cleanUrl}/api/upload?dir=/&name=${encodeURIComponent(file.name)}&from=${encodeURIComponent(state.deviceName)}`, true);
    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      upsertTransfer({ id: txId, transferred: ev.loaded, speedBps: ev.loaded / Math.max(0.05, (Date.now() - started) / 1000), status: 'active' });
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        upsertTransfer({ id: txId, transferred: file.size, speedBps: file.size / Math.max(0.05, (Date.now() - started) / 1000), status: 'done' });
        resolve();
      } else {
        upsertTransfer({ id: txId, status: 'failed', error: `HTTP ${xhr.status}` });
        reject(new Error(`HTTP ${xhr.status}`));
      }
    };
    xhr.onerror = () => { upsertTransfer({ id: txId, status: 'failed', error: 'Connection lost' }); reject(new Error('Connection lost')); };
    xhr.send(file);
  });
}

async function sendPickedFilesToTargets(files, targets, scopeId = '') {
  touchActivity();
  if (!files.length || !targets.length) return;
  if (targets.some((t) => t.kind === 'rtc') && !(await confirmLargeInternetTransfer(files))) return;
  switchTab('transfers');
  for (const t of targets) {
    const roomScope = scopeId || `pair:${t.id}`;
    if (t.kind === 'native') {
      for (const f of files) {
        await uploadFileToUrl(t.url, t.name, f).then(() => {
          addRoomFile(roomScope, { id: `tx-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, name: f.name, size: f.size, mime: f.type, dir: 'sent', peerName: t.name, createdAt: Date.now() });
        }).catch((e) => showToast(e.message, 'error'));
      }
    } else if (t.kind === 'rtc') {
      const rtc = t.rtc || state.rtcPeers.get(t.id);
      if (rtc) {
        for (const f of files) {
          await rtc.sendFile(f, roomScope).then(() => {
            addRoomFile(roomScope, { id: `tx-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, name: f.name, size: f.size, mime: f.type, blob: f, dir: 'sent', peerName: t.name, createdAt: Date.now() });
          }).catch((e) => showToast(e.message, 'error'));
        }
      }
    } else if (t.kind === 'guest') {
      // Save picked file locally into Received/ via loopback then immediately offer it strictly to this guest/scope!
      if (IS_NATIVE && state.lanInfo?.port && state.localPreviewToken) {
        const savedPaths = [];
        for (const f of files) {
          try {
            const url = `http://127.0.0.1:${state.lanInfo.port}/api/local-save?token=${encodeURIComponent(state.localPreviewToken)}&name=${encodeURIComponent(f.name)}`;
            const res = await fetch(url, { method: 'POST', body: f });
            if (res.ok) { const j = await res.json(); savedPaths.push(j.path); }
          } catch { /* noop */ }
        }
        if (savedPaths.length) {
          await invoke('offer_files_to_guests', { paths: savedPaths, guestIds: [t.id], scopeId: roomScope });
          for (const f of files) addRoomFile(roomScope, { id: `go-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, name: f.name, size: f.size, mime: f.type, dir: 'sent', peerName: t.name, createdAt: Date.now() });
          showToast(`Sent to ${t.name}`, 'ok');
        }
      }
    }
  }
}

async function sendLocalPathsToTargets(relPaths, targets, scopeId = '') {
  touchActivity();
  if (!relPaths.length || !targets.length) return;
  const nativeT = targets.filter((t) => t.kind === 'native').map((t) => ({ url: t.url, name: t.name }));
  const guestIds = targets.filter((t) => t.kind === 'guest').map((t) => t.id);
  const rtcT = targets.filter((t) => t.kind === 'rtc');
  const roomScope = scopeId || (targets.length === 1 ? `pair:${targets[0].id}` : `grp:all`);

  if (nativeT.length) await invoke('send_local_files', { paths: relPaths, targets: nativeT, targetDir: '/' }).catch((e) => showToast(String(e), 'error'));
  if (guestIds.length) await invoke('offer_files_to_guests', { paths: relPaths, guestIds, scopeId: roomScope }).catch((e) => showToast(String(e), 'error'));
  if (rtcT.length) {
    const blobs = [];
    for (const rel of relPaths) {
      const res = await fetch(localPreviewUrl(rel));
      const b = await res.blob();
      blobs.push(new File([b], rel.split('/').pop() || 'file', { type: b.type }));
    }
    if (blobs.length && (await confirmLargeInternetTransfer(blobs))) {
      for (const rt of rtcT) for (const f of blobs) await rt.rtc.sendFile(f, roomScope).catch(() => {});
    }
  }
  for (const rel of relPaths) {
    addRoomFile(roomScope, { id: `sl-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, name: rel.split('/').pop() || rel, relPath: rel, size: 0, dir: 'sent', peerName: targets.map((t) => t.name).join(', '), createdAt: Date.now() });
  }
  switchTab('transfers');
}

/* Local files */
function currentLocalRootPrefix() {
  return state.activeFileTarget === 'public' ? '/Public' : '/Received';
}
function fullLocalRel(sub) {
  const s = String(sub || '/').replace(/^\/+/, '');
  return s ? `${currentLocalRootPrefix()}/${s}` : currentLocalRootPrefix();
}
function localPreviewUrl(rel, dl = false) {
  if (!state.lanInfo?.port || !state.localPreviewToken) return '';
  return `http://127.0.0.1:${state.lanInfo.port}/api/${dl ? 'local-download' : 'local-preview'}?token=${encodeURIComponent(state.localPreviewToken)}&path=${encodeURIComponent(rel)}`;
}

async function refreshLocalFiles() {
  if (!IS_NATIVE) return;
  if (state.activeFileTarget !== 'received' && state.activeFileTarget !== 'public') return;
  state.localLoading = true;
  state.localError = null;
  try { state.localEntries = await invoke('list_local_files', { path: fullLocalRel(state.localPath) }); }
  catch (err) { state.localError = String(err); state.localEntries = []; }
  finally { state.localLoading = false; if (state.tab === 'files') renderFiles(); }
}

/* Status Pill & Tabs */
function updateStatusPill() {
  const pill = document.getElementById('btn-status-pill');
  const txt = document.getElementById('status-text');
  if (!pill || !txt) return;
  pill.classList.remove('connected', 'scanning');
  if (IS_GUEST) {
    pill.classList.add('connected');
    txt.textContent = state.guestHostInfo.lanPaused ? 'Paused' : state.guestHostInfo.name;
    return;
  }
  if (!IS_NATIVE && !IS_WEB_MODE) { txt.textContent = 'App & Web'; return; }
  if (state.lanPaused) { txt.textContent = 'Paused'; return; }
  const total = getAllTargets().length;
  if (total > 0) {
    pill.classList.add('connected');
    txt.textContent = state.roomCode ? `${total} · ${state.roomCode}` : `${total} connected`;
  } else if (state.roomCode) {
    pill.classList.add('scanning');
    txt.textContent = state.roomCode;
  } else if (state.scanning) {
    pill.classList.add('scanning');
    txt.textContent = 'Scanning…';
  } else {
    txt.textContent = IS_WEB_MODE ? 'Web Ready' : (state.lanInfo?.ip && state.lanInfo.ip !== '127.0.0.1' ? state.lanInfo.ip : 'Local Wi-Fi');
  }
}

function switchTab(nextTab) {
  touchActivity();
  state.tab = nextTab;
  for (const [id, tab] of [['nav-home', 'home'], ['nav-connections', 'connections'], ['nav-files', 'files'], ['btn-transfers', 'transfers'], ['mnav-home', 'home'], ['mnav-connections', 'connections'], ['mnav-files', 'files'], ['mnav-transfers', 'transfers']]) {
    document.getElementById(id)?.classList.toggle('active', nextTab === tab);
  }
  if (nextTab === 'files' && IS_NATIVE) refreshLocalFiles();
  renderCurrent();
}

function renderCurrent() {
  if (!IS_NATIVE && !IS_GUEST && !IS_WEB_MODE) { renderLanding(); return; }
  if (state.tab === 'connections') renderConnections();
  else if (state.tab === 'files') renderFiles();
  else if (state.tab === 'transfers') renderTransfersTab();
  else renderHome();
}

/* ===========================
   VIEW: HOME (Clean! Zero duplicate QR box, zero repeated stats!)
   =========================== */
function renderHome() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);
  const nearby = getNearbyPeers();
  const dl = IS_GUEST ? detectOsDownload() : null;

  stage.appendChild(
    el('div', { class: 'home-wrap' },
      el('div', { class: 'hero-actions' },
        el('button', {
          type: 'button', class: 'hero-card primary',
          onClick: () => {
            if (IS_GUEST) document.getElementById('picker-guest-upload').click();
            else document.getElementById('picker-send-files').click();
          },
        },
          el('div', { class: 'hero-card-icon' }, icon('upload', 22)),
          el('div', null,
            el('div', { class: 'hero-card-title' }, 'Send'),
            el('div', { class: 'hero-card-desc' }, 'Auto-saves privately')
          )
        ),
        el('button', {
          type: 'button', class: 'hero-card',
          onClick: () => {
            if (IS_NATIVE) openReceiveQrModal();
            else switchTab('connections');
          },
        },
          el('div', { class: 'hero-card-icon' }, icon(IS_NATIVE ? 'qr' : 'wifi', 22)),
          el('div', null,
            el('div', { class: 'hero-card-title' }, IS_NATIVE ? 'Receive' : 'Connect'),
            el('div', { class: 'hero-card-desc' }, IS_NATIVE ? 'Show Wi-Fi QR & link' : 'Enter 6-char room code')
          )
        )
      ),

      state.pendingSendFiles.length > 0 ? el('div', { class: 'callout info row-between' },
        el('span', null, `${state.pendingSendFiles.length} ready — tap a device below`),
        el('button', { class: 'btn btn-ghost btn-sm', onClick: () => { state.pendingSendFiles = []; renderHome(); } }, 'Cancel')
      ) : null,

      IS_GUEST && state.guestIncomingOffers.length > 0 ? el('div', { class: 'guest-offer-card' },
        el('div', { class: 'guest-offer-head' },
          el('strong', { style: { fontSize: 'var(--text-sm)' } }, `From ${state.guestHostInfo.name}`),
          el('button', { class: 'btn btn-ghost btn-sm', onClick: () => { state.guestIncomingOffers = []; renderHome(); } }, 'Dismiss')
        ),
        ...state.guestIncomingOffers.map((f) => el('div', {
          class: 'f-row',
          onClick: (ev) => { if (!ev.target.closest('a,button')) openUrlPreview(`.${f.previewUrl}`, `.${f.downloadUrl}`, f, false); },
        },
          el('div', { class: 'f-icon' }, icon(iconForKind(fileKind(f.name, f.mime)), 16)),
          el('div', { class: 'f-info' }, el('div', { class: 'f-name' }, f.name), el('div', { class: 'f-meta' }, formatBytes(f.size))),
          el('a', { href: `.${f.downloadUrl}&from=${encodeURIComponent(state.deviceName)}`, download: f.name, class: 'btn btn-primary btn-sm' }, icon('download', 12), 'Save')
        ))
      ) : null,

      el('div', { class: 'radar-card' },
        el('div', { class: 'radar-head' },
          el('div', { class: 'radar-title' }, el('span', { class: 'radar-pulse' }), el('span', null, IS_GUEST ? 'Host' : `Devices (${nearby.length})`)),
          el('div', { class: 'row-inline', style: { gap: '6px' } },
            dl ? el('a', { href: dl.url, target: '_blank', rel: 'noopener', class: 'btn btn-ghost btn-sm' }, icon('download', 12), dl.label) : null,
            IS_NATIVE ? el('button', { class: 'btn btn-secondary btn-sm', disabled: state.scanning, onClick: () => runLanScan(false) }, icon('refresh', 12), state.scanning ? '…' : 'Scan') : null,
            !IS_GUEST ? el('button', { class: 'btn btn-primary btn-sm', onClick: () => switchTab('connections') }, 'Room Code') : null
          )
        ),
        IS_GUEST
          ? el('div', { class: 'radar-grid' },
              el('button', { type: 'button', class: 'radar-peer connected', onClick: () => switchTab('connections') },
                avatarEl(state.guestHostInfo.id, 46),
                el('div', { class: 'radar-peer-name' }, state.guestHostInfo.name),
                el('span', { class: 'badge ok' }, state.guestHostInfo.os)
              )
            )
          : nearby.length > 0
            ? el('div', { class: 'radar-grid' },
                nearby.map((p) => {
                  const isConn = p.kind === 'guest' || p.kind === 'rtc' || state.connectedPeers.has(p.id);
                  return el('button', {
                    type: 'button', class: `radar-peer${isConn ? ' connected' : ''}`,
                    onClick: () => {
                      if (state.pendingSendFiles.length > 0 && isConn) {
                        const files = state.pendingSendFiles.slice();
                        state.pendingSendFiles = [];
                        sendPickedFilesToTargets(files, [p], `pair:${p.id}`);
                      } else if (p.kind === 'native' && !state.connectedPeers.has(p.id)) {
                        connectToPeer(p, true);
                      } else {
                        state.activeFileTarget = `pair:${p.id}`;
                        switchTab('files');
                      }
                    },
                  },
                    avatarEl(p.id || p.name, 46),
                    el('div', { class: 'radar-peer-name' }, p.name),
                    el('span', { class: `badge${isConn ? ' ok' : ''}` }, p.kind === 'guest' ? 'Browser' : p.kind === 'rtc' ? 'Internet' : (isConn ? 'Paired' : p.os || 'App'))
                  );
                })
              )
            : el('div', { class: 'radar-empty' }, IS_WEB_MODE ? 'Tap "Room Code" to pair with any phone or PC using a 6-character code.' : 'No nearby devices yet. Tap Receive for a QR or Room Code to connect online.')
      )
    )
  );
}

/* ===========================
   VIEW: CONNECTIONS (6-Char Code Pairing + Couples + Groups ONLY)
   =========================== */
function renderConnections() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);
  const targets = getAllTargets();
  const codeInput = el('input', {
    type: 'text', class: 'input code-input-sm',
    placeholder: 'K7M-4P9', maxlength: '10',
  });
  codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && codeInput.value.trim()) joinInternetRoom(codeInput.value); });

  const roomCard = !IS_GUEST ? el('div', { class: 'radar-card' },
    el('div', { class: 'radar-head' },
      el('span', { class: 'radar-title' }, icon('globe', 14), ' Pair by 6-Character Code (Internet)'),
      IS_NATIVE ? el('button', { class: 'btn btn-ghost btn-sm', onClick: openManualIpModal }, icon('plus', 12), 'LAN IP') : null
    ),
    state.roomCode
      ? el('div', { class: 'room-code-box' },
          el('div', null,
            el('div', { class: 'conn-k' }, state.roomStatus === 'connected' ? 'Room Connected' : 'Share this code'),
            el('div', { class: 'room-code-big' }, state.roomCode)
          ),
          el('div', { class: 'row-inline', style: { gap: '6px' } },
            el('button', { class: 'btn btn-secondary btn-sm', onClick: async () => { await copyText(state.roomCode); showToast('Code copied', 'ok'); } }, icon('copy', 12), 'Copy'),
            el('button', { class: 'btn btn-ghost btn-sm', onClick: () => leaveInternetRoom(false) }, 'Leave')
          )
        )
      : el('div', { class: 'row-inline', style: { gap: '8px', flexWrap: 'wrap' } },
          el('button', { class: 'btn btn-primary btn-sm', onClick: () => joinInternetRoom(generateRoomCode()) }, icon('plus', 13), 'Create Code'),
          codeInput,
          el('button', { class: 'btn btn-secondary btn-sm', onClick: () => { if (codeInput.value.trim()) joinInternetRoom(codeInput.value); } }, 'Join')
        )
  ) : null;

  const pairCards = targets.map((p) => {
    const st = state.peerStats.get(p.name) || { sentCount: 0, sentBytes: 0, recvCount: 0, recvBytes: 0 };
    const scopeId = `pair:${p.id}`;
    const roomCount = (state.roomFiles.get(scopeId) || []).length;
    const isGuest = p.kind === 'guest';
    const isRtc = p.kind === 'rtc';
    return el('div', { class: 'conn-card online' },
      el('div', { class: 'conn-head' },
        avatarEl(p.id, 40),
        el('div', { class: 'conn-head-info' },
          el('div', { class: 'conn-name-row' },
            el('span', { class: 'conn-name' }, p.name),
            el('span', { class: 'badge ok' }, isGuest ? 'Browser' : isRtc ? 'Internet' : 'LAN')
          ),
          el('div', { class: 'conn-sub' }, `${p.os || 'Device'} · ${isRtc ? 'WebRTC P2P' : p.ip || 'Local Wi-Fi'}`)
        )
      ),
      el('div', { class: 'conn-meta-grid' },
        el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Latency'), el('span', { class: 'conn-v' }, p.latencyMs != null ? `${p.latencyMs} ms` : '—')),
        el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Room Files'), el('span', { class: 'conn-v' }, `${roomCount} isolated`)),
        el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Sent'), el('span', { class: 'conn-v' }, `${st.sentCount} · ${formatBytes(st.sentBytes)}`)),
        el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Received'), el('span', { class: 'conn-v' }, `${st.recvCount} · ${formatBytes(st.recvBytes)}`))
      ),
      el('div', { class: 'conn-actions' },
        el('button', { class: 'btn btn-primary btn-sm', onClick: () => { state.pendingTargetOverride = [p]; document.getElementById('picker-send-files').click(); } }, icon('send', 12), 'Send'),
        el('button', { class: 'btn btn-secondary btn-sm', onClick: () => { state.activeFileTarget = scopeId; switchTab('files'); } }, icon('folder', 12), 'Room'),
        !isGuest ? el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: async () => {
            if (isRtc) { p.rtc?.ping(); return; }
            try { p.latencyMs = await invoke('ping_peer', { peerUrl: p.url }); renderConnections(); } catch { showToast('Ping failed', 'warn'); }
          },
        }, icon('activity', 12)) : null,
        !isGuest ? el('button', { class: 'btn btn-ghost btn-sm', onClick: () => disconnectPeer(p.id) }, 'End') : null
      )
    );
  });

  const groupRows = state.groups.map((g) => {
    const online = targets.filter((t) => (g.memberIds || []).includes(t.id));
    const scopeId = `grp:${g.id}`;
    return el('div', { class: 'f-row' },
      el('div', { class: 'avatar-stack' }, ...(g.memberIds || []).slice(0, 3).map((mid) => avatarEl(mid, 28))),
      el('div', { class: 'f-info' },
        el('div', { class: 'f-name' }, g.name),
        el('div', { class: 'f-meta' }, `${online.length}/${(g.memberIds || []).length} online · ${(state.roomFiles.get(scopeId) || []).length} shared`)
      ),
      el('div', { class: 'f-acts' },
        el('button', { class: 'btn btn-primary btn-sm', onClick: () => { if (!online.length) return showToast('No group members online', 'warn'); state.pendingTargetOverride = online; state.pendingScopeOverride = scopeId; document.getElementById('picker-send-files').click(); } }, icon('send', 12)),
        el('button', { class: 'btn-icon', title: 'Open group room', onClick: () => { state.activeFileTarget = scopeId; switchTab('files'); } }, icon('folder', 13)),
        el('button', { class: 'btn-icon', title: 'Edit', onClick: () => openGroupEditorModal(g) }, icon('edit', 13)),
        el('button', { class: 'btn-icon', title: 'Delete', onClick: () => { clearRoomFiles(scopeId); state.groups = state.groups.filter((x) => x.id !== g.id); saveGroups(); renderConnections(); } }, icon('trash', 13))
      )
    );
  });

  stage.appendChild(
    el('div', { class: 'home-wrap' },
      roomCard,
      IS_GUEST
        ? el('div', { class: 'radar-card' },
            el('div', { class: 'radar-head' }, el('span', { class: 'radar-title' }, 'Connected Host')),
            el('div', { class: 'conn-kv' }, el('span', { class: 'conn-v' }, `${state.guestHostInfo.name} · ${state.guestHostInfo.os} · ${location.host}`))
          )
        : el('div', { class: 'radar-card' },
            el('div', { class: 'radar-head' }, el('span', { class: 'radar-title' }, `1-to-1 Couples (${targets.length})`)),
            pairCards.length ? el('div', { class: 'conn-list' }, ...pairCards) : el('div', { class: 'radar-empty' }, 'No active connections.')
          ),
      !IS_GUEST ? el('div', { class: 'radar-card' },
        el('div', { class: 'radar-head' },
          el('span', { class: 'radar-title' }, icon('users', 14), ` Group Rooms (${state.groups.length})`),
          el('button', { class: 'btn btn-secondary btn-sm', onClick: () => openGroupEditorModal(null) }, icon('plus', 12), 'New Group')
        ),
        groupRows.length ? el('div', { class: 'explorer-list' }, ...groupRows) : el('div', { class: 'radar-empty' }, 'Create a group to send files privately to multiple devices together.')
      ) : null
    )
  );
}

/* ===========================
   VIEW: FILES (Private Received + Strictly Isolated Room Tabs!)
   =========================== */
function filterAndSort(raw) {
  const q = state.searchQuery.trim().toLowerCase();
  let list = raw.filter((e) => {
    if (q && !e.name.toLowerCase().includes(q)) return false;
    if (state.fileCategory === 'all' || e.isDir) return true;
    const k = fileKind(e.name, e.mime);
    return state.fileCategory === 'other' ? !['image', 'video', 'doc', 'code'].includes(k) : k === state.fileCategory;
  });
  return list.slice().sort((a, b) => {
    if (Boolean(a.isDir) !== Boolean(b.isDir)) return a.isDir ? -1 : 1;
    if (state.fileSort === 'name') return a.name.localeCompare(b.name);
    if (state.fileSort === 'size') return (b.size || 0) - (a.size || 0);
    return (b.mtime || b.createdAt || 0) - (a.mtime || a.createdAt || 0);
  });
}

function renderFiles() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);
  const targets = getAllTargets();

  const roomTabs = [];
  for (const t of targets) {
    const scope = `pair:${t.id}`;
    roomTabs.push({ key: scope, label: t.name, iconName: 'lock' });
  }
  for (const g of state.groups) {
    roomTabs.push({ key: `grp:${g.id}`, label: g.name, iconName: 'users' });
  }

  const baseKey = IS_NATIVE ? 'received' : 'web-received';
  const tabsBar = el('div', { class: 'peer-tabs-bar', role: 'tablist' },
    el('button', {
      type: 'button', class: `peer-pill${state.activeFileTarget === baseKey ? ' active' : ''}`,
      onClick: () => { state.activeFileTarget = baseKey; state.localPath = '/'; state.localSelected.clear(); IS_NATIVE ? refreshLocalFiles() : renderFiles(); },
    }, icon('lock', 12), 'Received'),
    IS_NATIVE && state.perms.browse ? el('button', {
      type: 'button', class: `peer-pill${state.activeFileTarget === 'public' ? ' active' : ''}`,
      onClick: () => { state.activeFileTarget = 'public'; state.localPath = '/'; state.localSelected.clear(); refreshLocalFiles(); },
    }, icon('globe', 12), 'Public') : null,
    ...roomTabs.map((rt) => el('button', {
      type: 'button', class: `peer-pill${state.activeFileTarget === rt.key ? ' active' : ''}`,
      onClick: () => { state.activeFileTarget = rt.key; renderFiles(); },
    }, icon(rt.iconName, 12), rt.label))
  );

  const isLocalFolder = IS_NATIVE && (state.activeFileTarget === 'received' || state.activeFileTarget === 'public');
  const raw = isLocalFolder
    ? state.localEntries
    : (IS_GUEST && state.activeFileTarget === 'web-received'
        ? state.guestIncomingOffers.map((f) => ({ ...f, dir: 'recv' }))
        : (state.roomFiles.get(state.activeFileTarget) || []));
  const entries = filterAndSort(raw);
  const totalSize = entries.reduce((s, e) => s + (e.isDir ? 0 : (e.size || 0)), 0);

  const isRoom = state.activeFileTarget.startsWith('pair:') || state.activeFileTarget.startsWith('grp:');
  const openItem = (item) => {
    if (item.isDir && isLocalFolder) { state.localPath = item.path; state.localSelected.clear(); refreshLocalFiles(); return; }
    if (item.blob) {
      const u = URL.createObjectURL(item.blob);
      openUrlPreview(u, u, item, false, null, true);
    } else if (item.previewUrl) {
      openUrlPreview(`.${item.previewUrl}`, `.${item.downloadUrl}`, item, false);
    } else if (isLocalFolder || item.relPath) {
      const rel = isLocalFolder ? fullLocalRel(item.path) : item.relPath;
      openUrlPreview(localPreviewUrl(rel, false), localPreviewUrl(rel, true), item, true, rel);
    }
  };

  const listBody = !entries.length
    ? el('div', { class: 'radar-empty' }, isRoom ? 'Nothing shared in this room yet. Hidden from all other devices and rooms.' : 'No received files yet.')
    : state.fileViewMode === 'grid'
      ? el('div', { class: 'files-grid' },
          ...entries.map((item) => {
            const k = item.isDir ? 'dir' : fileKind(item.name, item.mime);
            const rel = isLocalFolder ? fullLocalRel(item.path) : item.relPath;
            const thumb = !item.isDir && k === 'image' ? (item.blob ? URL.createObjectURL(item.blob) : rel ? localPreviewUrl(rel) : '') : '';
            return el('div', {
              class: `f-card${state.localSelected.has(item.path || item.id) ? ' selected' : ''}`,
              onClick: (ev) => {
                if (ev.target.closest('input,button')) return;
                openItem(item);
              },
            },
              el('div', { class: 'f-card-top' },
                isLocalFolder ? el('input', {
                  type: 'checkbox', class: 'row-check', checked: state.localSelected.has(item.path),
                  onChange: (ev) => { ev.target.checked ? state.localSelected.add(item.path) : state.localSelected.delete(item.path); renderFiles(); },
                }) : el('span', { class: 'badge' }, item.dir === 'sent' ? 'Sent' : 'Recv')
              ),
              el('div', { class: 'f-card-thumb' }, thumb ? el('img', { src: thumb, alt: item.name, loading: 'lazy' }) : icon(iconForKind(k), 26)),
              el('div', { class: 'f-card-name', title: item.name }, item.name),
              el('div', { class: 'f-card-meta' }, el('span', null, item.isDir ? 'Folder' : formatBytes(item.size)))
            );
          })
        )
      : el('div', { class: 'explorer-list' },
          ...entries.map((item) => {
            const k = item.isDir ? 'dir' : fileKind(item.name, item.mime);
            const key = item.path || item.id;
            return el('div', {
              class: `f-row${state.localSelected.has(key) ? ' selected' : ''}`,
              onClick: (ev) => { if (!ev.target.closest('input,button,a')) openItem(item); },
            },
              isLocalFolder ? el('input', {
                type: 'checkbox', class: 'row-check', checked: state.localSelected.has(item.path),
                onChange: (ev) => { ev.target.checked ? state.localSelected.add(item.path) : state.localSelected.delete(item.path); renderFiles(); },
              }) : null,
              el('div', { class: `f-icon${item.isDir ? ' dir' : ''}` }, icon(iconForKind(k), 16)),
              el('div', { class: 'f-info' },
                el('div', { class: 'f-name', title: item.name }, item.name),
                el('div', { class: 'f-meta' }, item.isDir ? 'Folder' : `${formatBytes(item.size)}${item.dir ? ` · ${item.dir === 'sent' ? 'Sent' : 'Received'}` : ''}`)
              ),
              el('div', { class: 'f-acts' },
                isLocalFolder && !item.isDir && targets.length > 0 ? el('button', {
                  class: 'btn-icon', title: 'Send…',
                  onClick: () => openSendTargetModal([fullLocalRel(item.path)]),
                }, icon('send', 14)) : null,
                item.blob ? el('button', { class: 'btn-icon', title: 'Save', onClick: () => downloadBlob(item.blob, item.name) }, icon('download', 14)) : null
              )
            );
          })
        );

  const selBar = isLocalFolder && state.localSelected.size > 0 ? el('div', { class: 'selection-strip' },
    el('span', null, `${state.localSelected.size} selected`),
    el('div', { class: 'row-inline', style: { gap: '6px' } },
      targets.length > 0 ? el('button', {
        class: 'btn btn-primary btn-sm',
        onClick: () => openSendTargetModal(Array.from(state.localSelected).map((p) => fullLocalRel(p))),
      }, icon('send', 12), 'Send to…') : null,
      el('button', { class: 'btn btn-ghost btn-sm', onClick: () => { state.localSelected.clear(); renderFiles(); } }, 'Clear')
    )
  ) : null;

  stage.appendChild(
    el('div', { class: 'files-shell' },
      tabsBar,
      el('div', { class: 'explorer-card' },
        el('div', { class: 'explorer-bar' },
          el('div', { class: 'cat-pills' },
            ...[['all', 'All'], ['image', 'Photos'], ['video', 'Videos'], ['doc', 'Docs'], ['code', 'Code']].map(([k, lbl]) =>
              el('button', { type: 'button', class: `cat-pill${state.fileCategory === k ? ' active' : ''}`, onClick: () => { state.fileCategory = k; renderFiles(); } }, lbl)
            )
          ),
          el('div', { class: 'row-inline', style: { gap: '6px' } },
            el('input', { type: 'search', class: 'input', style: { width: '115px', padding: '4px 8px', fontSize: 'var(--text-xs)' }, placeholder: 'Search…', value: state.searchQuery, onInput: (e) => { state.searchQuery = e.target.value; renderFiles(); } }),
            el('button', { class: 'btn-icon', title: 'Toggle grid/list', onClick: () => { state.fileViewMode = state.fileViewMode === 'grid' ? 'list' : 'grid'; try { localStorage.setItem('fero.viewMode', JSON.stringify(state.fileViewMode)); } catch {} renderFiles(); } }, icon(state.fileViewMode === 'grid' ? 'list' : 'grid', 14)),
            isRoom ? el('button', { class: 'btn btn-ghost btn-sm', onClick: () => { clearRoomFiles(state.activeFileTarget); renderFiles(); } }, 'Clear room') : null,
            isLocalFolder && isTauriDesktop() ? el('button', { class: 'btn-icon', title: 'Open folder', onClick: () => invoke('open_share_folder', { subfolder: state.activeFileTarget === 'public' ? 'Public' : 'Received' }).catch(() => {}) }, icon('folder', 14)) : null
          )
        ),
        selBar,
        listBody,
        el('div', { class: 'files-footer-bar' },
          el('span', null, `${entries.length} items · ${formatBytes(totalSize)}`),
          el('span', null, isRoom ? 'Isolated to this room · resets on close' : 'Private — never exposed to other devices')
        )
      )
    )
  );
}

/* ===========================
   VIEW: TRANSFERS (Zero duplicate hero card!)
   =========================== */
function renderTransfersTab() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);
  const body = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } });
  renderTransfersList(body, getTransfersSorted(), {
    onOpenFolder: () => { if (IS_NATIVE) invoke('open_share_folder', { subfolder: 'Received' }).catch(() => {}); },
  });
  stage.appendChild(
    el('div', { class: 'home-wrap' },
      el('div', { class: 'row-between' },
        el('strong', { style: { fontSize: 'var(--text-sm)' } }, 'Transfers'),
        el('div', { class: 'row-inline', style: { gap: '6px' } },
          IS_NATIVE && isTauriDesktop() ? el('button', { class: 'btn btn-secondary btn-sm', onClick: () => invoke('open_share_folder', { subfolder: 'Received' }).catch(() => {}) }, icon('folder', 12), 'Received') : null,
          el('button', { class: 'btn btn-ghost btn-sm', onClick: () => { for (const [id, t] of state.transfers) if (t.status !== 'active') state.transfers.delete(id); updateTransferBadges(); renderTransfersTab(); } }, 'Clear done')
        )
      ),
      body
    )
  );
}

/* ===========================
   VIEW: WEBSITE LANDING (With Primary Web Internet Mode!)
   =========================== */
function renderLanding() {
  for (const id of ['nav-home', 'nav-connections', 'nav-files', 'btn-transfers', 'btn-settings', 'mobile-nav']) {
    document.getElementById(id)?.classList.add('hidden');
  }
  const stage = document.getElementById('main-stage');
  clearEl(stage);
  const base = `https://github.com/ShyamRaval/Fero/releases/download/v${APP_VERSION}`;
  const dlBtn = (label, sub, url) => el('a', {
    href: url, target: '_blank', rel: 'noopener', class: 'hero-card', style: { minHeight: 'auto', padding: '14px' },
  }, el('strong', null, label), el('span', { class: 'hint' }, sub));

  stage.appendChild(
    el('div', { class: 'landing-wrap' },
      el('img', { src: './icons/icon.svg', alt: 'Fero', class: 'landing-logo' }),
      el('h1', { class: 'landing-title' }, 'Fero'),
      el('p', { class: 'landing-sub' }, 'Private, direct file sharing on Wi-Fi or across the Internet with a 6-character code.'),
      el('button', {
        type: 'button', class: 'web-cta-card',
        onClick: () => { location.search = '?web=1'; },
      },
        el('div', null,
          el('strong', { style: { fontSize: '1.05rem', display: 'block' } }, 'Use on Web (Internet Transfer)'),
          el('span', { class: 'web-cta-sub' }, 'No install · Enter a 6-char code like K7M-4P9')
        ),
        icon('globe', 24)
      ),
      el('div', { class: 'dl-grid' },
        dlBtn('Android', 'ARM64 APK', `${base}/Fero-v${APP_VERSION}-android-arm64.apk`),
        dlBtn('Windows', 'x64 Installer', `${base}/Fero_${APP_VERSION}_x64-setup.exe`),
        dlBtn('macOS', 'Apple Silicon DMG', `${base}/Fero_${APP_VERSION}_aarch64.dmg`),
        dlBtn('Linux', 'AMD64 AppImage', `${base}/Fero_${APP_VERSION}_amd64.AppImage`)
      ),
      el('a', { href: RELEASE_LATEST_PAGE, target: '_blank', rel: 'noopener', class: 'hint' }, `All v${APP_VERSION} downloads →`)
    )
  );
}

/* Modals */
function openUrlPreview(previewUrl, downloadUrl, item, isLocal, fullRel, revokeOnClose = false) {
  const kind = fileKind(item.name, item.mime);
  const close = () => { if (revokeOnClose) URL.revokeObjectURL(previewUrl); bd.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);

  let mediaEl;
  if (kind === 'image') mediaEl = el('img', { src: previewUrl, alt: item.name });
  else if (kind === 'video') mediaEl = el('video', { src: previewUrl, controls: true });
  else if (kind === 'audio') mediaEl = el('audio', { src: previewUrl, controls: true });
  else if ((item.mime || '').includes('pdf') || item.name.toLowerCase().endsWith('.pdf')) mediaEl = el('iframe', { src: previewUrl, title: item.name, style: { width: '100%', height: '60vh', border: '0' } });
  else if (isTextLike(item.name, item.mime) && (item.size || 0) < 512 * 1024) {
    const pre = el('pre', { class: 'preview-text' }, 'Loading…');
    fetch(previewUrl).then((r) => r.text()).then((t) => { pre.textContent = t; }).catch(() => { pre.textContent = 'Preview unavailable.'; });
    mediaEl = pre;
  } else {
    mediaEl = el('div', { class: 'radar-empty' }, 'No inline preview. Save or open with your device app.');
  }

  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog' },
      el('div', { class: 'modal-header' },
        el('div', { style: { minWidth: 0 } }, el('h2', { class: 'modal-title', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.name)),
        el('button', { class: 'btn-icon', 'aria-label': 'Close preview', onClick: close }, icon('x', 18))
      ),
      el('div', { class: 'modal-body' }, el('div', { class: 'preview-stage' }, mediaEl)),
      el('div', { class: 'modal-footer' },
        isLocal && IS_NATIVE && isTauriDesktop() ? el('button', { class: 'btn btn-secondary btn-sm', onClick: () => invoke('open_local_file', { path: fullRel }).catch((e) => showToast(String(e), 'info')) }, 'Open with app') : null,
        downloadUrl ? el('a', { href: downloadUrl, download: item.name, class: 'btn btn-primary btn-sm' }, icon('download', 13), 'Save') : null,
        el('button', { class: 'btn btn-ghost btn-sm', onClick: close }, 'Close')
      )
    )
  );
  document.body.appendChild(bd);
}

function openReceiveQrModal() {
  const lanUrl = state.lanInfo?.lanUrl || '';
  const close = () => { bd.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  const qrBox = el('div', { class: 'qr-box qr-box-lg' });
  if (lanUrl) { const qr = createQrSvgElement(lanUrl, 2); if (qr) qrBox.appendChild(qr.svg); }
  else qrBox.appendChild(el('span', { class: 'hint' }, 'Starting…'));
  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog narrow' },
      el('div', { class: 'modal-header' }, el('h2', { class: 'modal-title' }, 'Receive'), el('button', { class: 'btn-icon', onClick: close }, icon('x', 18))),
      el('div', { class: 'modal-body', style: { alignItems: 'center', textAlign: 'center' } },
        qrBox,
        el('div', { class: 'web-join-url', style: { width: '100%' } }, lanUrl || 'Starting…'),
        el('p', { class: 'hint', style: { margin: 0 } }, 'Scan with any device on the same Wi-Fi. Received files auto-save privately to Received/.'),
        lanUrl ? el('button', { class: 'btn btn-primary btn-sm', onClick: async () => { await copyText(lanUrl); showToast('Link copied', 'ok'); } }, icon('copy', 12), 'Copy link') : null
      )
    )
  );
  document.body.appendChild(bd);
}

function openManualIpModal() {
  const close = () => bd.remove();
  const inp = el('input', { type: 'text', class: 'input mono', placeholder: '192.168.1.42:4183' });
  const submit = async () => { try { const u = normalizePeerUrl(inp.value); close(); await connectToPeer(u, true); } catch (e) { showToast(e.message, 'warn'); } };
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog narrow' },
      el('div', { class: 'modal-header' }, el('h2', { class: 'modal-title' }, 'Connect by LAN IP'), el('button', { class: 'btn-icon', onClick: close }, icon('x', 18))),
      el('div', { class: 'modal-body' }, inp),
      el('div', { class: 'modal-footer' }, el('button', { class: 'btn btn-ghost btn-sm', onClick: close }, 'Cancel'), el('button', { class: 'btn btn-primary btn-sm', onClick: submit }, 'Connect'))
    )
  );
  document.body.appendChild(bd);
  setTimeout(() => inp.focus(), 40);
}

function openGroupEditorModal(existing) {
  const close = () => bd.remove();
  const nameInput = el('input', { type: 'text', class: 'input', placeholder: 'Group name', value: existing?.name || '' });
  const picked = new Set(existing?.memberIds || []);
  const targets = getAllTargets();
  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog narrow' },
      el('div', { class: 'modal-header' }, el('h2', { class: 'modal-title' }, existing ? 'Edit Group' : 'New Group'), el('button', { class: 'btn-icon', onClick: close }, icon('x', 18))),
      el('div', { class: 'modal-body' },
        nameInput,
        targets.length
          ? el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, ...targets.map((t) =>
              el('label', { class: 'member-pick-row' },
                el('input', { type: 'checkbox', class: 'row-check', checked: picked.has(t.id), onChange: (e) => e.target.checked ? picked.add(t.id) : picked.delete(t.id) }),
                avatarEl(t.id, 28),
                el('span', { class: 'f-name' }, t.name)
              )
            ))
          : el('span', { class: 'hint' }, 'Connect devices first to add them.')
      ),
      el('div', { class: 'modal-footer' },
        el('button', { class: 'btn btn-ghost btn-sm', onClick: close }, 'Cancel'),
        el('button', {
          class: 'btn btn-primary btn-sm',
          onClick: () => {
            const name = nameInput.value.trim();
            if (!name) return;
            if (existing) { existing.name = name; existing.memberIds = Array.from(picked); }
            else state.groups.push({ id: `grp-${Date.now()}`, name, memberIds: Array.from(picked) });
            saveGroups(); close(); renderConnections();
          },
        }, 'Save')
      )
    )
  );
  document.body.appendChild(bd);
}

function openSendTargetModal(relPaths) {
  const targets = getAllTargets();
  if (!targets.length) return showToast('Connect a device first', 'warn');
  const close = () => bd.remove();
  const grpBtns = state.groups.map((g) => el('button', {
    class: 'btn btn-secondary btn-sm',
    onClick: () => {
      const mem = targets.filter((t) => (g.memberIds || []).includes(t.id));
      if (!mem.length) return showToast('No online members', 'warn');
      close();
      sendLocalPathsToTargets(relPaths, mem, `grp:${g.id}`);
    },
  }, icon('users', 12), g.name));
  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog narrow' },
      el('div', { class: 'modal-header' }, el('h2', { class: 'modal-title' }, `Send ${relPaths.length} file(s)`), el('button', { class: 'btn-icon', onClick: close }, icon('x', 18))),
      el('div', { class: 'modal-body' },
        ...targets.map((t) => el('button', {
          type: 'button', class: 'member-pick-row', style: { width: '100%' },
          onClick: () => { close(); sendLocalPathsToTargets(relPaths, [t], `pair:${t.id}`); },
        }, avatarEl(t.id, 30), el('span', { class: 'f-name' }, t.name), el('span', { class: 'badge' }, t.kind === 'guest' ? 'Browser' : t.kind === 'rtc' ? 'Internet' : 'LAN'))),
        grpBtns.length ? el('div', { class: 'divider' }) : null,
        grpBtns.length ? el('div', { class: 'row-inline', style: { flexWrap: 'wrap', gap: '6px' } }, ...grpBtns) : null
      )
    )
  );
  document.body.appendChild(bd);
}

function openSettingsModal() {
  const close = () => bd.remove();
  const nameInput = el('input', { type: 'text', class: 'input', value: state.deviceName, maxlength: '48' });
  const themeSeg = el('div', { class: 'seg' },
    ['dark', 'light', 'system'].map((mode) =>
      el('button', {
        type: 'button', class: state.theme === mode ? 'active' : '',
        onClick: () => {
          state.theme = mode; applyTheme();
          try { localStorage.setItem('fero.theme', JSON.stringify(mode)); } catch {}
          if (IS_NATIVE) invoke('set_prefs', { theme: mode }).catch(() => {});
          for (const b of themeSeg.children) b.classList.remove('active');
          themeSeg.children[['dark', 'light', 'system'].indexOf(mode)]?.classList.add('active');
        },
      }, mode[0].toUpperCase() + mode.slice(1))
    )
  );
  let taps = 0, tmr = null;
  const onVerTap = () => {
    taps++; clearTimeout(tmr); tmr = setTimeout(() => { taps = 0; }, 2200);
    if (taps >= 7) { taps = 0; state.devUnlocked = true; devtools?.open(); close(); showToast('Developer options unlocked', 'ok'); }
  };

  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog narrow' },
      el('div', { class: 'modal-header' }, el('h2', { class: 'modal-title' }, 'Settings'), el('button', { class: 'btn-icon', onClick: close }, icon('x', 18))),
      el('div', { class: 'modal-body' },
        el('div', { class: 'field' },
          el('label', null, 'Device Name'),
          el('div', { class: 'row-inline', style: { flexWrap: 'nowrap' } },
            nameInput,
            el('button', {
              class: 'btn btn-secondary btn-sm',
              onClick: async () => {
                const v = nameInput.value.trim(); if (!v) return;
                if (IS_NATIVE) await invoke('set_device_name', { name: v }).catch((e) => showToast(String(e), 'error'));
                else try { localStorage.setItem('fero.clientName', v); } catch {}
                state.deviceName = v; renderCurrent(); showToast('Saved', 'ok');
              },
            }, 'Save')
          )
        ),
        el('div', { class: 'field' }, el('label', null, 'Appearance'), themeSeg),
        !IS_NATIVE ? el('div', { class: 'switch-row' },
          el('div', { class: 'switch-info' }, el('span', { class: 'switch-title' }, 'Auto-save received files'), el('span', { class: 'switch-desc' }, 'Triggers save automatically on arrival.')),
          el('label', { class: 'switch' },
            el('input', { type: 'checkbox', checked: Boolean(state.autoSaveWeb), onChange: (e) => { state.autoSaveWeb = e.target.checked; try { localStorage.setItem('fero.autoSaveWeb', JSON.stringify(state.autoSaveWeb)); } catch {} } }),
            el('span', { class: 'switch-track' })
          )
        ) : null,
        !IS_NATIVE && typeof window.showDirectoryPicker === 'function' ? el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: async () => {
            try { state.roomDirHandle = await window.showDirectoryPicker({ mode: 'readwrite' }); showToast('Auto-save folder set!', 'ok'); } catch {}
          },
        }, icon('folder', 13), 'Choose Auto-Save Folder') : null,
        IS_NATIVE ? el('div', { class: 'switch-row' },
          el('div', { class: 'switch-info' }, el('span', { class: 'switch-title' }, 'Optional Public Folder'), el('span', { class: 'switch-desc' }, 'Off by default. Received/ is always private.')),
          el('label', { class: 'switch' },
            el('input', { type: 'checkbox', checked: Boolean(state.perms.browse), onChange: async (e) => { state.perms.browse = e.target.checked; await invoke('set_perms', { perms: state.perms }).catch(() => {}); renderCurrent(); } }),
            el('span', { class: 'switch-track' })
          )
        ) : null,
        el('div', { class: 'switch-row' },
          el('div', { class: 'switch-info' }, el('span', { class: 'switch-title' }, 'Idle auto-pause'), el('span', { class: 'switch-desc' }, 'Closes Internet rooms & pauses LAN.')),
          el('select', { class: 'select-sm', value: String(state.idleTimeoutMins), onChange: (e) => { state.idleTimeoutMins = Number(e.target.value); try { localStorage.setItem('fero.idleMins', JSON.stringify(state.idleTimeoutMins)); } catch {} } },
            el('option', { value: '5' }, '5 min'), el('option', { value: '15' }, '15 min'), el('option', { value: '30' }, '30 min'), el('option', { value: '0' }, 'Never')
          )
        ),
        state.devUnlocked ? el('div', { class: 'switch-row' },
          el('div', { class: 'switch-info' }, el('span', { class: 'switch-title' }, 'Developer options'), el('span', { class: 'switch-desc' }, 'Turn off to hide diagnostics.')),
          el('label', { class: 'switch' },
            el('input', { type: 'checkbox', checked: Boolean(state.devMode), onChange: (e) => { if (!e.target.checked) { state.devMode = false; state.devUnlocked = false; devtools?.close(); close(); } } }),
            el('span', { class: 'switch-track' })
          )
        ) : null,
        el('div', { class: 'divider' }),
        el('div', { class: 'about-row' },
          el('span', null, 'About Fero'),
          el('button', { type: 'button', class: 'about-version-btn mono', onClick: onVerTap }, `v${APP_VERSION}`)
        )
      ),
      el('div', { class: 'modal-footer' }, el('button', { class: 'btn btn-primary btn-sm', onClick: close }, 'Done'))
    )
  );
  document.body.appendChild(bd);
}

/* Global bindings & Bootstrap */
function bindGlobalEvents() {
  for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.addEventListener(ev, touchActivity, { passive: true });
  document.getElementById('btn-status-pill')?.addEventListener('click', () => { if (IS_NATIVE || IS_GUEST || IS_WEB_MODE) switchTab('connections'); });
  document.getElementById('nav-home')?.addEventListener('click', () => switchTab('home'));
  document.getElementById('nav-connections')?.addEventListener('click', () => switchTab('connections'));
  document.getElementById('nav-files')?.addEventListener('click', () => switchTab('files'));
  document.getElementById('btn-transfers')?.addEventListener('click', () => switchTab('transfers'));
  document.getElementById('btn-settings')?.addEventListener('click', openSettingsModal);
  document.getElementById('mnav-home')?.addEventListener('click', () => switchTab('home'));
  document.getElementById('mnav-connections')?.addEventListener('click', () => switchTab('connections'));
  document.getElementById('mnav-files')?.addEventListener('click', () => switchTab('files'));
  document.getElementById('mnav-transfers')?.addEventListener('click', () => switchTab('transfers'));
  document.getElementById('btn-idle-action')?.addEventListener('click', async () => {
    touchActivity();
    if (state.lanPaused && IS_NATIVE) {
      state.lanInfo = await invoke('set_lan_paused', { paused: false }).catch(() => state.lanInfo);
      state.lanPaused = false;
    }
    updateIdleBanner(); updateStatusPill(); renderCurrent();
  });
  document.getElementById('btn-update-action')?.addEventListener('click', async () => {
    const rel = state.availableRelease; if (!rel) return;
    if (rel.source === 'tauri' && isTauriDesktop()) { try { await installTauriUpdate(); } catch { window.open(rel.url || RELEASE_LATEST_PAGE, '_blank', 'noopener'); } }
    else window.open(rel.url || RELEASE_LATEST_PAGE, '_blank', 'noopener');
  });
  document.getElementById('btn-update-dismiss')?.addEventListener('click', () => document.getElementById('update-banner')?.classList.add('hidden'));

  document.getElementById('picker-send-files')?.addEventListener('change', async (ev) => {
    const files = Array.from(ev.target.files || []); ev.target.value = '';
    if (!files.length) return;
    const targets = state.pendingTargetOverride || getAllTargets();
    const scope = state.pendingScopeOverride || '';
    state.pendingTargetOverride = null;
    state.pendingScopeOverride = '';
    if (targets.length) await sendPickedFilesToTargets(files, targets, scope);
    else { state.pendingSendFiles = files; switchTab('home'); showToast('Tap a device or connect by code', 'info'); }
  });
  document.getElementById('picker-guest-upload')?.addEventListener('change', async (ev) => {
    const files = Array.from(ev.target.files || []); ev.target.value = '';
    if (!files.length) return;
    switchTab('transfers');
    for (const f of files) await uploadFileToUrl(location.origin, state.guestHostInfo.name, f).catch((e) => showToast(e.message, 'error'));
  });
}

async function initGuestSse() {
  if (typeof EventSource === 'undefined') return;
  const qs = `id=${encodeURIComponent(state.deviceId)}&name=${encodeURIComponent(state.deviceName)}&os=${encodeURIComponent(state.os)}&ua=${encodeURIComponent(state.browserLabel)}`;
  guestEventSource = new EventSource(`./api/events?${qs}`);
  guestEventSource.addEventListener('ready', (ev) => {
    try {
      const d = JSON.parse(ev.data);
      Object.assign(state.guestHostInfo, { name: d.hostName || GUEST_HOST_NAME, id: d.hostId || GUEST_HOST_ID, os: d.hostOs || GUEST_HOST_OS, version: d.hostVersion || GUEST_HOST_VER, publicEnabled: Boolean(d.publicEnabled), lanPaused: Boolean(d.lanPaused) });
      updateStatusPill(); renderCurrent();
    } catch {}
  });
  guestEventSource.addEventListener('incoming-files', (ev) => {
    try {
      const d = JSON.parse(ev.data);
      for (const f of d.files || []) {
        if (!state.guestIncomingOffers.some((x) => x.token === f.token)) {
          state.guestIncomingOffers.unshift({ ...f, fromName: d.fromName || GUEST_HOST_NAME });
          autoTriggerUrlSave(`.${f.downloadUrl}&from=${encodeURIComponent(state.deviceName)}`, f.name);
        }
      }
      showToast(`Received ${(d.files || []).length} file(s)`, 'ok');
      renderCurrent();
    } catch {}
  });
  guestEventSource.addEventListener('offers-cleared', () => { state.guestIncomingOffers = []; renderCurrent(); });
}

async function start() {
  initIcons();
  applyTheme();
  bindGlobalEvents();
  startIdleMonitor();

  if (IS_GUEST || IS_WEB_MODE) {
    document.getElementById('mobile-nav')?.classList.remove('hidden');
    if (IS_GUEST) await initGuestSse();
    updateStatusPill();
    renderHome();
    return;
  }
  if (!IS_NATIVE) {
    renderLanding();
    return;
  }

  document.getElementById('mobile-nav')?.classList.remove('hidden');
  try {
    const boot = await invoke('get_app_state');
    Object.assign(state, {
      deviceId: boot.deviceId, deviceName: boot.deviceName, os: boot.os,
      shareDir: boot.shareDir, shareDirName: boot.shareDirName,
      publicDir: boot.publicDir || '', receivedDir: boot.receivedDir || '',
      localPreviewToken: boot.localPreviewToken || '', perms: boot.perms || state.perms,
      theme: boot.theme || 'dark', autoCheckUpdates: Boolean(boot.autoCheckUpdates),
      lanInfo: boot.lanInfo || null, lanPaused: Boolean(boot.lanInfo?.lanPaused),
    });
    applyTheme();
  } catch (err) { showToast(`Startup warning: ${err}`, 'warn'); }

  devtools = new DevToolsPanel(document.getElementById('devtools-dock'), {
    appVersion: APP_VERSION,
    getSnapshot: () => ({ deviceName: state.deviceName, lanUrl: state.lanInfo?.lanUrl || '', roomCode: state.roomCode, peers: getAllTargets().length }),
    onScanNow: () => runLanScan(false),
    onClose: () => { state.devMode = false; devtools?.close(); },
    onLock: () => { state.devMode = false; state.devUnlocked = false; devtools?.close(); },
    onToast: (m, k) => showToast(m, k),
  });

  updateStatusPill();
  renderHome();
  await refreshLocalFiles();

  listen('fero://lan-ready', (ev) => { state.lanInfo = ev.payload; updateStatusPill(); });
  listen('fero://mdns-peers', (ev) => {
    state.mdnsPeers.clear();
    for (const p of ev.payload || []) if (p.id && p.id !== state.deviceId) state.mdnsPeers.set(p.id, p);
    if (state.tab === 'home') renderHome();
  });
  listen('fero://peer-hello', (ev) => {
    const p = ev.payload;
    if (!p?.id || p.id === state.deviceId || state.connectedPeers.has(p.id)) return;
    let ip = '', port = 4183;
    try { const u = new URL(p.url); ip = u.hostname; port = Number(u.port || 4183); } catch {}
    state.connectedPeers.set(p.id, { id: p.id, name: p.name, os: p.os || 'Device', url: p.url, ip, port, connectedAt: Date.now(), latencyMs: null, perms: { browse: false, upload: true, delete: false } });
    showToast(`${p.name} connected`, 'ok');
    updateStatusPill(); renderCurrent();
  });
  listen('fero://guest-peers', (ev) => {
    const prev = new Set(state.guestPeers.map((g) => g.id));
    state.guestPeers = ev.payload?.peers || [];
    for (const g of state.guestPeers) if (!prev.has(g.id)) showToast(`${g.name} joined`, 'ok');
    updateStatusPill();
    if (state.tab === 'home' || state.tab === 'connections') renderCurrent();
  });
  listen('fero://session-shares', (ev) => { state.sessionShares = ev.payload || []; });
  listen('fero://transfer', (ev) => upsertTransfer(ev.payload));
  listen('fero://files-changed', () => refreshLocalFiles());

  runLanScan(true);
  scanTimer = setInterval(() => { if (!state.lanPaused && state.tab === 'home') runLanScan(true); }, 18000);

  if (state.autoCheckUpdates) {
    setTimeout(async () => {
      const rel = await checkForAppUpdate(APP_VERSION);
      if (rel.available) {
        state.availableRelease = rel;
        document.getElementById('update-banner-text').textContent = `Fero v${rel.version} is available.`;
        document.getElementById('btn-update-action').textContent = rel.source === 'tauri' ? 'Update & Restart' : 'Download';
        document.getElementById('update-banner')?.classList.remove('hidden');
      }
    }, 2500);
  }
  logger.info('app', `Fero v${APP_VERSION} initialized`);
}

start().catch((err) => { console.error(err); showToast('Start failed: ' + err, 'error', 6000); });
