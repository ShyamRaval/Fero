/* Fero v2.3.0 — Native LAN, Targeted Browser Guests, Short-Code WebRTC, Privacy-First File Sharing */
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

const APP_VERSION = '2.3.0';
const LARGE_INTERNET_BYTES = 100 * 1024 * 1024; // 100 MB warning threshold
const IS_NATIVE = isTauriRuntime();
const IS_GUEST = Boolean(document.querySelector('meta[name="fero-guest"]'));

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

function getOrCreateGuestIdentity() {
  const info = detectClientInfo();
  let id = '';
  let name = '';
  try {
    id = sessionStorage.getItem('fero.guestId') || '';
    name = localStorage.getItem('fero.guestName') || '';
  } catch { /* noop */ }
  if (!id) {
    id = `guest-${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-4)}`;
    try { sessionStorage.setItem('fero.guestId', id); } catch { /* noop */ }
  }
  if (!name) {
    name = `${generateDeviceName(id).split('·')[0].trim()} (${info.os})`;
    try { localStorage.setItem('fero.guestName', name); } catch { /* noop */ }
  }
  return { id, name, os: info.os, browser: info.browser };
}

function detectOsDownload() {
  const ua = navigator.userAgent || '';
  const base = `https://github.com/ShyamRaval/Fero/releases/download/v${APP_VERSION}`;
  if (/android/i.test(ua)) return { os: 'Android', label: 'Get Android App', url: `${base}/Fero-v${APP_VERSION}-android-arm64.apk` };
  if (/windows|win32|win64/i.test(ua)) return { os: 'Windows', label: 'Get Windows App', url: `${base}/Fero_${APP_VERSION}_x64-setup.exe` };
  if (/macintosh|mac os x/i.test(ua)) return { os: 'macOS', label: 'Get macOS App', url: `${base}/Fero_${APP_VERSION}_aarch64.dmg` };
  if (/linux/i.test(ua)) return { os: 'Linux', label: 'Get Linux App', url: `${base}/Fero_${APP_VERSION}_amd64.AppImage` };
  return { os: 'All devices', label: 'Download Fero', url: RELEASE_LATEST_PAGE };
}

function loadJsonStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

/* Shared Application State */
const guestIdent = IS_GUEST ? getOrCreateGuestIdentity() : null;
const state = {
  // Identity & config
  deviceId: guestIdent?.id || '',
  deviceName: guestIdent?.name || 'Fero',
  os: guestIdent?.os || 'Device',
  browserLabel: guestIdent?.browser || 'Fero App',
  shareDir: '',
  shareDirName: 'Fero',
  publicDir: '',
  receivedDir: '',
  localPreviewToken: '',
  perms: { browse: false, upload: true, delete: false },
  theme: loadJsonStorage('fero.theme', 'dark'),
  autoCheckUpdates: IS_NATIVE,
  devUnlocked: false,
  devMode: false,

  // Session-only internet transfer (strictly OFF by default, never persisted!)
  internetTransfer: false,
  idleTimeoutMins: Number(loadJsonStorage('fero.idleMins', 15)),
  lastActivityAt: Date.now(),
  idleWarned: false,
  lanPaused: false,

  // Network & discovery
  lanInfo: null,
  guestPeers: [],            // browser guests tracked by Rust SSE
  mdnsPeers: new Map(),      // id -> { id, name, os, host, port, url, source:'mDNS' }
  scanPeers: new Map(),      // id -> { id, name, os, url, source:'LAN Scan' }
  connectedPeers: new Map(), // id -> native peer record
  rtcPeers: new Map(),       // id -> WebRtcSession
  rtcPendingOffer: null,     // temporary session awaiting answer
  rtcOfferCode: '',
  rtcAnswerCode: '',
  sessionShares: [],         // SharedOffer[] from Rust
  peerStats: new Map(),      // peerKey -> { sentCount, sentBytes, recvCount, recvBytes, lastSpeedBps }
  groups: loadJsonStorage('fero.groups', []),
  scanning: false,

  // Guest-specific
  guestHostInfo: {
    id: GUEST_HOST_ID,
    name: GUEST_HOST_NAME,
    os: GUEST_HOST_OS,
    version: GUEST_HOST_VER,
    publicEnabled: false,
    lanPaused: false,
    connectedAt: Date.now(),
    latencyMs: null,
  },
  guestIncomingOffers: [],   // files pushed by host to this guest via SSE

  // Navigation
  tab: 'home',               // 'home' | 'connections' | 'files' | 'transfers'
  activeFileTarget: 'received', // 'received' | 'public' | 'session' | peerId
  localPath: '/',            // relative to Received/ or Public/
  localEntries: [],
  localLoading: false,
  localError: null,
  localSelected: new Set(),
  searchQuery: '',
  fileCategory: 'all',       // 'all' | 'image' | 'video' | 'doc' | 'code' | 'other'
  fileSort: 'newest',        // 'newest' | 'name' | 'size'
  fileViewMode: loadJsonStorage('fero.viewMode', 'list'), // 'list' | 'grid'
  selectMode: false,

  // Pending OS-picked files for "Pick first, tap device" flow
  pendingSendFiles: [],

  // Transfers: id -> transferRecord
  transfers: new Map(),

  // Updates
  availableRelease: null,
};

let devtools = null;
let scanTimer = null;
let idleTimer = null;
let durationTimer = null;
let guestEventSource = null;

function touchActivity() {
  state.lastActivityAt = Date.now();
  if (state.idleWarned) {
    state.idleWarned = false;
    updateIdleBanner();
  }
}

function saveGroups() {
  try { localStorage.setItem('fero.groups', JSON.stringify(state.groups)); } catch { /* noop */ }
}

function bumpPeerStat(peerName, dir, size, speedBps) {
  if (!peerName) return;
  const cur = state.peerStats.get(peerName) || { sentCount: 0, sentBytes: 0, recvCount: 0, recvBytes: 0, lastSpeedBps: 0 };
  if (dir === 'up') { cur.sentCount += 1; cur.sentBytes += size || 0; }
  else { cur.recvCount += 1; cur.recvBytes += size || 0; }
  if (speedBps > 0) cur.lastSpeedBps = speedBps;
  state.peerStats.set(peerName, cur);
}

/* Theme */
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

/* Toasts */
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

/* Avatar helper */
function avatarEl(seed, size = 36) {
  return el('span', { class: 'avatar-svg-wrap', style: { width: `${size}px`, height: `${size}px` } },
    deviceAvatarSvg(seed, size)
  );
}

/* Icons */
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

/* Idle Privacy Guard */
function updateIdleBanner() {
  const banner = document.getElementById('idle-banner');
  const text = document.getElementById('idle-banner-text');
  const btn = document.getElementById('btn-idle-action');
  if (!banner || !text || !btn) return;

  if (state.lanPaused && IS_NATIVE) {
    banner.classList.remove('hidden');
    text.textContent = 'Transfers paused after idle time for privacy.';
    btn.textContent = 'Resume';
    return;
  }
  if (state.idleWarned && (state.internetTransfer || IS_NATIVE)) {
    banner.classList.remove('hidden');
    text.textContent = state.internetTransfer
      ? 'Idle — Internet & LAN transfers will turn off soon for privacy.'
      : 'Idle — LAN transfers will pause soon for privacy.';
    btn.textContent = 'Stay active';
    return;
  }
  banner.classList.add('hidden');
}

function hasActiveTransfer() {
  for (const t of state.transfers.values()) {
    if (t.status === 'active') return true;
  }
  return false;
}

function disableInternetSession(reason = '') {
  state.internetTransfer = false;
  for (const s of state.rtcPeers.values()) s.close();
  state.rtcPeers.clear();
  if (state.rtcPendingOffer) { state.rtcPendingOffer.close(); state.rtcPendingOffer = null; }
  state.rtcOfferCode = '';
  state.rtcAnswerCode = '';
  if (reason) showToast(reason, 'info', 4000);
}

function startIdleMonitor() {
  if (idleTimer) clearInterval(idleTimer);
  idleTimer = setInterval(async () => {
    const mins = Number(state.idleTimeoutMins || 0);
    if (mins <= 0) return;
    if (hasActiveTransfer()) { touchActivity(); return; }
    const idleMs = Date.now() - state.lastActivityAt;
    const limitMs = mins * 60 * 1000;
    const warnMs = Math.max(limitMs - 2 * 60 * 1000, limitMs * 0.7);
    if (idleMs >= limitMs && (state.internetTransfer || (IS_NATIVE && !state.lanPaused))) {
      state.idleWarned = false;
      if (state.internetTransfer) {
        disableInternetSession('Internet transfer turned off after idle timeout.');
      }
      if (IS_NATIVE && !state.lanPaused) {
        try {
          state.lanInfo = await invoke('set_lan_paused', { paused: true });
          state.lanPaused = true;
        } catch { /* noop */ }
      }
      updateIdleBanner();
      updateStatusPill();
      renderCurrent();
    } else if (idleMs >= warnMs && !state.idleWarned && (state.internetTransfer || (IS_NATIVE && !state.lanPaused))) {
      state.idleWarned = true;
      updateIdleBanner();
    }
  }, 15000);
}

/* Transfers helpers */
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

/* Large file warning for Internet (WebRTC) transfers */
function confirmLargeInternetTransfer(files) {
  const total = files.reduce((s, f) => s + (f.size || 0), 0);
  if (total < LARGE_INTERNET_BYTES) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (ok) => { bd.remove(); document.removeEventListener('keydown', onKey); resolve(ok); };
    const onKey = (ev) => { if (ev.key === 'Escape') finish(false); };
    document.addEventListener('keydown', onKey);
    const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) finish(false); } },
      el('div', { class: 'modal-dialog narrow', role: 'dialog', 'aria-modal': 'true' },
        el('div', { class: 'modal-header' },
          el('h2', { class: 'modal-title' }, 'Large Internet Transfer'),
          el('button', { class: 'btn-icon', onClick: () => finish(false) }, icon('x', 18))
        ),
        el('div', { class: 'modal-body' },
          el('p', { class: 'hint', style: { margin: 0 } },
            `You are about to send ${formatBytes(total)} over the Internet (WebRTC). This may use mobile data and take longer than local Wi-Fi.`
          )
        ),
        el('div', { class: 'modal-footer' },
          el('button', { class: 'btn btn-ghost btn-sm', onClick: () => finish(false) }, 'Cancel'),
          el('button', { class: 'btn btn-primary btn-sm', onClick: () => finish(true) }, 'Send anyway')
        )
      )
    );
    document.body.appendChild(bd);
  });
}

/* Network Helpers */
function normalizePeerUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('Enter an IP address.');
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  const u = new URL(s);
  if (!u.port) u.port = '4183';
  return `${u.protocol}//${u.host}/`;
}

function getAllTargets() {
  const out = [];
  for (const p of state.connectedPeers.values()) out.push({ kind: 'native', ...p });
  for (const g of state.guestPeers) out.push({ kind: 'guest', ...g });
  for (const r of state.rtcPeers.values()) {
    if (r.state === 'connected') {
      out.push({
        kind: 'rtc', id: r.id, name: r._peerMeta.name, os: r._peerMeta.os,
        connectedAt: r.connectedAt, latencyMs: r.latencyMs, rtc: r,
      });
    }
  }
  return out;
}

function getNearbyPeers() {
  const byId = new Map();
  for (const p of state.mdnsPeers.values()) {
    if (p.id && p.id !== state.deviceId) byId.set(p.id, { ...p, kind: 'native', source: 'mDNS' });
  }
  for (const p of state.scanPeers.values()) {
    if (p.id && p.id !== state.deviceId && !byId.has(p.id)) byId.set(p.id, { ...p, kind: 'native', source: 'LAN Scan' });
  }
  for (const p of state.connectedPeers.values()) {
    byId.set(p.id, { ...p, kind: 'native', source: p.source || 'Connected' });
  }
  for (const g of state.guestPeers) {
    byId.set(g.id, { ...g, kind: 'guest', source: 'Browser SSE' });
  }
  return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
}

async function runLanScan(quiet = false) {
  if (!IS_NATIVE || state.scanning) return;
  touchActivity();
  state.scanning = true;
  updateStatusPill();
  if (state.tab === 'home' || state.tab === 'connections') renderCurrent();
  try {
    const found = await invoke('scan_lan_peers');
    state.scanPeers.clear();
    for (const p of found || []) {
      if (p.id && p.id !== state.deviceId) state.scanPeers.set(p.id, { ...p, source: 'LAN Scan' });
    }
    if (!quiet) {
      const total = getNearbyPeers().length;
      showToast(total ? `Found ${total} nearby ${total === 1 ? 'device' : 'devices'}` : 'No other devices found on Wi-Fi', total ? 'ok' : 'info');
    }
  } catch (err) {
    logger.warn('lan', 'Subnet scan failed', err?.message || err);
  } finally {
    state.scanning = false;
    updateStatusPill();
    if (state.tab === 'home' || state.tab === 'connections') renderCurrent();
  }
}

async function connectToPeer(peerOrUrl, sendPending = true) {
  touchActivity();
  const url = typeof peerOrUrl === 'string' ? peerOrUrl : peerOrUrl.url;
  const source = typeof peerOrUrl === 'object' ? (peerOrUrl.source || 'mDNS') : 'Manual IP';
  try {
    const info = await invoke('connect_peer', { url });
    if (!info || !info.id) throw new Error('That device is not running Fero.');
    if (info.id === state.deviceId) { showToast('That is this device.', 'info'); return null; }
    const u = new URL(url);
    const record = {
      id: info.id,
      name: info.name || 'Fero Device',
      os: info.os || 'Device',
      version: info.version || '',
      url: info.lanUrl || url,
      ip: u.hostname,
      port: Number(u.port || info.port || 4183),
      source,
      connectedAt: Date.now(),
      latencyMs: null,
      perms: info.perms || { browse: false, upload: true, delete: false },
      path: '/',
      entries: [],
      loading: false,
      error: null,
      selected: new Set(),
    };
    state.connectedPeers.set(info.id, record);
    showToast(`Connected to ${record.name}`, 'ok');
    updateStatusPill();

    // Quick initial ping
    invoke('ping_peer', { peerUrl: record.url })
      .then((ms) => { record.latencyMs = ms; if (state.tab === 'connections') renderConnections(); })
      .catch(() => {});

    if (sendPending && state.pendingSendFiles.length > 0) {
      const files = state.pendingSendFiles.slice();
      state.pendingSendFiles = [];
      await sendPickedFilesToTargets(files, [{ kind: 'native', ...record }]);
    } else {
      renderCurrent();
    }
    return record;
  } catch (err) {
    showToast(`Could not connect: ${err?.message || err}`, 'error');
    return null;
  }
}

async function disconnectPeer(peerId) {
  const peer = state.connectedPeers.get(peerId);
  if (peer) {
    state.connectedPeers.delete(peerId);
    if (state.activeFileTarget === peerId) state.activeFileTarget = 'received';
    // Privacy reset: clear any session files shared with this peer
    if (IS_NATIVE) invoke('clear_session_shares', { targetId: peerId }).catch(() => {});
    state.pendingSendFiles = [];
    showToast(`Disconnected ${peer.name} & cleared shared files`, 'info');
  }
  const rtc = state.rtcPeers.get(peerId);
  if (rtc) {
    rtc.close();
    state.rtcPeers.delete(peerId);
    showToast('Disconnected internet peer', 'info');
  }
  updateStatusPill();
  renderCurrent();
}

/* Streaming Uploads (Native HTTP, Guest SSE, WebRTC) */
async function uploadBrowserFileToUrl(targetUrl, targetName, file, targetDir = '/') {
  const cleanUrl = targetUrl.replace(/\/$/, '');
  const endpoint = `${cleanUrl}/api/upload?dir=${encodeURIComponent(targetDir)}&name=${encodeURIComponent(file.name)}&from=${encodeURIComponent(state.deviceName)}`;
  const txId = `tx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const started = Date.now();
  upsertTransfer({
    id: txId, dir: 'up', peerName: targetName, name: file.name,
    size: file.size, transferred: 0, status: 'active', speedBps: 0, createdAt: started,
  });

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', endpoint, true);
    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const elapsed = Math.max(0.05, (Date.now() - started) / 1000);
      upsertTransfer({ id: txId, transferred: ev.loaded, speedBps: ev.loaded / elapsed, status: 'active' });
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const elapsed = Math.max(0.05, (Date.now() - started) / 1000);
        upsertTransfer({ id: txId, transferred: file.size, speedBps: file.size / elapsed, status: 'done' });
        resolve();
      } else {
        let msg = `HTTP ${xhr.status}`;
        try { msg = JSON.parse(xhr.responseText).error || msg; } catch { /* noop */ }
        upsertTransfer({ id: txId, status: 'failed', error: msg });
        reject(new Error(msg));
      }
    };
    xhr.onerror = () => {
      upsertTransfer({ id: txId, status: 'failed', error: 'Connection lost' });
      reject(new Error('Connection lost'));
    };
    xhr.send(file);
  });
}

async function sendPickedFilesToTargets(files, targets) {
  touchActivity();
  if (!files.length || !targets.length) return;
  const hasRtc = targets.some((t) => t.kind === 'rtc');
  if (hasRtc && !(await confirmLargeInternetTransfer(files))) return;

  switchTab('transfers');
  let okCount = 0;

  // For browser guests, we must send files via Rust session outbox (cannot push HTTP directly to a browser).
  // If user picks files from OS picker on native app targeting a browser guest, explain clearly or upload to Received/ -> offer.
  const tasks = [];
  for (const t of targets) {
    if (t.kind === 'native') {
      for (const f of files) {
        tasks.push(
          uploadBrowserFileToUrl(t.url, t.name, f, '/')
            .then(() => { okCount++; })
            .catch((err) => showToast(`Failed ${f.name} → ${t.name}: ${err.message}`, 'error'))
        );
      }
    } else if (t.kind === 'rtc') {
      const rtc = t.rtc || state.rtcPeers.get(t.id);
      if (rtc) {
        for (const f of files) {
          tasks.push(
            rtc.sendFile(f)
              .then(() => { okCount++; })
              .catch((err) => showToast(`Internet send failed: ${err.message}`, 'error'))
          );
        }
      }
    } else if (t.kind === 'guest') {
      // Stage browser-picked file into local host Received/ via loopback upload then offer via SSE!
      if (IS_NATIVE && state.lanInfo?.port && state.localPreviewToken) {
        showToast(`To send to browser guest "${t.name}", select files in Files → Received/Public and tap Send.`, 'info', 4500);
      }
    }
  }
  await Promise.all(tasks);
  if (okCount > 0) showToast(`Sent ${okCount} ${okCount === 1 ? 'file' : 'files'}`, 'ok');
}

async function sendLocalPathsToTargets(relPaths, targets) {
  touchActivity();
  if (!relPaths.length || !targets.length) return;
  const nativeTargets = targets.filter((t) => t.kind === 'native').map((t) => ({ url: t.url, name: t.name }));
  const guestIds = targets.filter((t) => t.kind === 'guest').map((t) => t.id);
  const rtcTargets = targets.filter((t) => t.kind === 'rtc');

  let sent = 0;
  if (nativeTargets.length) {
    try {
      await invoke('send_local_files', { paths: relPaths, targets: nativeTargets, targetDir: '/' });
      sent += nativeTargets.length * relPaths.length;
    } catch (err) { showToast(String(err), 'error'); }
  }
  if (guestIds.length) {
    try {
      const n = await invoke('offer_files_to_guests', { paths: relPaths, guestIds });
      sent += n;
      showToast(`Offered ${n} ${n === 1 ? 'file' : 'files'} to browser guest`, 'ok');
    } catch (err) { showToast(String(err), 'error'); }
  }
  if (rtcTargets.length) {
    // Pull file blobs from loopback preview token and push via WebRTC
    const blobs = [];
    for (const rel of relPaths) {
      const url = localPreviewUrl(rel);
      try {
        const res = await fetch(url);
        const blob = await res.blob();
        const name = rel.split('/').pop() || 'file';
        blobs.push(new File([blob], name, { type: blob.type }));
      } catch (err) { showToast(`Read failed: ${err.message}`, 'error'); }
    }
    if (blobs.length && (await confirmLargeInternetTransfer(blobs))) {
      for (const rt of rtcTargets) {
        for (const f of blobs) {
          try { await rt.rtc.sendFile(f); sent++; } catch (err) { showToast(String(err), 'error'); }
        }
      }
    }
  }
  if (sent > 0) switchTab('transfers');
}

/* Local & Remote Files */
function currentLocalRootPrefix() {
  if (state.activeFileTarget === 'public') return '/Public';
  return '/Received';
}

function fullLocalRel(subRel) {
  const base = currentLocalRootPrefix();
  const s = String(subRel || '/').replace(/^\/+/, '');
  return s ? `${base}/${s}` : base;
}

function localPreviewUrl(relPath, download = false) {
  if (!state.lanInfo?.port || !state.localPreviewToken) return '';
  const ep = download ? 'local-download' : 'local-preview';
  return `http://127.0.0.1:${state.lanInfo.port}/api/${ep}?token=${encodeURIComponent(state.localPreviewToken)}&path=${encodeURIComponent(relPath)}`;
}

async function refreshLocalFiles() {
  if (!IS_NATIVE) return;
  if (state.activeFileTarget === 'session') {
    try { state.sessionShares = await invoke('get_session_shares'); } catch { state.sessionShares = []; }
    if (state.tab === 'files') renderFiles();
    return;
  }
  if (state.activeFileTarget !== 'received' && state.activeFileTarget !== 'public') return;
  state.localLoading = true;
  state.localError = null;
  if (state.tab === 'files') renderFiles();
  try {
    state.localEntries = await invoke('list_local_files', { path: fullLocalRel(state.localPath) });
  } catch (err) {
    state.localError = String(err);
    state.localEntries = [];
  } finally {
    state.localLoading = false;
    if (state.tab === 'files') renderFiles();
  }
}

async function refreshPeerFiles(peer) {
  if (!peer) return;
  peer.loading = true;
  peer.error = null;
  if (state.tab === 'files' && state.activeFileTarget === peer.id) renderFiles();
  try {
    const res = await invoke('list_peer_files', { peerUrl: peer.url, path: peer.path || '/' });
    peer.entries = res.entries || [];
    if (res.perms) peer.perms = res.perms;
  } catch (err) {
    peer.error = String(err);
    peer.entries = [];
  } finally {
    peer.loading = false;
    if (state.tab === 'files' && state.activeFileTarget === peer.id) renderFiles();
  }
}

/* Status Pill & Navigation */
function updateStatusPill() {
  const pill = document.getElementById('btn-status-pill');
  const txt = document.getElementById('status-text');
  if (!pill || !txt) return;
  pill.classList.remove('connected', 'scanning');

  if (IS_GUEST) {
    pill.classList.add('connected');
    txt.textContent = state.guestHostInfo.lanPaused ? 'Host paused' : state.guestHostInfo.name;
    return;
  }
  if (!IS_NATIVE) {
    txt.textContent = 'Desktop & Android';
    return;
  }
  if (state.lanPaused) {
    txt.textContent = 'Paused (Idle)';
    return;
  }
  const total = getAllTargets().length;
  if (total > 0) {
    pill.classList.add('connected');
    const suffix = state.internetTransfer ? ' · Web+' : '';
    txt.textContent = `${total} ${total === 1 ? 'device' : 'devices'}${suffix}`;
  } else if (state.scanning) {
    pill.classList.add('scanning');
    txt.textContent = 'Scanning Wi-Fi…';
  } else if (state.internetTransfer) {
    pill.classList.add('connected');
    txt.textContent = 'Internet ON';
  } else if (state.lanInfo?.ip && state.lanInfo.ip !== '127.0.0.1') {
    txt.textContent = state.lanInfo.ip;
  } else {
    txt.textContent = 'Local Wi-Fi';
  }
}

function switchTab(nextTab) {
  touchActivity();
  state.tab = nextTab;
  document.getElementById('nav-home')?.classList.toggle('active', nextTab === 'home');
  document.getElementById('nav-connections')?.classList.toggle('active', nextTab === 'connections');
  document.getElementById('nav-files')?.classList.toggle('active', nextTab === 'files');
  document.getElementById('btn-transfers')?.classList.toggle('active', nextTab === 'transfers');
  document.getElementById('mnav-home')?.classList.toggle('active', nextTab === 'home');
  document.getElementById('mnav-connections')?.classList.toggle('active', nextTab === 'connections');
  document.getElementById('mnav-files')?.classList.toggle('active', nextTab === 'files');
  document.getElementById('mnav-transfers')?.classList.toggle('active', nextTab === 'transfers');
  if (nextTab === 'files') {
    if (IS_GUEST) refreshGuestFiles();
    else if (state.connectedPeers.has(state.activeFileTarget)) refreshPeerFiles(state.connectedPeers.get(state.activeFileTarget));
    else refreshLocalFiles();
  }
  renderCurrent();
}

function renderCurrent() {
  if (!IS_NATIVE && !IS_GUEST) {
    renderDownloadLanding();
    return;
  }
  if (state.tab === 'connections') renderConnections();
  else if (state.tab === 'files') IS_GUEST ? renderGuestFiles() : renderFiles();
  else if (state.tab === 'transfers') renderTransfersTab();
  else IS_GUEST ? renderGuestHome() : renderHome();
}

/* ===========================
   VIEW: TRANSFERS (Inline Tab — keeps top & bottom bars!)
   =========================== */
function renderTransfersTab() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);
  const sorted = getTransfersSorted();
  const body = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } });
  renderTransfersList(body, sorted, {
    onOpenFolder: () => {
      if (IS_NATIVE) invoke('open_share_folder', { subfolder: 'Received' }).catch((e) => showToast(String(e), 'info'));
    },
  });
  stage.appendChild(
    el('div', { class: 'home-wrap' },
      el('div', { class: 'identity-hero' },
        el('div', { class: 'identity-hero-left' },
          avatarEl(state.deviceId || state.deviceName, 40),
          el('div', { style: { minWidth: 0 } },
            el('div', { class: 'identity-hero-name' }, 'Transfers'),
            el('div', { class: 'identity-hero-sub' }, `${sorted.length} ${sorted.length === 1 ? 'item' : 'items'} this session`)
          )
        ),
        el('div', { class: 'row-inline', style: { gap: '6px' } },
          IS_NATIVE && isTauriDesktop() ? el('button', {
            class: 'btn btn-secondary btn-sm',
            onClick: () => invoke('open_share_folder', { subfolder: 'Received' }).catch(() => {}),
          }, icon('folder', 13), 'Received') : null,
          el('button', {
            class: 'btn btn-ghost btn-sm',
            onClick: () => {
              for (const [id, t] of state.transfers) {
                if (t.status !== 'active') state.transfers.delete(id);
              }
              updateTransferBadges();
              renderTransfersTab();
            },
          }, 'Clear done')
        )
      ),
      body
    )
  );
}

/* ===========================
   VIEW: NATIVE HOME (Xender-Simple)
   =========================== */
function renderHome() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);

  const nearby = getNearbyPeers();
  const targets = getAllTargets();
  const lanUrl = state.lanInfo?.lanUrl || '';

  const qrBox = el('div', { class: 'web-join-qr' });
  if (lanUrl) {
    const qr = createQrSvgElement(lanUrl, 1);
    if (qr) qrBox.appendChild(qr.svg);
  } else {
    qrBox.appendChild(el('span', { class: 'hint' }, 'Starting…'));
  }

  const wrap = el('div', { class: 'home-wrap' },
    el('div', { class: 'identity-hero' },
      el('div', { class: 'identity-hero-left' },
        avatarEl(state.deviceId || state.deviceName, 40),
        el('div', { style: { minWidth: 0 } },
          el('div', { class: 'identity-hero-name' }, state.deviceName),
          el('div', { class: 'identity-hero-sub' }, `${state.os} · Received stays private`)
        )
      ),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onClick: openManualIpModal,
      }, icon('plus', 13), 'Add IP')
    ),

    state.pendingSendFiles.length > 0 ? el('div', { class: 'callout info row-between' },
      el('span', null, `${state.pendingSendFiles.length} ${state.pendingSendFiles.length === 1 ? 'file' : 'files'} ready — tap any device below to send`),
      el('button', {
        class: 'btn btn-ghost btn-sm',
        onClick: () => { state.pendingSendFiles = []; renderHome(); },
      }, 'Cancel')
    ) : null,

    el('div', { class: 'hero-actions' },
      el('button', {
        type: 'button',
        class: 'hero-card primary',
        onClick: () => document.getElementById('picker-send-files').click(),
      },
        el('div', { class: 'hero-card-icon' }, icon('upload', 22)),
        el('div', null,
          el('div', { class: 'hero-card-title' }, 'Send'),
          el('div', { class: 'hero-card-desc' }, targets.length > 1 ? `Stream to ${targets.length} devices` : 'Pick photos, videos & files')
        )
      ),
      el('button', {
        type: 'button',
        class: 'hero-card',
        onClick: openReceiveQrModal,
      },
        el('div', { class: 'hero-card-icon' }, icon('qr', 22)),
        el('div', null,
          el('div', { class: 'hero-card-title' }, 'Receive'),
          el('div', { class: 'hero-card-desc' }, 'Show QR · saves privately')
        )
      )
    ),

    el('div', { class: 'radar-card' },
      el('div', { class: 'radar-head' },
        el('div', { class: 'radar-title' },
          el('span', { class: 'radar-pulse' }),
          el('span', null, `Nearby Devices (${nearby.length})`)
        ),
        el('div', { class: 'row-inline' },
          targets.length >= 2 ? el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-sm',
            onClick: () => openSendTargetModal(null, true),
          }, icon('users', 12), `Send to group`) : null,
          el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-sm',
            disabled: state.scanning,
            onClick: () => runLanScan(false),
          }, icon('refresh', 12), state.scanning ? 'Scanning…' : 'Scan')
        )
      ),
      nearby.length > 0
        ? el('div', { class: 'radar-grid' },
            nearby.map((p) => {
              const isGuest = p.kind === 'guest';
              const isConn = isGuest || state.connectedPeers.has(p.id);
              return el('button', {
                type: 'button',
                class: `radar-peer${isConn ? ' connected' : ''}`,
                onClick: () => {
                  if (isGuest) {
                    if (state.pendingSendFiles.length > 0) {
                      showToast('Pick files from Files tab to offer directly to a browser guest.', 'info', 4000);
                    } else {
                      switchTab('connections');
                    }
                    return;
                  }
                  if (isConn && state.pendingSendFiles.length === 0) {
                    state.activeFileTarget = p.id;
                    switchTab('files');
                  } else {
                    connectToPeer(p, true);
                  }
                },
              },
                avatarEl(p.id || p.name, 48),
                el('div', { class: 'radar-peer-name' }, p.name),
                el('div', { class: 'conn-badge-row', style: { justifyContent: 'center' } },
                  el('span', { class: `badge${isConn ? ' ok' : ''}` }, isGuest ? 'Browser Guest' : (isConn ? 'Connected' : 'Native App')),
                  el('span', { class: 'badge' }, p.os || 'Device')
                )
              );
            })
          )
        : el('div', { class: 'radar-empty' },
            el('div', null, 'Open Fero on another phone or PC on the same Wi-Fi, and it appears here automatically.'),
            el('div', { class: 'hint' }, 'No app on the other device? Share the QR code below.')
          )
    ),

    el('div', { class: 'web-join-card' },
      qrBox,
      el('div', { class: 'web-join-info' },
        el('strong', { style: { fontSize: 'var(--text-sm)' } }, 'Other device doesn\'t have Fero?'),
        el('span', { class: 'hint' }, 'Scan this QR or open the address in any browser on the same Wi-Fi. It will show up right above so you can send files both ways.'),
        el('div', { class: 'row-inline', style: { flexWrap: 'nowrap', width: '100%' } },
          el('div', { class: 'web-join-url', style: { flex: 1 } }, lanUrl || 'Starting local Wi-Fi server…'),
          lanUrl ? el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-sm',
            onClick: async () => { await copyText(lanUrl); showToast('Link copied', 'ok'); },
          }, icon('copy', 12), 'Copy') : null
        )
      )
    )
  );
  stage.appendChild(wrap);
}

/* ===========================
   VIEW: CONNECTIONS + GROUPS + WEBRTC INTERNET HANDSHAKE
   =========================== */
function formatUptime(ts) {
  if (!ts) return '—';
  return formatDuration(Math.max(0, (Date.now() - ts) / 1000));
}

function buildWebRtcCard() {
  if (!state.internetTransfer) return null;

  const answerIn = el('textarea', {
    class: 'code-area',
    placeholder: 'Paste partner\'s F1... offer code OR A1... answer code here',
  });
  const offerOut = el('textarea', {
    class: 'code-area',
    readonly: true,
    placeholder: 'Tap "Create code" to generate a short F1... session code',
    value: state.rtcOfferCode,
  });
  const answerOut = el('textarea', {
    class: 'code-area',
    readonly: true,
    placeholder: 'Answer code (A1...) appears here when joining a partner',
    value: state.rtcAnswerCode,
  });

  const makeRtcHandlers = (id) => ({
    onState: (st, session) => {
      if (st === 'connected') {
        state.rtcPeers.set(id, session);
        showToast(`Internet P2P connected: ${session._peerMeta.name}`, 'ok');
        session.ping();
      } else if (st === 'failed' || st === 'closed') {
        state.rtcPeers.delete(id);
      }
      updateStatusPill();
      if (state.tab === 'connections') renderConnections();
    },
    onProgress: (p) => upsertTransfer(p),
    onPong: () => { if (state.tab === 'connections') renderConnections(); },
    onFile: (blob, meta) => {
      downloadBlob(blob, meta.name);
      showToast(`Received ${meta.name} over Internet`, 'ok');
    },
  });

  return el('div', { class: 'radar-card' },
    el('div', { class: 'radar-head' },
      el('div', { class: 'radar-title' }, icon('globe', 15), el('span', null, 'Internet Transfer (Session-Only)')),
      el('button', {
        class: 'btn btn-ghost btn-sm',
        onClick: () => { disableInternetSession('Internet session closed'); updateStatusPill(); renderCurrent(); },
      }, 'Turn off')
    ),
    el('div', { class: 'hint' },
      'Zero-server P2P WebRTC using short compressed codes. Stays off by default and auto-closes after idle timeout.'
    ),
    el('div', { class: 'webrtc-box' },
      el('div', { class: 'row-between', style: { flexWrap: 'wrap', gap: '6px' } },
        el('strong', { style: { fontSize: 'var(--text-xs)' } }, '1. Start a connection (generate short code)'),
        el('div', { class: 'row-inline', style: { gap: '6px' } },
          el('button', {
            class: 'btn btn-primary btn-sm',
            onClick: async () => {
              touchActivity();
              try {
                if (state.rtcPendingOffer) state.rtcPendingOffer.close();
                const id = `rtc-${Date.now()}`;
                const s = new WebRtcSession({ id, name: state.deviceName, os: state.os, ...makeRtcHandlers(id) });
                state.rtcPendingOffer = s;
                const code = await s.createOfferCode();
                state.rtcOfferCode = code;
                offerOut.value = code;
                showToast(`Code ready (${code.length} chars)`, 'ok');
              } catch (err) { showToast(err.message, 'error'); }
            },
          }, 'Create code'),
          el('button', {
            class: 'btn btn-secondary btn-sm',
            onClick: async () => {
              if (!offerOut.value) return;
              await copyText(offerOut.value);
              showToast('Offer code copied', 'ok');
            },
          }, icon('copy', 12), 'Copy')
        )
      ),
      offerOut,
      el('div', { class: 'row-between', style: { flexWrap: 'wrap', gap: '6px' } },
        el('strong', { style: { fontSize: 'var(--text-xs)' } }, '2. Paste partner code (F1... to join, A1... to finish)'),
        el('button', {
          class: 'btn btn-primary btn-sm',
          onClick: async () => {
            touchActivity();
            const raw = answerIn.value.trim();
            if (!raw) return;
            try {
              if (raw.startsWith('F1')) {
                const id = `rtc-${Date.now()}`;
                const s = new WebRtcSession({ id, name: state.deviceName, os: state.os, ...makeRtcHandlers(id) });
                state.rtcPeers.set(id, s);
                const code = await s.acceptOfferAndCreateAnswer(raw);
                state.rtcAnswerCode = code;
                answerOut.value = code;
                await copyText(code);
                showToast('Answer code generated & copied! Send it back.', 'ok');
              } else if (raw.startsWith('A1')) {
                if (!state.rtcPendingOffer) throw new Error('Create an offer code first (Step 1).');
                await state.rtcPendingOffer.acceptAnswer(raw);
                state.rtcPeers.set(state.rtcPendingOffer.id, state.rtcPendingOffer);
                state.rtcPendingOffer = null;
                state.rtcOfferCode = '';
                showToast('Connecting over Internet…', 'info');
              } else {
                throw new Error('Code must start with F1 or A1.');
              }
            } catch (err) { showToast(err.message, 'error'); }
          },
        }, 'Apply code')
      ),
      answerIn,
      state.rtcAnswerCode ? el('div', { class: 'row-between', style: { gap: '6px' } },
        el('span', { class: 'hint' }, 'Send this A1... reply code back:'),
        el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: async () => { await copyText(answerOut.value); showToast('Answer code copied', 'ok'); },
        }, icon('copy', 12), 'Copy reply')
      ) : null,
      state.rtcAnswerCode ? answerOut : null
    )
  );
}

function buildConnectionCard(peer) {
  const isGuest = peer.kind === 'guest';
  const isRtc = peer.kind === 'rtc';
  const st = state.peerStats.get(peer.name) || { sentCount: 0, sentBytes: 0, recvCount: 0, recvBytes: 0, lastSpeedBps: 0 };
  const sharedCount = isGuest
    ? (peer.sharedCount ?? state.sessionShares.filter((o) => o.targetId === peer.id).length)
    : 0;
  const endpoint = isRtc ? 'WebRTC P2P' : (peer.ip ? `${peer.ip}${peer.port ? `:${peer.port}` : ''}` : 'Local Wi-Fi');
  const clientLabel = isGuest ? (peer.ua?.slice(0, 32) || 'Web Browser') : (isRtc ? 'Remote Fero' : `Fero ${peer.version ? `v${peer.version}` : 'App'}`);
  const sourceLabel = isGuest ? 'Browser SSE' : (isRtc ? 'Internet · STUN' : (peer.source || 'LAN'));
  const permText = isGuest
    ? 'Targeted push only'
    : isRtc
      ? 'Session P2P only'
      : [peer.perms?.browse ? 'Browse Public' : null, peer.perms?.upload ? 'Send' : null, peer.perms?.delete ? 'Edit' : null].filter(Boolean).join(' · ') || 'Private';

  return el('div', { class: 'conn-card online' },
    el('div', { class: 'conn-head' },
      avatarEl(peer.id || peer.name, 42),
      el('div', { class: 'conn-head-info' },
        el('div', { class: 'conn-name-row' },
          el('span', { class: 'conn-name', title: peer.name }, peer.name),
          el('span', { class: 'badge ok' }, isGuest ? 'Guest' : (isRtc ? 'Internet' : 'App'))
        ),
        el('div', { class: 'conn-sub' }, `${peer.os || 'Device'} · ${clientLabel}`)
      )
    ),
    el('div', { class: 'conn-meta-grid' },
      el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Endpoint'), el('span', { class: 'conn-v mono' }, endpoint)),
      el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Discovery'), el('span', { class: 'conn-v' }, sourceLabel)),
      el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Connected'), el('span', { class: 'conn-v' }, formatUptime(peer.connectedAt))),
      el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Latency'), el('span', { class: 'conn-v' }, peer.latencyMs != null ? `${peer.latencyMs} ms` : '—')),
      el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Sent'), el('span', { class: 'conn-v' }, `${st.sentCount} · ${formatBytes(st.sentBytes)}`)),
      el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Received'), el('span', { class: 'conn-v' }, `${st.recvCount} · ${formatBytes(st.recvBytes)}`)),
      el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Last Speed'), el('span', { class: 'conn-v' }, st.lastSpeedBps > 0 ? formatSpeed(st.lastSpeedBps) : '—')),
      el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, isGuest ? 'Session Shared' : 'Access'), el('span', { class: 'conn-v' }, isGuest ? `${sharedCount} file${sharedCount === 1 ? '' : 's'}` : permText))
    ),
    el('div', { class: 'conn-actions' },
      el('button', {
        class: 'btn btn-primary btn-sm',
        onClick: () => {
          if (isGuest) {
            state.activeFileTarget = 'received';
            switchTab('files');
            showToast(`Select files and tap Send to push to ${peer.name}.`, 'info', 3500);
          } else {
            openQuickSendPickerFor([peer]);
          }
        },
      }, icon('send', 12), 'Send'),
      peer.kind === 'native' ? el('button', {
        class: 'btn btn-secondary btn-sm',
        onClick: () => { state.activeFileTarget = peer.id; switchTab('files'); },
      }, icon('folder', 12), 'Files') : null,
      !isGuest ? el('button', {
        class: 'btn btn-ghost btn-sm',
        onClick: async () => {
          if (isRtc) { peer.rtc?.ping(); return; }
          try {
            const ms = await invoke('ping_peer', { peerUrl: peer.url });
            peer.latencyMs = ms;
            renderConnections();
            showToast(`${peer.name}: ${ms} ms`, 'ok');
          } catch (err) { showToast(`Ping failed: ${err}`, 'warn'); }
        },
      }, icon('activity', 12), 'Ping') : null,
      isGuest && sharedCount > 0 ? el('button', {
        class: 'btn btn-ghost btn-sm',
        onClick: async () => {
          await invoke('clear_session_shares', { targetId: peer.id });
          showToast(`Cleared shared files for ${peer.name}`, 'info');
          renderConnections();
        },
      }, 'Reset shares') : null,
      !isGuest ? el('button', {
        class: 'btn btn-ghost btn-sm',
        onClick: () => disconnectPeer(peer.id),
      }, 'Disconnect') : null
    )
  );
}

function renderConnections() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);

  if (IS_GUEST) {
    renderGuestConnections(stage);
    return;
  }

  const allTargets = getAllTargets();
  const nativeCount = state.connectedPeers.size;
  const guestCount = state.guestPeers.length;
  const rtcCount = Array.from(state.rtcPeers.values()).filter((s) => s.state === 'connected').length;
  const lanUrl = state.lanInfo?.lanUrl || '';

  const groupRows = state.groups.length
    ? state.groups.map((g) => {
        const activeMembers = allTargets.filter((t) => (g.memberIds || []).includes(t.id));
        return el('div', { class: 'f-row' },
          avatarEl(g.id, 36),
          el('div', { class: 'f-info' },
            el('div', { class: 'f-name' }, g.name),
            el('div', { class: 'f-meta' }, `${activeMembers.length}/${(g.memberIds || []).length} online now`)
          ),
          el('div', { class: 'f-acts' },
            el('button', {
              class: 'btn btn-primary btn-sm',
              onClick: () => {
                if (!activeMembers.length) { showToast('No members of this group are online right now.', 'warn'); return; }
                openSendModalForGroup(g, activeMembers);
              },
            }, icon('send', 12), 'Send'),
            el('button', {
              class: 'btn-icon',
              title: 'Edit group',
              onClick: () => openGroupEditorModal(g),
            }, icon('edit', 13)),
            el('button', {
              class: 'btn-icon',
              title: 'Delete group',
              onClick: () => {
                state.groups = state.groups.filter((x) => x.id !== g.id);
                saveGroups();
                renderConnections();
              },
            }, icon('trash', 13))
          )
        );
      })
    : [el('div', { class: 'radar-empty' }, 'Create a group to send files to multiple native apps and browser guests at once.')];

  stage.appendChild(
    el('div', { class: 'home-wrap' },
      el('div', { class: 'identity-hero' },
        el('div', { class: 'identity-hero-left' },
          avatarEl(state.deviceId || state.deviceName, 40),
          el('div', { style: { minWidth: 0 } },
            el('div', { class: 'identity-hero-name' }, 'Connections'),
            el('div', { class: 'identity-hero-sub' },
              state.lanPaused
                ? 'LAN paused for idle privacy'
                : state.internetTransfer
                  ? 'LAN primary · Internet session ON'
                  : 'Local Wi-Fi · Privacy-first'
            )
          )
        ),
        el('div', { class: 'row-inline', style: { flexWrap: 'wrap', justifyContent: 'flex-end' } },
          state.lanPaused ? el('button', {
            class: 'btn btn-primary btn-sm',
            onClick: async () => {
              touchActivity();
              state.lanInfo = await invoke('set_lan_paused', { paused: false });
              state.lanPaused = false;
              updateIdleBanner();
              updateStatusPill();
              renderConnections();
            },
          }, icon('play', 12), 'Resume') : null,
          el('button', {
            class: 'btn btn-secondary btn-sm',
            disabled: state.scanning,
            onClick: () => runLanScan(false),
          }, icon('refresh', 13), state.scanning ? 'Scanning…' : 'Scan'),
          el('button', {
            class: 'btn btn-primary btn-sm',
            onClick: openManualIpModal,
          }, icon('plus', 13), 'Add IP')
        )
      ),

      el('div', { class: 'summary-strip' },
        el('div', { class: 'summary-stat' }, el('span', { class: 'summary-stat-val' }, String(nativeCount)), el('span', { class: 'summary-stat-lbl' }, 'App Peers')),
        el('div', { class: 'summary-stat' }, el('span', { class: 'summary-stat-val' }, String(guestCount)), el('span', { class: 'summary-stat-lbl' }, 'Browser Guests')),
        el('div', { class: 'summary-stat' }, el('span', { class: 'summary-stat-val' }, String(rtcCount)), el('span', { class: 'summary-stat-lbl' }, 'Internet P2P')),
        el('div', { class: 'summary-stat' }, el('span', { class: 'summary-stat-val' }, String(state.groups.length)), el('span', { class: 'summary-stat-lbl' }, 'Groups'))
      ),

      buildWebRtcCard(),

      el('div', { class: 'radar-card' },
        el('div', { class: 'radar-head' },
          el('span', { class: 'radar-title' }, `Active Devices (${allTargets.length})`),
          el('span', { class: 'badge' }, state.internetTransfer ? 'LAN + Internet' : 'LAN Only')
        ),
        allTargets.length > 0
          ? el('div', { class: 'conn-list' }, ...allTargets.map(buildConnectionCard))
          : el('div', { class: 'radar-empty' },
              el('div', null, 'No devices connected right now.'),
              el('div', { class: 'hint' }, 'Tap Scan, Add IP, or open the guest link on another device\'s browser.')
            )
      ),

      el('div', { class: 'radar-card' },
        el('div', { class: 'radar-head' },
          el('span', { class: 'radar-title' }, icon('users', 14), ` Groups (${state.groups.length})`),
          el('button', {
            class: 'btn btn-secondary btn-sm',
            onClick: () => openGroupEditorModal(null),
          }, icon('plus', 12), 'New group')
        ),
        el('div', { class: 'explorer-list' }, ...groupRows)
      ),

      lanUrl ? el('div', { class: 'radar-card' },
        el('div', { class: 'radar-head' },
          el('span', { class: 'radar-title' }, 'Invite device without the app')
        ),
        el('div', { class: 'row-between', style: { gap: '8px', flexWrap: 'wrap' } },
          el('code', { class: 'web-join-url mono', style: { flex: 1 } }, lanUrl),
          el('button', {
            class: 'btn btn-secondary btn-sm',
            onClick: async () => { await copyText(lanUrl); showToast('Link copied', 'ok'); },
          }, icon('copy', 13), 'Copy link')
        )
      ) : null
    )
  );
}

function renderGuestConnections(stage) {
  const h = state.guestHostInfo;
  const st = state.peerStats.get(h.name) || { sentCount: 0, sentBytes: 0, recvCount: 0, recvBytes: 0, lastSpeedBps: 0 };
  const rtcCount = Array.from(state.rtcPeers.values()).filter((s) => s.state === 'connected').length;

  stage.appendChild(
    el('div', { class: 'home-wrap' },
      el('div', { class: 'identity-hero' },
        el('div', { class: 'identity-hero-left' },
          avatarEl(state.deviceId, 40),
          el('div', { style: { minWidth: 0 } },
            el('div', { class: 'identity-hero-name' }, state.deviceName),
            el('div', { class: 'identity-hero-sub' }, `${state.os} · ${state.browserLabel}`)
          )
        ),
        el('span', { class: 'badge ok' }, 'Browser Guest')
      ),
      buildWebRtcCard(),
      el('div', { class: 'radar-card' },
        el('div', { class: 'radar-head' },
          el('span', { class: 'radar-title' }, `Connected Host (${1 + rtcCount})`),
          el('button', {
            class: 'btn btn-ghost btn-sm',
            onClick: async () => {
              const t0 = Date.now();
              try {
                await fetch('./api/ping');
                h.latencyMs = Date.now() - t0;
                renderConnections();
              } catch { showToast('Host unreachable', 'warn'); }
            },
          }, icon('activity', 12), 'Ping')
        ),
        el('div', { class: 'conn-list' },
          el('div', { class: 'conn-card online' },
            el('div', { class: 'conn-head' },
              avatarEl(h.id || h.name, 42),
              el('div', { class: 'conn-head-info' },
                el('div', { class: 'conn-name-row' },
                  el('span', { class: 'conn-name' }, h.name),
                  el('span', { class: 'badge ok' }, 'Host App')
                ),
                el('div', { class: 'conn-sub' }, `${h.os} · Fero v${h.version}`)
              )
            ),
            el('div', { class: 'conn-meta-grid' },
              el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Endpoint'), el('span', { class: 'conn-v mono' }, location.host)),
              el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Discovery'), el('span', { class: 'conn-v' }, 'Direct Wi-Fi')),
              el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Connected'), el('span', { class: 'conn-v' }, formatUptime(h.connectedAt))),
              el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Latency'), el('span', { class: 'conn-v' }, h.latencyMs != null ? `${h.latencyMs} ms` : '—')),
              el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Sent'), el('span', { class: 'conn-v' }, `${st.sentCount} · ${formatBytes(st.sentBytes)}`)),
              el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Received'), el('span', { class: 'conn-v' }, `${st.recvCount} · ${formatBytes(st.recvBytes)}`)),
              el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Public Folder'), el('span', { class: 'conn-v' }, h.publicEnabled ? 'Open' : 'Private')),
              el('div', { class: 'conn-kv' }, el('span', { class: 'conn-k' }, 'Uploads'), el('span', { class: 'conn-v' }, state.perms.upload ? 'Allowed' : 'Off'))
            )
          ),
          ...Array.from(state.rtcPeers.values()).filter((s) => s.state === 'connected').map((s) =>
            buildConnectionCard({ kind: 'rtc', id: s.id, name: s._peerMeta.name, os: s._peerMeta.os, connectedAt: s.connectedAt, latencyMs: s.latencyMs, rtc: s })
          )
        )
      )
    )
  );
}

/* Modals for Group Editor & Send Target Picker */
function openQuickSendPickerFor(targets) {
  state.pendingTargetOverride = targets;
  document.getElementById('picker-send-files').click();
}

function openSendModalForGroup(group, activeMembers) {
  state.activeFileTarget = 'received';
  switchTab('files');
  showToast(`Select files and choose "Send to ${group.name}" (${activeMembers.length} online).`, 'info', 4000);
}

function openGroupEditorModal(existing) {
  const close = () => { bd.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);

  const nameInput = el('input', {
    type: 'text', class: 'input',
    placeholder: 'e.g. Home Devices, Work Team',
    value: existing?.name || '',
  });
  const selectedIds = new Set(existing?.memberIds || []);
  const onlineTargets = getAllTargets();

  const memberRows = onlineTargets.length
    ? onlineTargets.map((t) =>
        el('label', { class: 'member-pick-row' },
          el('input', {
            type: 'checkbox',
            class: 'row-check',
            checked: selectedIds.has(t.id),
            onChange: (ev) => { ev.target.checked ? selectedIds.add(t.id) : selectedIds.delete(t.id); },
          }),
          avatarEl(t.id, 30),
          el('div', { class: 'f-info' },
            el('div', { class: 'f-name' }, t.name),
            el('div', { class: 'f-meta' }, `${t.os || 'Device'} · ${t.kind === 'guest' ? 'Browser Guest' : (t.kind === 'rtc' ? 'Internet P2P' : 'Native App')}`)
          )
        )
      )
    : [el('div', { class: 'hint' }, 'No devices currently online. You can still save the group and add members later.')];

  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog narrow', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Group editor' },
      el('div', { class: 'modal-header' },
        el('h2', { class: 'modal-title' }, existing ? 'Edit Group' : 'New Group'),
        el('button', { class: 'btn-icon', onClick: close }, icon('x', 18))
      ),
      el('div', { class: 'modal-body' },
        el('div', { class: 'field' }, el('label', null, 'Group Name'), nameInput),
        el('div', { class: 'field' }, el('label', null, 'Members'), el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, ...memberRows))
      ),
      el('div', { class: 'modal-footer' },
        el('button', { class: 'btn btn-ghost btn-sm', onClick: close }, 'Cancel'),
        el('button', {
          class: 'btn btn-primary btn-sm',
          onClick: () => {
            const name = nameInput.value.trim();
            if (!name) { showToast('Enter a group name', 'warn'); return; }
            if (existing) {
              existing.name = name;
              existing.memberIds = Array.from(selectedIds);
            } else {
              state.groups.push({ id: `grp-${Date.now()}`, name, memberIds: Array.from(selectedIds) });
            }
            saveGroups();
            close();
            renderCurrent();
            showToast(existing ? 'Group updated' : `Created "${name}"`, 'ok');
          },
        }, existing ? 'Save' : 'Create')
      )
    )
  );
  document.body.appendChild(bd);
  setTimeout(() => nameInput.focus(), 40);
}

function openSendTargetModal(relPaths) {
  const targets = getAllTargets();
  if (!targets.length) { showToast('Connect a device first in Nearby or Connections.', 'warn'); return; }

  const close = () => { bd.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  const picked = new Set();

  const rows = targets.map((t) =>
    el('label', { class: 'member-pick-row' },
      el('input', {
        type: 'checkbox', class: 'row-check',
        onChange: (ev) => { ev.target.checked ? picked.add(t.id) : picked.delete(t.id); },
      }),
      avatarEl(t.id, 30),
      el('div', { class: 'f-info' },
        el('div', { class: 'f-name' }, t.name),
        el('div', { class: 'f-meta' }, `${t.os || 'Device'} · ${t.kind === 'guest' ? 'Browser Guest' : (t.kind === 'rtc' ? 'Internet P2P' : 'Native App')}`)
      )
    )
  );

  const grpBtns = state.groups.map((g) =>
    el('button', {
      type: 'button',
      class: 'btn btn-secondary btn-sm',
      onClick: async () => {
        const mem = targets.filter((t) => (g.memberIds || []).includes(t.id));
        if (!mem.length) { showToast('No online members in this group.', 'warn'); return; }
        close();
        if (relPaths) await sendLocalPathsToTargets(relPaths, mem);
      },
    }, icon('users', 12), g.name)
  );

  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog narrow', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Send to' },
      el('div', { class: 'modal-header' },
        el('h2', { class: 'modal-title' }, relPaths ? `Send ${relPaths.length} ${relPaths.length === 1 ? 'file' : 'files'}` : 'Send to Group'),
        el('button', { class: 'btn-icon', onClick: close }, icon('x', 18))
      ),
      el('div', { class: 'modal-body' },
        grpBtns.length ? el('div', { class: 'field' }, el('label', null, 'Quick Group Send'), el('div', { class: 'row-inline', style: { flexWrap: 'wrap', gap: '6px' } }, ...grpBtns)) : null,
        el('div', { class: 'field' }, el('label', null, 'Select Devices'), el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, ...rows))
      ),
      el('div', { class: 'modal-footer' },
        el('button', { class: 'btn btn-ghost btn-sm', onClick: close }, 'Cancel'),
        el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: async () => { close(); if (relPaths) await sendLocalPathsToTargets(relPaths, targets); },
        }, `Send to all (${targets.length})`),
        el('button', {
          class: 'btn btn-primary btn-sm',
          onClick: async () => {
            const chosen = targets.filter((t) => picked.has(t.id));
            if (!chosen.length) { showToast('Pick at least one device.', 'warn'); return; }
            close();
            if (relPaths) await sendLocalPathsToTargets(relPaths, chosen);
          },
        }, 'Send selected')
      )
    )
  );
  document.body.appendChild(bd);
}

/* ===========================
   VIEW: UPGRADED FILES EXPLORER
   (Received private / Public optional / Session outbox / Connected Peers)
   =========================== */
function filterAndSortEntries(rawEntries) {
  const q = state.searchQuery.trim().toLowerCase();
  let list = rawEntries.filter((e) => {
    if (q && !e.name.toLowerCase().includes(q)) return false;
    if (state.fileCategory === 'all' || e.isDir) return true;
    const k = fileKind(e.name, e.mime);
    if (state.fileCategory === 'other') return !['image', 'video', 'doc', 'code'].includes(k);
    return k === state.fileCategory;
  });
  list = list.slice().sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (state.fileSort === 'name') return a.name.localeCompare(b.name);
    if (state.fileSort === 'size') return (b.size || 0) - (a.size || 0);
    return (b.mtime || b.createdAt || 0) - (a.mtime || a.createdAt || 0);
  });
  return list;
}

function renderFiles() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);

  const peers = Array.from(state.connectedPeers.values());
  const allTargets = getAllTargets();
  const isReceived = state.activeFileTarget === 'received';
  const isPublic = state.activeFileTarget === 'public';
  const isSession = state.activeFileTarget === 'session';
  const isLocal = isReceived || isPublic;
  const peer = (!isLocal && !isSession) ? state.connectedPeers.get(state.activeFileTarget) : null;
  if (!isLocal && !isSession && !peer) state.activeFileTarget = 'received';

  const tabsBar = el('div', { class: 'peer-tabs-bar', role: 'tablist' },
    el('button', {
      type: 'button',
      class: `peer-pill${isReceived ? ' active' : ''}`,
      onClick: () => { state.activeFileTarget = 'received'; state.localPath = '/'; state.localSelected.clear(); refreshLocalFiles(); },
    }, icon('lock', 12), 'Received'),
    el('button', {
      type: 'button',
      class: `peer-pill${isPublic ? ' active' : ''}`,
      onClick: () => { state.activeFileTarget = 'public'; state.localPath = '/'; state.localSelected.clear(); refreshLocalFiles(); },
    }, icon('globe', 12), `Public${state.perms.browse ? '' : ' (Off)'}`),
    el('button', {
      type: 'button',
      class: `peer-pill${isSession ? ' active' : ''}`,
      onClick: () => { state.activeFileTarget = 'session'; refreshLocalFiles(); },
    }, icon('layers', 12), `Session (${state.sessionShares.length})`),
    ...peers.map((p) =>
      el('div', {
        class: `peer-pill${peer?.id === p.id ? ' active' : ''}`,
        onClick: (ev) => {
          if (ev.target.closest('.peer-pill-close')) return;
          state.activeFileTarget = p.id;
          if (!p.entries.length) refreshPeerFiles(p);
          renderFiles();
        },
      },
        el('span', { style: { width: '6px', height: '6px', borderRadius: '50%', background: 'var(--ok)' } }),
        el('span', null, p.name),
        el('button', {
          type: 'button', class: 'peer-pill-close', title: `Disconnect ${p.name}`,
          onClick: (ev) => { ev.stopPropagation(); disconnectPeer(p.id); },
        }, icon('x', 11))
      )
    )
  );

  if (isSession) {
    renderSessionSharesView(stage, tabsBar);
    return;
  }

  const curPath = isLocal ? state.localPath : (peer.path || '/');
  const rawEntries = isLocal ? state.localEntries : (peer.entries || []);
  const loading = isLocal ? state.localLoading : peer.loading;
  const error = isLocal ? state.localError : peer.error;
  const selected = isLocal ? state.localSelected : peer.selected;
  const perms = isLocal ? { browse: true, upload: true, delete: true } : peer.perms;
  const entries = filterAndSortEntries(rawEntries);
  const totalSize = entries.reduce((acc, e) => acc + (e.isDir ? 0 : (e.size || 0)), 0);

  // Breadcrumbs
  const crumbs = el('nav', { class: 'breadcrumbs' });
  const rootLabel = isReceived ? 'Received (Private)' : isPublic ? 'Public' : peer.name;
  const parts = curPath.split('/').filter(Boolean);
  crumbs.appendChild(el('button', {
    class: `crumb-btn${parts.length === 0 ? ' current' : ''}`,
    onClick: () => {
      if (isLocal) { state.localPath = '/'; selected.clear(); refreshLocalFiles(); }
      else { peer.path = '/'; selected.clear(); refreshPeerFiles(peer); }
    },
  }, rootLabel));
  let acc = '';
  parts.forEach((seg, i) => {
    acc += '/' + seg;
    const t = acc;
    crumbs.appendChild(el('span', { class: 'hint' }, '/'));
    crumbs.appendChild(el('button', {
      class: `crumb-btn${i === parts.length - 1 ? ' current' : ''}`,
      onClick: () => {
        if (isLocal) { state.localPath = t; selected.clear(); refreshLocalFiles(); }
        else { peer.path = t; selected.clear(); refreshPeerFiles(peer); }
      },
    }, seg));
  });

  // Toolbar
  const barActions = el('div', { class: 'row-inline', style: { gap: '6px', flexWrap: 'wrap' } },
    el('input', {
      type: 'search', class: 'input',
      style: { width: '130px', padding: '5px 8px', fontSize: 'var(--text-xs)' },
      placeholder: 'Search…',
      value: state.searchQuery,
      onInput: (ev) => { state.searchQuery = ev.target.value; renderFiles(); },
    }),
    el('select', {
      class: 'select-sm',
      value: state.fileSort,
      onChange: (ev) => { state.fileSort = ev.target.value; renderFiles(); },
    },
      el('option', { value: 'newest' }, 'Newest'),
      el('option', { value: 'name' }, 'Name'),
      el('option', { value: 'size' }, 'Size')
    ),
    el('button', {
      class: 'btn-icon',
      title: state.fileViewMode === 'grid' ? 'List view' : 'Grid view',
      onClick: () => {
        state.fileViewMode = state.fileViewMode === 'grid' ? 'list' : 'grid';
        try { localStorage.setItem('fero.viewMode', JSON.stringify(state.fileViewMode)); } catch { /* noop */ }
        renderFiles();
      },
    }, icon(state.fileViewMode === 'grid' ? 'list' : 'grid', 14)),
    isPublic ? el('button', {
      class: `btn btn-sm ${state.perms.browse ? 'btn-primary' : 'btn-secondary'}`,
      onClick: async () => {
        state.perms.browse = !state.perms.browse;
        try {
          await invoke('set_perms', { perms: state.perms });
          showToast(state.perms.browse ? 'Public folder visible to connected devices' : 'Public folder hidden', 'ok');
          renderFiles();
        } catch (err) { showToast(String(err), 'error'); }
      },
    }, state.perms.browse ? 'Shared' : 'Share Public') : null,
    isLocal && isTauriDesktop() ? el('button', {
      class: 'btn btn-ghost btn-sm',
      title: 'Open folder on disk',
      onClick: () => invoke('open_share_folder', { subfolder: isPublic ? 'Public' : 'Received' }).catch(() => {}),
    }, icon('folder', 13)) : null,
    perms.upload ? el('button', {
      class: 'btn btn-ghost btn-sm',
      title: 'New folder',
      onClick: async () => {
        const name = prompt('New folder name:');
        if (!name) return;
        try {
          if (isLocal) { await invoke('mkdir_local', { path: fullLocalRel(state.localPath), name }); await refreshLocalFiles(); }
          else { await invoke('mkdir_peer', { peerUrl: peer.url, path: peer.path || '/', name }); await refreshPeerFiles(peer); }
        } catch (err) { showToast(String(err), 'error'); }
      },
    }, icon('folderPlus', 14)) : null,
    el('button', {
      class: 'btn-icon', title: 'Refresh',
      onClick: () => (isLocal ? refreshLocalFiles() : refreshPeerFiles(peer)),
    }, icon('refresh', 14))
  );

  // Category filter pills
  const cats = [['all', 'All'], ['image', 'Photos'], ['video', 'Videos'], ['doc', 'Docs'], ['code', 'Code'], ['other', 'Other']];
  const catRow = el('div', { class: 'files-controls' },
    el('div', { class: 'cat-pills' },
      ...cats.map(([k, lbl]) => el('button', {
        type: 'button',
        class: `cat-pill${state.fileCategory === k ? ' active' : ''}`,
        onClick: () => { state.fileCategory = k; renderFiles(); },
      }, lbl))
    ),
    el('button', {
      type: 'button',
      class: `btn btn-ghost btn-sm`,
      onClick: () => {
        state.selectMode = !state.selectMode;
        if (!state.selectMode) selected.clear();
        renderFiles();
      },
    }, state.selectMode ? 'Done selecting' : 'Select')
  );

  // Selection action bar
  let selBar = null;
  if (selected.size > 0) {
    const chosen = rawEntries.filter((e) => selected.has(e.path));
    const chosenRelPaths = chosen.filter((e) => !e.isDir).map((e) => (isLocal ? fullLocalRel(e.path) : e.path));
    selBar = el('div', { class: 'selection-strip' },
      el('span', null, `${chosen.length} selected`),
      el('div', { class: 'row-inline', style: { gap: '4px', flexWrap: 'wrap' } },
        isLocal && chosenRelPaths.length > 0 && allTargets.length > 0 ? el('button', {
          class: 'btn btn-primary btn-sm',
          onClick: () => { openSendTargetModal(chosenRelPaths); },
        }, icon('send', 12), 'Send to…') : null,
        isReceived && chosenRelPaths.length > 0 ? el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: async () => {
            for (const p of chosenRelPaths) {
              try { await invoke('copy_local_file', { path: p, destFolder: 'Public', moveFile: false }); } catch (e) { showToast(String(e), 'error'); }
            }
            selected.clear();
            showToast('Copied to Public folder', 'ok');
            refreshLocalFiles();
          },
        }, 'Copy to Public') : null,
        isPublic && chosenRelPaths.length > 0 ? el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: async () => {
            for (const p of chosenRelPaths) {
              try { await invoke('copy_local_file', { path: p, destFolder: 'Received', moveFile: true }); } catch (e) { showToast(String(e), 'error'); }
            }
            selected.clear();
            showToast('Moved to private Received', 'ok');
            refreshLocalFiles();
          },
        }, 'Move to Received') : null,
        !isLocal && chosenRelPaths.length > 0 ? el('button', {
          class: 'btn btn-primary btn-sm',
          onClick: async () => {
            switchTab('transfers');
            await invoke('pull_peer_files', { peerUrl: peer.url, peerName: peer.name, paths: chosenRelPaths, localDir: '/' });
            selected.clear();
          },
        }, icon('download', 12), 'Save to Received') : null,
        perms.delete ? el('button', {
          class: 'btn btn-danger-soft btn-sm',
          onClick: async () => {
            if (!confirm(`Delete ${chosen.length} item(s)?`)) return;
            for (const c of chosen) {
              try {
                if (isLocal) await invoke('delete_local', { path: fullLocalRel(c.path) });
                else await invoke('delete_peer', { peerUrl: peer.url, path: c.path });
              } catch (err) { showToast(String(err), 'error'); }
            }
            selected.clear();
            isLocal ? await refreshLocalFiles() : await refreshPeerFiles(peer);
          },
        }, icon('trash', 12)) : null,
        el('button', { class: 'btn btn-ghost btn-sm', onClick: () => { selected.clear(); renderFiles(); } }, 'Clear')
      )
    );
  }

  const handleOpenItem = (item) => {
    if (item.isDir) {
      if (isLocal) { state.localPath = item.path; state.localSelected.clear(); refreshLocalFiles(); }
      else { peer.path = item.path; peer.selected.clear(); refreshPeerFiles(peer); }
      return;
    }
    if (isLocal) openLocalPreview(fullLocalRel(item.path), item);
    else openRemotePreview(peer.url, item);
  };

  let bodyEl;
  if (loading) {
    bodyEl = el('div', { class: 'explorer-list' }, el('div', { class: 'radar-empty' }, 'Loading…'));
  } else if (error) {
    bodyEl = el('div', { class: 'explorer-list' }, el('div', { class: 'radar-empty' }, error));
  } else if (entries.length === 0) {
    bodyEl = el('div', { class: 'explorer-list' },
      el('div', { class: 'radar-empty' },
        isReceived ? 'No received files yet. Incoming files save privately right here.'
          : isPublic ? 'Public folder is empty. Only files you put here are browsable when enabled.'
          : 'This folder is empty.'
      )
    );
  } else if (state.fileViewMode === 'grid') {
    bodyEl = el('div', { class: 'files-grid' },
      ...entries.map((item) => {
        const kind = item.isDir ? 'dir' : fileKind(item.name, item.mime);
        const thumbUrl = !item.isDir && kind === 'image'
          ? (isLocal ? localPreviewUrl(fullLocalRel(item.path)) : `${peer.url.replace(/\/$/, '')}/api/preview?path=${encodeURIComponent(item.path)}`)
          : '';
        return el('div', {
          class: `f-card${selected.has(item.path) ? ' selected' : ''}`,
          onClick: (ev) => {
            if (ev.target.closest('input, button')) return;
            if (state.selectMode) {
              selected.has(item.path) ? selected.delete(item.path) : selected.add(item.path);
              renderFiles();
            } else {
              handleOpenItem(item);
            }
          },
        },
          el('div', { class: 'f-card-top' },
            el('input', {
              type: 'checkbox', class: 'row-check',
              checked: selected.has(item.path),
              onChange: () => {
                selected.has(item.path) ? selected.delete(item.path) : selected.add(item.path);
                renderFiles();
              },
            }),
            !item.isDir && isLocal && allTargets.length > 0 ? el('button', {
              class: 'btn-icon', title: 'Send…',
              onClick: () => openSendTargetModal([fullLocalRel(item.path)]),
            }, icon('send', 12)) : null
          ),
          el('div', { class: 'f-card-thumb' },
            thumbUrl ? el('img', { src: thumbUrl, alt: item.name, loading: 'lazy' }) : icon(iconForKind(kind), 28)
          ),
          el('div', { class: 'f-card-name', title: item.name }, item.name),
          el('div', { class: 'f-card-meta' },
            el('span', null, item.isDir ? 'Folder' : formatBytes(item.size)),
            el('span', null, kind === 'dir' ? '' : kind)
          )
        );
      })
    );
  } else {
    bodyEl = el('div', { class: 'explorer-list' },
      ...entries.map((item) => {
        const kind = item.isDir ? 'dir' : fileKind(item.name, item.mime);
        return el('div', {
          class: `f-row${selected.has(item.path) ? ' selected' : ''}`,
          onClick: (ev) => {
            if (ev.target.closest('input, button')) return;
            if (state.selectMode) {
              selected.has(item.path) ? selected.delete(item.path) : selected.add(item.path);
              renderFiles();
            } else {
              handleOpenItem(item);
            }
          },
        },
          el('input', {
            type: 'checkbox', class: 'row-check',
            checked: selected.has(item.path),
            onChange: () => {
              selected.has(item.path) ? selected.delete(item.path) : selected.add(item.path);
              renderFiles();
            },
          }),
          el('div', { class: `f-icon${item.isDir ? ' dir' : ''}` }, icon(iconForKind(kind), 16)),
          el('div', { class: 'f-info' },
            el('div', { class: 'f-name', title: item.name }, item.name),
            el('div', { class: 'f-meta' }, item.isDir ? 'Folder' : `${formatBytes(item.size)} · Tap to open`)
          ),
          el('div', { class: 'f-acts' },
            !item.isDir && isLocal && allTargets.length > 0 ? el('button', {
              class: 'btn-icon', title: 'Send…',
              onClick: () => openSendTargetModal([fullLocalRel(item.path)]),
            }, icon('send', 14)) : null,
            !item.isDir && !isLocal ? el('button', {
              class: 'btn-icon', title: 'Save to Received',
              onClick: async () => {
                switchTab('transfers');
                await invoke('pull_peer_files', { peerUrl: peer.url, peerName: peer.name, paths: [item.path], localDir: '/' });
              },
            }, icon('download', 14)) : null,
            perms.delete ? el('button', {
              class: 'btn-icon', title: 'Rename',
              onClick: async () => {
                const next = prompt('Rename to:', item.name);
                if (!next || next === item.name) return;
                try {
                  if (isLocal) { await invoke('rename_local', { path: fullLocalRel(item.path), newName: next }); await refreshLocalFiles(); }
                  else { await invoke('rename_peer', { peerUrl: peer.url, path: item.path, newName: next }); await refreshPeerFiles(peer); }
                } catch (err) { showToast(String(err), 'error'); }
              },
            }, icon('edit', 13)) : null
          )
        );
      })
    );
  }

  const card = el('div', { class: 'explorer-card' },
    el('div', { class: 'explorer-bar' }, crumbs, barActions),
    catRow,
    selBar,
    bodyEl,
    el('div', { class: 'files-footer-bar' },
      el('span', null, `${entries.length} ${entries.length === 1 ? 'item' : 'items'} · ${formatBytes(totalSize)}`),
      el('span', null, isReceived ? 'Private — never exposed to new connections' : isPublic ? (state.perms.browse ? 'Browsable on Wi-Fi' : 'Hidden until you tap Share Public') : 'Remote Public folder')
    )
  );

  // Drag & drop files onto explorer card
  card.addEventListener('dragover', (ev) => { ev.preventDefault(); card.classList.add('drop-active'); });
  card.addEventListener('dragleave', () => card.classList.remove('drop-active'));
  card.addEventListener('drop', async (ev) => {
    ev.preventDefault();
    card.classList.remove('drop-active');
    const files = Array.from(ev.dataTransfer?.files || []);
    if (!files.length) return;
    if (!isLocal && peer) {
      await sendPickedFilesToTargets(files, [{ kind: 'native', ...peer }]);
    } else if (allTargets.length > 0) {
      await sendPickedFilesToTargets(files, allTargets);
    } else {
      state.pendingSendFiles = files;
      switchTab('home');
      showToast('Now tap a device to send dropped files!', 'info');
    }
  });

  stage.appendChild(el('div', { class: 'files-shell' }, tabsBar, card));
}

function renderSessionSharesView(stage, tabsBar) {
  const rows = state.sessionShares.length
    ? state.sessionShares.map((o) => el('div', { class: 'f-row' },
        el('div', { class: 'f-icon' }, icon(iconForKind(fileKind(o.name, o.mime)), 16)),
        el('div', { class: 'f-info' },
          el('div', { class: 'f-name' }, o.name),
          el('div', { class: 'f-meta' }, `${formatBytes(o.size)} · Shared with ${o.targetId}`)
        ),
        el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: async () => {
            await invoke('clear_session_shares', { targetId: o.targetId });
            refreshLocalFiles();
          },
        }, 'Revoke')
      ))
    : [el('div', { class: 'radar-empty' }, 'No files shared in this session yet. Files you send to browser guests appear here and reset automatically when they disconnect.')];

  stage.appendChild(
    el('div', { class: 'files-shell' },
      tabsBar,
      el('div', { class: 'explorer-card' },
        el('div', { class: 'explorer-bar' },
          el('strong', { style: { fontSize: 'var(--text-xs)' } }, 'Active Session Shares (Auto-resets on disconnect)'),
          state.sessionShares.length ? el('button', {
            class: 'btn btn-danger-soft btn-sm',
            onClick: async () => {
              await invoke('clear_session_shares', { targetId: null });
              showToast('Cleared all session shares', 'info');
              refreshLocalFiles();
            },
          }, 'Clear all') : null
        ),
        el('div', { class: 'explorer-list' }, ...rows)
      )
    )
  );
}

/* ===========================
   VIEW: ZERO-INSTALL WEB GUEST MODE (Full Parity!)
   =========================== */
async function initGuestMode() {
  document.getElementById('nav-home')?.classList.remove('hidden');
  document.getElementById('nav-connections')?.classList.remove('hidden');
  document.getElementById('nav-files')?.classList.remove('hidden');
  document.getElementById('btn-transfers')?.classList.remove('hidden');
  document.getElementById('btn-settings')?.classList.remove('hidden');
  document.getElementById('mobile-nav')?.classList.remove('hidden');
  updateStatusPill();

  try {
    const info = await fetch('./api/info').then((r) => r.json());
    state.perms = info.perms || state.perms;
    state.guestHostInfo.publicEnabled = Boolean(info.publicEnabled);
    state.guestHostInfo.lanPaused = Boolean(info.lanPaused);
    state.guestHostInfo.version = info.version || state.guestHostInfo.version;
    state.guestHostInfo.os = info.os || state.guestHostInfo.os;
  } catch { /* noop */ }

  if (typeof EventSource !== 'undefined' && !guestEventSource) {
    const qs = `id=${encodeURIComponent(state.deviceId)}&name=${encodeURIComponent(state.deviceName)}&os=${encodeURIComponent(state.os)}&ua=${encodeURIComponent(state.browserLabel)}`;
    guestEventSource = new EventSource(`./api/events?${qs}`);
    guestEventSource.addEventListener('ready', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        state.guestHostInfo.name = d.hostName || GUEST_HOST_NAME;
        state.guestHostInfo.id = d.hostId || GUEST_HOST_ID;
        state.guestHostInfo.os = d.hostOs || GUEST_HOST_OS;
        state.guestHostInfo.version = d.hostVersion || GUEST_HOST_VER;
        state.guestHostInfo.publicEnabled = Boolean(d.publicEnabled);
        state.guestHostInfo.lanPaused = Boolean(d.lanPaused);
        if (d.perms) state.perms = d.perms;
        updateStatusPill();
        renderCurrent();
      } catch { /* noop */ }
    });
    guestEventSource.addEventListener('perms-updated', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        state.perms = d.perms || state.perms;
        state.guestHostInfo.publicEnabled = Boolean(d.publicEnabled);
        if (state.tab === 'files') refreshGuestFiles();
        else renderCurrent();
      } catch { /* noop */ }
    });
    guestEventSource.addEventListener('lan-status', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        state.guestHostInfo.lanPaused = Boolean(d.paused);
        updateStatusPill();
        renderCurrent();
      } catch { /* noop */ }
    });
    guestEventSource.addEventListener('incoming-files', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        for (const f of d.files || []) {
          if (!state.guestIncomingOffers.some((x) => x.token === f.token)) {
            state.guestIncomingOffers.unshift({ ...f, fromName: d.fromName || GUEST_HOST_NAME });
          }
        }
        showToast(`${d.fromName || 'Host'} sent ${(d.files || []).length} file(s)!`, 'ok', 4500);
        renderCurrent();
      } catch { /* noop */ }
    });
    guestEventSource.addEventListener('offers-cleared', () => {
      state.guestIncomingOffers = [];
      renderCurrent();
    });
    guestEventSource.addEventListener('files-changed', () => {
      if (state.tab === 'files') refreshGuestFiles();
    });
  }
  renderCurrent();
}

async function refreshGuestFiles() {
  if (!state.guestHostInfo.publicEnabled) {
    state.localEntries = [];
    state.localError = null;
    if (state.tab === 'files') renderGuestFiles();
    return;
  }
  state.localLoading = true;
  state.localError = null;
  if (state.tab === 'files') renderGuestFiles();
  try {
    const res = await fetch(`./api/files?path=${encodeURIComponent(state.localPath)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    state.localEntries = data.entries || [];
    if (data.perms) state.perms = data.perms;
  } catch (err) {
    state.localError = err.message;
    state.localEntries = [];
  } finally {
    state.localLoading = false;
    if (state.tab === 'files') renderGuestFiles();
  }
}

function renderGuestHome() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);
  const dl = detectOsDownload();

  const offersCard = state.guestIncomingOffers.length > 0 ? el('div', { class: 'guest-offer-card' },
    el('div', { class: 'guest-offer-head' },
      el('strong', { style: { fontSize: 'var(--text-sm)' } }, `Incoming from ${state.guestHostInfo.name} (${state.guestIncomingOffers.length})`),
      el('button', {
        class: 'btn btn-ghost btn-sm',
        onClick: () => { state.guestIncomingOffers = []; renderCurrent(); },
      }, 'Dismiss')
    ),
    el('div', { class: 'explorer-list' },
      ...state.guestIncomingOffers.map((f) => el('div', {
        class: 'f-row',
        onClick: (ev) => {
          if (ev.target.closest('a, button')) return;
          openUrlPreview(`.${f.previewUrl}`, `.${f.downloadUrl}`, f, false);
        },
      },
        el('div', { class: 'f-icon' }, icon(iconForKind(fileKind(f.name, f.mime)), 16)),
        el('div', { class: 'f-info' },
          el('div', { class: 'f-name' }, f.name),
          el('div', { class: 'f-meta' }, `${formatBytes(f.size)} · Tap to preview`)
        ),
        el('a', {
          href: `.${f.downloadUrl}&from=${encodeURIComponent(state.deviceName)}`,
          download: f.name,
          class: 'btn btn-primary btn-sm',
          onClick: () => bumpPeerStat(state.guestHostInfo.name, 'down', f.size, 0),
        }, icon('download', 13), 'Save')
      ))
    )
  ) : null;

  stage.appendChild(
    el('div', { class: 'home-wrap' },
      el('div', { class: 'identity-hero' },
        el('div', { class: 'identity-hero-left' },
          avatarEl(state.deviceId, 40),
          el('div', { style: { minWidth: 0 } },
            el('div', { class: 'identity-hero-name' }, state.deviceName),
            el('div', { class: 'identity-hero-sub' }, `Connected to ${state.guestHostInfo.name} · No install needed`)
          )
        ),
        el('a', { href: dl.url, target: '_blank', rel: 'noopener', class: 'btn btn-secondary btn-sm' },
          icon('download', 13), dl.label
        )
      ),
      state.guestHostInfo.lanPaused ? el('div', { class: 'callout warn' }, 'Host paused LAN transfers after idle time. Ask host to tap Resume.') : null,
      offersCard,
      el('div', { class: 'hero-actions' },
        el('button', {
          type: 'button', class: 'hero-card primary',
          disabled: !state.perms.upload || state.guestHostInfo.lanPaused,
          onClick: () => document.getElementById('picker-guest-upload').click(),
        },
          el('div', { class: 'hero-card-icon' }, icon('upload', 22)),
          el('div', null,
            el('div', { class: 'hero-card-title' }, 'Send'),
            el('div', { class: 'hero-card-desc' }, `Send privately to ${state.guestHostInfo.name}`)
          )
        ),
        el('button', {
          type: 'button', class: 'hero-card',
          onClick: () => switchTab('files'),
        },
          el('div', { class: 'hero-card-icon' }, icon('folder', 22)),
          el('div', null,
            el('div', { class: 'hero-card-title' }, 'Files'),
            el('div', { class: 'hero-card-desc' }, state.guestHostInfo.publicEnabled ? 'Browse Public & Incoming' : 'View Incoming files')
          )
        )
      ),
      el('div', { class: 'radar-card' },
        el('div', { class: 'radar-head' },
          el('div', { class: 'radar-title' }, el('span', { class: 'radar-pulse' }), el('span', null, 'Connected Host'))
        ),
        el('div', { class: 'radar-grid' },
          el('button', {
            type: 'button', class: 'radar-peer connected',
            onClick: () => switchTab('connections'),
          },
            avatarEl(state.guestHostInfo.id || state.guestHostInfo.name, 48),
            el('div', { class: 'radar-peer-name' }, state.guestHostInfo.name),
            el('div', { class: 'conn-badge-row', style: { justifyContent: 'center' } },
              el('span', { class: 'badge ok' }, 'Host App'),
              el('span', { class: 'badge' }, state.guestHostInfo.os)
            )
          )
        )
      )
    )
  );
}

function renderGuestFiles() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);

  const incomingList = state.guestIncomingOffers.length
    ? state.guestIncomingOffers.map((f) => el('div', {
        class: 'f-row',
        onClick: (ev) => {
          if (ev.target.closest('a, button')) return;
          openUrlPreview(`.${f.previewUrl}`, `.${f.downloadUrl}`, f, false);
        },
      },
        el('div', { class: 'f-icon' }, icon(iconForKind(fileKind(f.name, f.mime)), 16)),
        el('div', { class: 'f-info' },
          el('div', { class: 'f-name' }, f.name),
          el('div', { class: 'f-meta' }, `${formatBytes(f.size)} · Sent to you`)
        ),
        el('a', {
          href: `.${f.downloadUrl}&from=${encodeURIComponent(state.deviceName)}`,
          download: f.name, class: 'btn btn-primary btn-sm',
        }, icon('download', 13), 'Save')
      ))
    : [el('div', { class: 'radar-empty' }, 'No files sent to you yet. When the host sends files, they appear here automatically.')];

  const publicList = !state.guestHostInfo.publicEnabled
    ? [el('div', { class: 'radar-empty' }, 'The host keeps their Public folder private for now.')]
    : state.localLoading
      ? [el('div', { class: 'radar-empty' }, 'Loading…')]
      : state.localError
        ? [el('div', { class: 'radar-empty' }, state.localError)]
        : !state.localEntries.length
          ? [el('div', { class: 'radar-empty' }, 'Public folder is empty.')]
          : filterAndSortEntries(state.localEntries).map((item) => el('div', {
              class: 'f-row',
              onClick: (ev) => {
                if (ev.target.closest('a, button')) return;
                if (item.isDir) { state.localPath = item.path; refreshGuestFiles(); }
                else openRemotePreview('', item);
              },
            },
              el('div', { class: `f-icon${item.isDir ? ' dir' : ''}` }, icon(iconForKind(item.isDir ? 'dir' : fileKind(item.name, item.mime)), 16)),
              el('div', { class: 'f-info' },
                el('div', { class: 'f-name' }, item.name),
                el('div', { class: 'f-meta' }, item.isDir ? 'Folder' : `${formatBytes(item.size)} · Tap to open`)
              ),
              !item.isDir ? el('a', {
                href: `./api/download?path=${encodeURIComponent(item.path)}&from=${encodeURIComponent(state.deviceName)}`,
                download: item.name, class: 'btn btn-secondary btn-sm',
              }, icon('download', 13), 'Save') : null
            ));

  stage.appendChild(
    el('div', { class: 'home-wrap' },
      el('div', { class: 'explorer-card' },
        el('div', { class: 'explorer-bar' },
          el('strong', { style: { fontSize: 'var(--text-xs)' } }, `Shared with you (${state.guestIncomingOffers.length})`),
          state.perms.upload ? el('button', {
            class: 'btn btn-primary btn-sm',
            onClick: () => document.getElementById('picker-guest-upload').click(),
          }, icon('upload', 12), 'Send files') : null
        ),
        el('div', { class: 'explorer-list' }, ...incomingList)
      ),
      el('div', { class: 'explorer-card' },
        el('div', { class: 'explorer-bar' },
          el('strong', { style: { fontSize: 'var(--text-xs)' } }, `Host Public Folder ${state.guestHostInfo.publicEnabled ? '' : '(Private)'}`),
          el('button', { class: 'btn-icon', title: 'Refresh', onClick: refreshGuestFiles }, icon('refresh', 14))
        ),
        el('div', { class: 'explorer-list' }, ...publicList)
      )
    )
  );
}

/* ===========================
   VIEW: DOWNLOAD LANDING (GitHub Pages)
   =========================== */
function renderDownloadLanding() {
  document.getElementById('nav-home')?.classList.add('hidden');
  document.getElementById('nav-connections')?.classList.add('hidden');
  document.getElementById('nav-files')?.classList.add('hidden');
  document.getElementById('btn-transfers')?.classList.add('hidden');
  document.getElementById('btn-settings')?.classList.add('hidden');
  document.getElementById('mobile-nav')?.classList.add('hidden');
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
      el('p', { class: 'landing-sub' }, 'Direct Wi-Fi file sharing with zero cloud, zero accounts, and zero setup. One device runs the app; any browser can join.'),
      el('div', { class: 'dl-grid' },
        dlBtn('Android', 'ARM64 APK', `${base}/Fero-v${APP_VERSION}-android-arm64.apk`),
        dlBtn('Windows', 'x64 Installer', `${base}/Fero_${APP_VERSION}_x64-setup.exe`),
        dlBtn('macOS', 'Apple Silicon DMG', `${base}/Fero_${APP_VERSION}_aarch64.dmg`),
        dlBtn('Linux', 'AMD64 AppImage', `${base}/Fero_${APP_VERSION}_amd64.AppImage`)
      ),
      el('a', { href: RELEASE_LATEST_PAGE, target: '_blank', rel: 'noopener', class: 'hint' }, `View all v${APP_VERSION} release assets on GitHub →`)
    )
  );
}

/* ===========================
   MODALS: PREVIEW (LOCAL + REMOTE + TEXT + OPEN WITH APP), QR, IP, SETTINGS
   =========================== */
function openLocalPreview(fullRel, item) {
  openUrlPreview(localPreviewUrl(fullRel, false), localPreviewUrl(fullRel, true), item, true, fullRel);
}

function openRemotePreview(baseUrl, item) {
  const cleanBase = baseUrl ? baseUrl.replace(/\/$/, '') : '';
  const previewUrl = `${cleanBase}/api/preview?path=${encodeURIComponent(item.path)}`;
  const downloadUrl = `${cleanBase}/api/download?path=${encodeURIComponent(item.path)}`;
  openUrlPreview(previewUrl, downloadUrl, item, false, null);
}

function openUrlPreview(previewUrl, downloadUrl, item, isLocal, fullRel) {
  const kind = fileKind(item.name, item.mime);
  const close = () => { bd.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);

  let mediaEl;
  if (kind === 'image') mediaEl = el('img', { src: previewUrl, alt: item.name });
  else if (kind === 'video') mediaEl = el('video', { src: previewUrl, controls: true });
  else if (kind === 'audio') mediaEl = el('audio', { src: previewUrl, controls: true });
  else if ((item.mime || '').includes('pdf') || item.name.toLowerCase().endsWith('.pdf')) {
    mediaEl = el('iframe', { src: previewUrl, title: item.name, style: { width: '100%', height: '60vh', border: '0' } });
  } else if (isTextLike(item.name, item.mime) && (item.size || 0) < 512 * 1024) {
    const pre = el('pre', { class: 'preview-text' }, 'Loading preview…');
    fetch(previewUrl)
      .then((r) => r.text())
      .then((t) => { pre.textContent = t; })
      .catch(() => { pre.textContent = 'Could not load text preview.'; });
    mediaEl = pre;
  } else {
    mediaEl = el('div', { class: 'radar-empty' },
      el('div', null, 'No inline preview for this file type.'),
      el('div', { class: 'hint' }, isLocal && isTauriDesktop() ? 'Click "Open with app" below to open it.' : 'Save it to open with your device\'s default app.')
    );
  }

  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': item.name },
      el('div', { class: 'modal-header' },
        el('div', { style: { minWidth: 0 } },
          el('h2', { class: 'modal-title', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.name),
          el('span', { class: 'hint' }, formatBytes(item.size))
        ),
        el('button', { class: 'btn-icon', 'aria-label': 'Close preview', onClick: close }, icon('x', 18))
      ),
      el('div', { class: 'modal-body' }, el('div', { class: 'preview-stage' }, mediaEl)),
      el('div', { class: 'modal-footer' },
        isLocal && IS_NATIVE ? el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: async () => {
            try { await invoke('open_local_file', { path: fullRel }); }
            catch (err) { showToast(String(err), 'info', 4000); }
          },
        }, isTauriDesktop() ? 'Open with app' : 'Open info') : null,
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
  if (lanUrl) {
    const qr = createQrSvgElement(lanUrl, 2);
    if (qr) qrBox.appendChild(qr.svg);
  } else {
    qrBox.appendChild(el('span', { class: 'hint' }, 'Local server starting…'));
  }

  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog narrow', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Receive files' },
      el('div', { class: 'modal-header' },
        el('h2', { class: 'modal-title' }, 'Receive'),
        el('button', { class: 'btn-icon', onClick: close }, icon('x', 18))
      ),
      el('div', { class: 'modal-body', style: { alignItems: 'center', textAlign: 'center' } },
        qrBox,
        el('div', { class: 'web-join-url', style: { width: '100%' } }, lanUrl || 'Starting…'),
        el('p', { class: 'hint', style: { margin: 0 } }, 'Incoming files save privately into Received/. New connections never see old files.'),
        lanUrl ? el('button', {
          class: 'btn btn-primary btn-sm',
          onClick: async () => { await copyText(lanUrl); showToast('Link copied', 'ok'); },
        }, icon('copy', 13), 'Copy address') : null
      )
    )
  );
  document.body.appendChild(bd);
}

function openManualIpModal() {
  const close = () => { bd.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);

  const inp = el('input', {
    type: 'text', class: 'input mono',
    placeholder: state.lanInfo?.ip ? `${state.lanInfo.ip.split('.').slice(0, 3).join('.')}.` : '192.168.1.42:4183',
  });
  const submit = async () => {
    try {
      const url = normalizePeerUrl(inp.value);
      close();
      await connectToPeer(url, true);
    } catch (err) { showToast(err.message || 'Invalid address', 'warn'); }
  };
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog narrow', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Connect by IP' },
      el('div', { class: 'modal-header' },
        el('h2', { class: 'modal-title' }, 'Connect by IP'),
        el('button', { class: 'btn-icon', onClick: close }, icon('x', 18))
      ),
      el('div', { class: 'modal-body' },
        el('p', { class: 'hint', style: { margin: 0 } }, 'Enter the address shown on the other Fero app.'),
        inp
      ),
      el('div', { class: 'modal-footer' },
        el('button', { class: 'btn btn-ghost btn-sm', onClick: close }, 'Cancel'),
        el('button', { class: 'btn btn-primary btn-sm', onClick: submit }, 'Connect')
      )
    )
  );
  document.body.appendChild(bd);
  setTimeout(() => inp.focus(), 40);
}

function openSettingsModal() {
  const close = () => { bd.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);

  const nameInput = el('input', { type: 'text', class: 'input', value: state.deviceName, maxlength: '48' });
  const updateStatusEl = el('span', { class: 'hint' }, `Current version: v${APP_VERSION}`);

  const makePermSwitch = (title, desc, key) =>
    el('div', { class: 'switch-row' },
      el('div', { class: 'switch-info' }, el('span', { class: 'switch-title' }, title), el('span', { class: 'switch-desc' }, desc)),
      el('label', { class: 'switch' },
        el('input', {
          type: 'checkbox', checked: Boolean(state.perms[key]),
          onChange: async (ev) => {
            state.perms[key] = ev.target.checked;
            try {
              await invoke('set_perms', { perms: state.perms });
              showToast('Permission saved', 'ok');
              renderCurrent();
            } catch (err) { showToast(String(err), 'error'); }
          },
        }),
        el('span', { class: 'switch-track' })
      )
    );

  const themeSeg = el('div', { class: 'seg' },
    ['dark', 'light', 'system'].map((mode) =>
      el('button', {
        type: 'button', class: state.theme === mode ? 'active' : '',
        onClick: () => {
          state.theme = mode;
          applyTheme();
          try { localStorage.setItem('fero.theme', JSON.stringify(mode)); } catch { /* noop */ }
          if (IS_NATIVE) invoke('set_prefs', { theme: mode }).catch(() => {});
          for (const b of themeSeg.children) b.classList.remove('active');
          themeSeg.children[['dark', 'light', 'system'].indexOf(mode)]?.classList.add('active');
        },
      }, mode[0].toUpperCase() + mode.slice(1))
    )
  );

  let verTaps = 0;
  let tapReset = null;
  const onVerTap = () => {
    verTaps++;
    clearTimeout(tapReset);
    tapReset = setTimeout(() => { verTaps = 0; }, 2200);
    if (verTaps >= 7) {
      verTaps = 0;
      state.devUnlocked = true;
      toggleDevMode(true);
      close();
      showToast('Developer options unlocked', 'ok');
    } else if (verTaps >= 4) {
      showToast(`${7 - verTaps} more taps to unlock developer options`, 'info', 1400);
    }
  };

  const idleSelect = el('select', {
    class: 'select-sm',
    value: String(state.idleTimeoutMins),
    onChange: (ev) => {
      state.idleTimeoutMins = Number(ev.target.value);
      try { localStorage.setItem('fero.idleMins', JSON.stringify(state.idleTimeoutMins)); } catch { /* noop */ }
      touchActivity();
    },
  },
    el('option', { value: '5' }, '5 min'),
    el('option', { value: '15' }, '15 min'),
    el('option', { value: '30' }, '30 min'),
    el('option', { value: '0' }, 'Never')
  );

  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog narrow', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Settings' },
      el('div', { class: 'modal-header' },
        el('h2', { class: 'modal-title' }, 'Settings'),
        el('button', { class: 'btn-icon', onClick: close }, icon('x', 18))
      ),
      el('div', { class: 'modal-body' },
        el('div', { class: 'field' },
          el('label', null, 'Device Name'),
          el('div', { class: 'row-inline', style: { flexWrap: 'nowrap' } },
            nameInput,
            el('button', {
              class: 'btn btn-secondary btn-sm',
              onClick: async () => {
                const v = nameInput.value.trim();
                if (!v) return;
                if (IS_NATIVE) {
                  try { await invoke('set_device_name', { name: v }); } catch (err) { showToast(String(err), 'error'); return; }
                } else {
                  try { localStorage.setItem('fero.guestName', v); } catch { /* noop */ }
                }
                state.deviceName = v;
                renderCurrent();
                showToast('Name saved', 'ok');
              },
            }, 'Save')
          )
        ),
        el('div', { class: 'field' }, el('label', null, 'Appearance'), themeSeg),
        IS_NATIVE ? el('div', { class: 'divider' }) : null,
        IS_NATIVE ? el('div', { class: 'field' },
          el('label', null, 'Storage Folders'),
          el('div', { class: 'row-between', style: { gap: '8px' } },
            el('span', { class: 'hint mono', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `Private: ${state.receivedDir || 'Downloads/Fero/Received'}`),
            isTauriDesktop() ? el('button', { class: 'btn btn-secondary btn-sm', onClick: () => invoke('open_share_folder', { subfolder: 'Received' }).catch(() => {}) }, 'Open') : null
          ),
          el('div', { class: 'row-between', style: { gap: '8px' } },
            el('span', { class: 'hint mono', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `Public: ${state.publicDir || 'Downloads/Fero/Public'}`),
            isTauriDesktop() ? el('button', { class: 'btn btn-secondary btn-sm', onClick: () => invoke('open_share_folder', { subfolder: 'Public' }).catch(() => {}) }, 'Open') : null
          )
        ) : null,
        IS_NATIVE ? el('div', { class: 'divider' }) : null,
        IS_NATIVE ? el('div', { class: 'field' },
          el('label', null, 'Privacy & Permissions'),
          makePermSwitch('Share Public folder', 'Off by default. Received/ is always private.', 'browse'),
          makePermSwitch('Allow receiving files', 'Devices can send files to your Received folder.', 'upload'),
          makePermSwitch('Allow editing Public folder', 'Rename & delete inside Public only.', 'delete')
        ) : null,
        el('div', { class: 'divider' }),
        el('div', { class: 'field' },
          el('label', null, 'Transfer Mode'),
          el('div', { class: 'switch-row' },
            el('div', { class: 'switch-info' },
              el('span', { class: 'switch-title' }, 'Internet transfer (this session)'),
              el('span', { class: 'switch-desc' }, 'Off by default. Uses short-code WebRTC P2P; LAN stays primary.')
            ),
            el('label', { class: 'switch' },
              el('input', {
                type: 'checkbox', checked: Boolean(state.internetTransfer),
                onChange: (ev) => {
                  touchActivity();
                  if (ev.target.checked) {
                    state.internetTransfer = true;
                    showToast('Session Internet transfer enabled — open Connections', 'ok');
                  } else {
                    disableInternetSession('Internet transfer turned off');
                  }
                  updateStatusPill();
                  renderCurrent();
                },
              }),
              el('span', { class: 'switch-track' })
            )
          ),
          el('div', { class: 'switch-row' },
            el('div', { class: 'switch-info' },
              el('span', { class: 'switch-title' }, 'Auto-off when idle'),
              el('span', { class: 'switch-desc' }, 'Turns off Internet & pauses LAN transfers after idle time.')
            ),
            idleSelect
          )
        ),
        IS_NATIVE ? el('div', { class: 'divider' }) : null,
        IS_NATIVE ? el('div', { class: 'field' },
          el('label', null, 'Updates'),
          el('div', { class: 'row-between' },
            updateStatusEl,
            el('button', {
              class: 'btn btn-secondary btn-sm',
              onClick: async () => {
                updateStatusEl.textContent = 'Checking…';
                const rel = await checkForAppUpdate(APP_VERSION);
                if (rel.available) { updateStatusEl.textContent = `v${rel.version} available!`; showUpdateBanner(rel); }
                else if (rel.offline) updateStatusEl.textContent = 'Offline — try again later.';
                else updateStatusEl.textContent = `Up to date (v${APP_VERSION}).`;
              },
            }, icon('refresh', 12), 'Check now')
          )
        ) : null,
        state.devUnlocked ? el('div', { class: 'divider' }) : null,
        state.devUnlocked ? el('div', { class: 'field' },
          el('label', null, 'Developer Options'),
          el('div', { class: 'switch-row' },
            el('div', { class: 'switch-info' },
              el('span', { class: 'switch-title' }, 'Developer mode'),
              el('span', { class: 'switch-desc' }, 'Show diagnostics dock. Turn off to re-hide Developer Options.')
            ),
            el('label', { class: 'switch' },
              el('input', {
                type: 'checkbox', checked: Boolean(state.devMode),
                onChange: (ev) => {
                  if (!ev.target.checked) {
                    state.devMode = false;
                    state.devUnlocked = false;
                    devtools?.close();
                    close();
                    showToast('Developer options turned off', 'info');
                  } else {
                    toggleDevMode(true);
                  }
                },
              }),
              el('span', { class: 'switch-track' })
            )
          )
        ) : null,
        el('div', { class: 'divider' }),
        el('div', { class: 'about-row' },
          el('span', null, 'About Fero'),
          el('button', { type: 'button', class: 'about-version-btn mono', onClick: onVerTap }, `v${APP_VERSION} · ${IS_GUEST ? 'Web Guest' : 'Native LAN'}`)
        )
      ),
      el('div', { class: 'modal-footer' },
        el('button', { class: 'btn btn-primary btn-sm', onClick: close }, 'Done')
      )
    )
  );
  document.body.appendChild(bd);
}

function showUpdateBanner(rel) {
  state.availableRelease = rel;
  document.getElementById('update-banner-text').textContent = `Fero v${rel.version} is available.`;
  document.getElementById('btn-update-action').textContent =
    rel.source === 'tauri' ? 'Update & Restart' : (rel.source === 'android' ? 'Download APK' : 'Download');
  document.getElementById('update-banner').classList.remove('hidden');
}

function toggleDevMode(forceVal) {
  if (!state.devUnlocked) { state.devMode = false; devtools?.close(); return; }
  state.devMode = typeof forceVal === 'boolean' ? forceVal : !state.devMode;
  state.devMode ? devtools?.open() : devtools?.close();
}

/* Global Event Bindings */
function bindGlobalEvents() {
  for (const evName of ['pointerdown', 'keydown', 'touchstart']) {
    window.addEventListener(evName, touchActivity, { passive: true });
  }

  document.getElementById('btn-status-pill')?.addEventListener('click', () => {
    if (IS_NATIVE || IS_GUEST) switchTab('connections');
  });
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
      try {
        state.lanInfo = await invoke('set_lan_paused', { paused: false });
        state.lanPaused = false;
        showToast('LAN transfers resumed', 'ok');
      } catch { /* noop */ }
    }
    updateIdleBanner();
    updateStatusPill();
    renderCurrent();
  });

  document.getElementById('btn-update-action')?.addEventListener('click', async () => {
    const rel = state.availableRelease;
    if (!rel) return;
    if (rel.source === 'tauri' && isTauriDesktop()) {
      try { showToast('Installing update…', 'info'); await installTauriUpdate(); }
      catch (err) { showToast(String(err), 'warn'); window.open(rel.url || RELEASE_LATEST_PAGE, '_blank', 'noopener'); }
    } else {
      window.open(rel.url || RELEASE_LATEST_PAGE, '_blank', 'noopener');
    }
  });
  document.getElementById('btn-update-dismiss')?.addEventListener('click', () => {
    document.getElementById('update-banner').classList.add('hidden');
  });

  document.getElementById('picker-send-files')?.addEventListener('change', async (ev) => {
    const files = Array.from(ev.target.files || []);
    ev.target.value = '';
    if (!files.length) return;
    const targets = state.pendingTargetOverride || getAllTargets();
    state.pendingTargetOverride = null;
    if (targets.length > 0) {
      await sendPickedFilesToTargets(files, targets);
    } else {
      state.pendingSendFiles = files;
      switchTab('home');
      showToast('Now tap a nearby device to send!', 'info');
    }
  });

  document.getElementById('picker-guest-upload')?.addEventListener('change', async (ev) => {
    const files = Array.from(ev.target.files || []);
    ev.target.value = '';
    if (!files.length) return;
    switchTab('transfers');
    for (const f of files) {
      try {
        await uploadBrowserFileToUrl(location.origin, state.guestHostInfo.name, f, '/');
      } catch (err) { showToast(err.message, 'error'); }
    }
    showToast(`Sent ${files.length} ${files.length === 1 ? 'file' : 'files'} to ${state.guestHostInfo.name}`, 'ok');
  });
}

/* Bootstrap */
async function start() {
  initIcons();
  applyTheme();
  bindGlobalEvents();
  startIdleMonitor();

  // Keep connected duration ticking cleanly while on Connections tab (skip while typing in an input/textarea)
  if (durationTimer) clearInterval(durationTimer);
  durationTimer = setInterval(() => {
    const ae = document.activeElement;
    const typing = ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA');
    if (state.tab === 'connections' && !typing && !state.internetTransfer && (getAllTargets().length > 0 || IS_GUEST)) {
      renderConnections();
    }
  }, 15000);

  if (IS_GUEST) {
    await initGuestMode();
    return;
  }
  if (!IS_NATIVE) {
    renderDownloadLanding();
    return;
  }

  document.getElementById('mobile-nav')?.classList.remove('hidden');
  try {
    const boot = await invoke('get_app_state');
    state.deviceId = boot.deviceId;
    state.deviceName = boot.deviceName;
    state.os = boot.os;
    state.shareDir = boot.shareDir;
    state.shareDirName = boot.shareDirName;
    state.publicDir = boot.publicDir || '';
    state.receivedDir = boot.receivedDir || '';
    state.localPreviewToken = boot.localPreviewToken || '';
    state.perms = boot.perms || state.perms;
    state.theme = boot.theme || 'dark';
    state.autoCheckUpdates = Boolean(boot.autoCheckUpdates);
    state.lanInfo = boot.lanInfo || null;
    state.lanPaused = Boolean(boot.lanInfo?.lanPaused);
    // Internet transfer is ALWAYS off by default on launch (session-only!)
    state.internetTransfer = false;
    applyTheme();
  } catch (err) {
    showToast(`Startup warning: ${err}`, 'warn');
  }

  devtools = new DevToolsPanel(document.getElementById('devtools-dock'), {
    appVersion: APP_VERSION,
    getSnapshot: () => ({
      deviceName: state.deviceName,
      lanUrl: state.lanInfo?.lanUrl || '',
      lanPaused: state.lanPaused,
      internetTransfer: state.internetTransfer,
      publicBrowse: state.perms.browse,
      connectedCount: state.connectedPeers.size,
      guestCount: state.guestPeers.length,
      rtcCount: state.rtcPeers.size,
    }),
    onScanNow: () => runLanScan(false),
    onClose: () => toggleDevMode(false),
    onLock: () => { state.devUnlocked = false; state.devMode = false; devtools?.close(); },
    onToast: (m, k) => showToast(m, k),
  });

  updateStatusPill();
  renderHome();
  await refreshLocalFiles();

  // Live Rust events
  listen('fero://lan-ready', (ev) => {
    state.lanInfo = ev.payload;
    state.lanPaused = Boolean(ev.payload?.lanPaused);
    updateStatusPill();
    if (state.tab === 'home' || state.tab === 'connections') renderCurrent();
  });
  listen('fero://mdns-peers', (ev) => {
    state.mdnsPeers.clear();
    for (const p of ev.payload || []) {
      if (p.id && p.id !== state.deviceId) state.mdnsPeers.set(p.id, p);
    }
    if (state.tab === 'home') renderHome();
  });
  listen('fero://peer-hello', (ev) => {
    const p = ev.payload;
    if (!p || !p.id || p.id === state.deviceId) return;
    if (!state.connectedPeers.has(p.id)) {
      let ip = '', port = 4183;
      try { const u = new URL(p.url); ip = u.hostname; port = Number(u.port || 4183); } catch { /* noop */ }
      state.connectedPeers.set(p.id, {
        id: p.id, name: p.name, os: p.os || 'Device', url: p.url, ip, port,
        source: 'Incoming Hello', connectedAt: Date.now(), latencyMs: null,
        perms: { browse: false, upload: true, delete: false },
        path: '/', entries: [], loading: false, error: null, selected: new Set(),
      });
      showToast(`${p.name} connected`, 'ok');
      updateStatusPill();
      renderCurrent();
    }
  });
  listen('fero://guest-peers', (ev) => {
    const prevIds = new Set(state.guestPeers.map((g) => g.id));
    state.guestPeers = ev.payload?.peers || [];
    for (const g of state.guestPeers) {
      if (!prevIds.has(g.id)) showToast(`${g.name} joined via browser`, 'ok');
    }
    updateStatusPill();
    if (state.tab === 'home' || state.tab === 'connections') renderCurrent();
  });
  listen('fero://session-shares', (ev) => {
    state.sessionShares = ev.payload || [];
    if (state.tab === 'files' && state.activeFileTarget === 'session') renderFiles();
  });
  listen('fero://transfer', (ev) => upsertTransfer(ev.payload));
  listen('fero://files-changed', () => { refreshLocalFiles(); });

  runLanScan(true);
  scanTimer = setInterval(() => {
    if (!state.lanPaused && (state.tab === 'home' || state.tab === 'connections')) runLanScan(true);
  }, 18000);

  if (state.autoCheckUpdates) {
    setTimeout(async () => {
      const rel = await checkForAppUpdate(APP_VERSION);
      if (rel.available) showUpdateBanner(rel);
    }, 2500);
  }

  logger.info('app', `Fero v${APP_VERSION} native initialized`, { deviceName: state.deviceName, os: state.os });
}

start().catch((err) => {
  console.error('Fero init error:', err);
  showToast('Failed to start Fero: ' + (err?.message || err), 'error', 6000);
});
