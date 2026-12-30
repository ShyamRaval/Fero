/* Fero v2.0.0 — Xender-Simple Native App, Zero-Install Web Guest & Download Landing */
import {
  el, clearEl, formatBytes, formatSpeed, formatDuration, copyText, fileKind,
} from './utils.js';
import { createQrSvgElement } from './qr.js';
import { deviceColor, deviceInitials, deviceAvatarSvg } from './names.js';
import { logger } from './logger.js';
import { icon, iconForKind } from './ui/icons.js';
import { renderTransfersList } from './ui/transfers.js';
import { DevToolsPanel } from './ui/devtools.js';
import {
  isTauriRuntime, isTauriDesktop, checkForAppUpdate, installTauriUpdate, RELEASE_LATEST_PAGE,
} from './updater.js';

const APP_VERSION = '2.2.0';
const IS_NATIVE = isTauriRuntime();
const IS_GUEST = Boolean(document.querySelector('meta[name="fero-guest"]'));
const GUEST_HOST_NAME = document.querySelector('meta[name="fero-host-name"]')?.getAttribute('content') || 'Fero Host';

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const listen = (ev, cb) => window.__TAURI__.event.listen(ev, cb);

/* Shared State */
const state = {
  // Identity & config
  deviceId: '',
  deviceName: IS_GUEST ? 'Browser Guest' : 'Fero',
  os: 'Device',
  shareDir: '',
  shareDirName: 'Fero',
  perms: { browse: false, upload: true, delete: false },
  theme: 'dark',
  autoCheckUpdates: IS_NATIVE,
  internetTransfer: false, // always off by default, session-only
  lastActivityAt: Date.now(),
  idleTimeoutMins: 15,
  devUnlocked: false,
  devMode: false,

  // Network & discovery
  lanInfo: null, // { active, port, lanUrl, ip, clientCount }
  guestPeers: [],
  mdnsPeers: new Map(),     // id -> peer
  scanPeers: new Map(),     // id -> peer
  connectedPeers: new Map(), // id -> { id, name, os, url, perms, path, entries, loading, error, selected }
  groups: (() => {
    try { return JSON.parse(localStorage.getItem('fero.groups') || '[]'); } catch { return []; }
  })(),
  scanning: false,

  // Navigation
  tab: 'home',              // 'home' | 'connections' | 'files' | 'transfers'
  activeFileTarget: 'local', // 'local' | peerId
  localPath: '/',
  localEntries: [],
  localLoading: false,
  localError: null,
  localSelected: new Set(),
  searchQuery: '',

  // Pending OS-picked files waiting for user to tap a peer ("Xender Send first" flow)
  pendingSendFiles: [], // File[]

  // Transfers: id -> transferRecord
  transfers: new Map(),
  drawerOpen: false,
  drawerBodyEl: null,

  // Updates
  availableRelease: null,
};

let devtools = null;
let drawerBackdropEl = null;
let scanTimer = null;

/* Theme */
function applyTheme() {
  const pref = state.theme;
  const resolved = pref === 'system'
    ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    : pref;
  document.documentElement.dataset.theme = resolved;
  const meta = document.getElementById('meta-theme-color');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0a0a0a' : '#fafafa');
  const btn = document.getElementById('btn-theme');
  if (btn) { clearEl(btn); btn.appendChild(icon(resolved === 'dark' ? 'sun' : 'moon', 16)); }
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

/* Transfers helpers */
function upsertTransfer(t) {
  if (!t || !t.id) return;
  const existing = state.transfers.get(t.id) || {};
  const merged = { ...existing, ...t };
  state.transfers.set(t.id, merged);
  updateTransferBadges();
  if (state.drawerOpen && state.drawerBodyEl) {
    renderTransfersList(state.drawerBodyEl, getTransfersSorted(), {
      onOpenFolder: () => { if (IS_NATIVE) invoke('open_share_folder').catch(() => {}); },
    });
  }
}

function getTransfersSorted() {
  return Array.from(state.transfers.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function updateTransferBadges() {
  const active = Array.from(state.transfers.values()).filter((t) => t.status === 'active').length;
  for (const id of ['transfer-badge', 'mob-transfer-badge']) {
    const node = document.getElementById(id);
    if (!node) continue;
    node.textContent = String(active);
    node.classList.toggle('hidden', active === 0);
  }
}

function openTransfersDrawer() {
  if (drawerBackdropEl) return;
  const body = el('div', { class: 'modal-body' });
  state.drawerBodyEl = body;
  state.drawerOpen = true;
  renderTransfersList(body, getTransfersSorted(), {
    onOpenFolder: () => { if (IS_NATIVE) invoke('open_share_folder').catch(() => {}); },
  });
  drawerBackdropEl = el('div', {
    class: 'drawer-backdrop',
    onClick: (ev) => { if (ev.target === drawerBackdropEl) closeTransfersDrawer(); },
  },
    el('div', { class: 'drawer-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Transfers' },
      el('div', { class: 'modal-header' },
        el('h2', { class: 'modal-title' }, 'Transfers'),
        el('div', { class: 'row-inline' },
          el('button', {
            class: 'btn btn-ghost btn-sm',
            onClick: () => {
              for (const [id, t] of state.transfers.entries()) {
                if (t.status !== 'active') state.transfers.delete(id);
              }
              renderTransfersList(body, getTransfersSorted(), {});
              updateTransferBadges();
            },
          }, 'Clear'),
          el('button', { class: 'btn-icon', 'aria-label': 'Close transfers', onClick: closeTransfersDrawer }, icon('x', 18))
        )
      ),
      body
    )
  );
  document.body.appendChild(drawerBackdropEl);
}

function closeTransfersDrawer() {
  if (!drawerBackdropEl) return;
  drawerBackdropEl.remove();
  drawerBackdropEl = null;
  state.drawerBodyEl = null;
  state.drawerOpen = false;
}

/* Upload arbitrary OS-picked File objects directly to a peer's /api/upload via XHR (with live progress!) */
function uploadBrowserFileToUrl(baseUrl, peerName, file, targetDir = '/') {
  return new Promise((resolve, reject) => {
    const cleanBase = baseUrl ? baseUrl.replace(/\/$/, '') : '';
    const qs = new URLSearchParams({
      dir: targetDir,
      name: file.name,
      from: state.deviceName || 'Browser Guest',
    });
    const txId = `xhr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const createdAt = Date.now();
    const started = performance.now();

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${cleanBase}/api/upload?${qs.toString()}`);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');

    upsertTransfer({
      id: txId, dir: 'up', peerName, name: file.name, size: file.size,
      transferred: 0, status: 'active', speedBps: 0, createdAt,
    });

    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const elapsed = Math.max(0.05, (performance.now() - started) / 1000);
      upsertTransfer({
        id: txId, transferred: ev.loaded, size: ev.total,
        speedBps: ev.loaded / elapsed, status: 'active',
      });
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const elapsed = Math.max(0.05, (performance.now() - started) / 1000);
        let parsed = {};
        try { parsed = JSON.parse(xhr.responseText || '{}'); } catch { /* noop */ }
        upsertTransfer({
          id: txId, transferred: file.size, size: file.size,
          speedBps: file.size / elapsed, status: 'done',
          sha256: parsed.sha256 || null, savedPath: parsed.path || null,
        });
        resolve(parsed);
      } else {
        let msg = `HTTP ${xhr.status}`;
        try { msg = JSON.parse(xhr.responseText)?.error || msg; } catch { /* noop */ }
        upsertTransfer({ id: txId, status: 'failed', error: msg, speedBps: 0 });
        reject(new Error(msg));
      }
    };

    xhr.onerror = () => {
      upsertTransfer({ id: txId, status: 'failed', error: 'Connection failed', speedBps: 0 });
      reject(new Error('Connection failed'));
    };

    xhr.send(file);
  });
}

/* Native Peer Discovery Helpers */
function getNearbyPeers() {
  const merged = new Map();
  for (const p of state.scanPeers.values()) merged.set(p.id, p);
  for (const p of state.mdnsPeers.values()) merged.set(p.id, p);
  for (const p of state.connectedPeers.values()) {
    if (!merged.has(p.id)) merged.set(p.id, { ...p, source: 'connected' });
  }
  return Array.from(merged.values())
    .filter((p) => p.id !== state.deviceId)
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function runLanScan(quiet = false) {
  if (!IS_NATIVE || state.scanning) return;
  state.scanning = true;
  updateStatusPill();
  try {
    const found = await invoke('scan_lan_peers');
    state.scanPeers.clear();
    for (const p of found || []) state.scanPeers.set(p.id, p);
    logger.info('lan', `Subnet scan finished (${state.scanPeers.size} found)`);
    if (!quiet) {
      showToast(state.scanPeers.size ? `Found ${state.scanPeers.size} nearby` : 'No other Fero apps found on Wi-Fi yet', 'info');
    }
  } catch (err) {
    logger.warn('lan', 'Subnet scan failed', err);
  } finally {
    state.scanning = false;
    updateStatusPill();
    if (state.tab === 'home') renderHome();
  }
}

async function connectToPeer(peerOrUrl, openFilesAfter = true) {
  const url = typeof peerOrUrl === 'string' ? normalizePeerUrl(peerOrUrl) : peerOrUrl.url;
  try {
    const info = await invoke('connect_peer', { url });
    const pid = info.id || url;
    const peer = {
      id: pid,
      name: info.name || (typeof peerOrUrl === 'object' ? peerOrUrl.name : 'Fero Device'),
      os: info.os || 'Device',
      url: info.lanUrl || url,
      perms: info.perms || { browse: true, upload: true, delete: false },
      path: '/',
      entries: [],
      loading: false,
      error: null,
      selected: new Set(),
    };
    state.connectedPeers.set(pid, peer);
    logger.info('lan', `Connected to ${peer.name} (${peer.url})`);
    updateStatusPill();

    // If user picked files first ("Xender Send first"), send immediately on tap!
    if (state.pendingSendFiles.length > 0) {
      const files = state.pendingSendFiles.slice();
      state.pendingSendFiles = [];
      await sendPickedFilesToTargets(files, [peer]);
      return;
    }

    showToast(`Connected to ${peer.name}`, 'ok');
    if (openFilesAfter) {
      state.activeFileTarget = pid;
      switchTab('files');
      await refreshPeerFiles(peer);
    } else {
      renderCurrent();
    }
  } catch (err) {
    showToast(err?.message || String(err) || 'Could not connect to device', 'warn');
  }
}

function disconnectPeer(peerId) {
  state.connectedPeers.delete(peerId);
  if (state.activeFileTarget === peerId) {
    const rest = Array.from(state.connectedPeers.keys());
    state.activeFileTarget = rest[0] || 'local';
  }
  updateStatusPill();
  renderCurrent();
}

function normalizePeerUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('Enter an IP address (e.g. 192.168.1.42:4183)');
  const withScheme = /^https?:\/\//i.test(s) ? s : `http://${s}`;
  const u = new URL(withScheme);
  if (!u.port) u.port = '4183';
  return `${u.protocol}//${u.host}/`;
}

async function sendPickedFilesToTargets(files, targets) {
  if (!files.length || !targets.length) return;
  openTransfersDrawer();
  let okCount = 0;
  await Promise.all(
    targets.flatMap((peer) =>
      files.map((file) =>
        uploadBrowserFileToUrl(peer.url, peer.name, file, peer.path || '/')
          .then(() => { okCount++; })
          .catch((err) => showToast(`Failed ${file.name} → ${peer.name}: ${err.message}`, 'error'))
      )
    )
  );
  if (okCount > 0) showToast(`Sent ${okCount} ${okCount === 1 ? 'file' : 'files'}`, 'ok');
  renderCurrent();
}

/* Native Local & Remote Files */
async function refreshLocalFiles() {
  if (!IS_NATIVE) return;
  state.localLoading = true;
  state.localError = null;
  if (state.tab === 'files' && state.activeFileTarget === 'local') renderFiles();
  try {
    state.localEntries = await invoke('list_local_files', { path: state.localPath });
  } catch (err) {
    state.localError = String(err);
    state.localEntries = [];
  } finally {
    state.localLoading = false;
    if (state.tab === 'files' && state.activeFileTarget === 'local') renderFiles();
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

/* Status Pill & Nav */
function updateStatusPill() {
  const pill = document.getElementById('btn-status-pill');
  const txt = document.getElementById('status-text');
  pill.classList.remove('connected', 'scanning');

  if (IS_GUEST) {
    pill.classList.add('connected');
    txt.textContent = GUEST_HOST_NAME;
    return;
  }
  if (!IS_NATIVE) {
    txt.textContent = 'Desktop & Android';
    return;
  }
  const conn = state.connectedPeers.size;
  const guests = state.guestPeers.length;
  if (conn > 0) {
    pill.classList.add('connected');
    txt.textContent = `${conn} ${conn === 1 ? 'device' : 'devices'} connected`;
  } else if (guests > 0) {
    pill.classList.add('connected');
    txt.textContent = `${guests} browser ${guests === 1 ? 'guest' : 'guests'}`;
  } else if (state.scanning) {
    pill.classList.add('scanning');
    txt.textContent = 'Scanning Wi-Fi…';
  } else if (state.lanInfo?.ip && state.lanInfo.ip !== '127.0.0.1') {
    txt.textContent = state.lanInfo.ip;
  } else {
    txt.textContent = 'Local Wi-Fi';
  }
}

function saveGroups() {
  try { localStorage.setItem('fero.groups', JSON.stringify(state.groups)); } catch { /* noop */ }
}

function touchActivity() {
  state.lastActivityAt = Date.now();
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
    if (state.activeFileTarget === 'local') refreshLocalFiles();
    else refreshPeerFiles(state.connectedPeers.get(state.activeFileTarget));
  }
  renderCurrent();
}

function renderTransfersTab() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);
  const body = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } });
  renderTransfersList(body, getTransfersSorted(), {
    onOpenFolder: () => { if (IS_NATIVE) invoke('open_share_folder').catch(() => {}); },
  });
  stage.appendChild(
    el('div', { class: 'home-wrap' },
      el('div', { class: 'identity-hero' },
        el('div', { class: 'identity-hero-left' },
          deviceAvatarSvg(state.deviceId || state.deviceName, 40),
          el('div', null,
            el('div', { class: 'identity-hero-name' }, 'Transfers'),
            el('div', { class: 'identity-hero-sub' }, `${state.transfers.size} item${state.transfers.size === 1 ? '' : 's'} this session`)
          )
        ),
        el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: () => {
            for (const [id, t] of state.transfers) {
              if (t.status !== 'active') state.transfers.delete(id);
            }
            updateTransferBadges();
            renderTransfersTab();
          },
        }, 'Clear done')
      ),
      body
    )
  );
}

function renderConnections() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);
  const connected = Array.from(state.connectedPeers.values());
  const lanUrl = state.lanInfo?.lanUrl || '';

  const peerListEl = connected.length
    ? el('div', { class: 'peer-grid' },
        ...connected.map((peer) => el('div', { class: 'peer-tile connected' },
          deviceAvatarSvg(peer.id || peer.name, 40),
          el('div', { class: 'peer-tile-name' }, peer.name),
          el('div', { class: 'peer-tile-meta' }, `${peer.os || 'Device'} · Connected`),
          el('div', { class: 'row-inline', style: { marginTop: '8px', flexWrap: 'wrap', justifyContent: 'center' } },
            el('button', {
              class: 'btn btn-secondary btn-sm',
              onClick: () => { state.activeFileTarget = peer.id; switchTab('files'); },
            }, 'Files'),
            el('button', {
              class: 'btn btn-ghost btn-sm',
              onClick: () => {
                state.connectedPeers.delete(peer.id);
                state.pendingSendFiles = []; // privacy reset
                updateStatusPill();
                renderConnections();
                showToast(`Disconnected ${peer.name}`, 'info');
              },
            }, 'Disconnect')
          )
        ))
      )
    : el('div', { class: 'radar-empty' }, 'No active connections yet. Tap Scan or Add IP to connect.');

  const groupRows = state.groups.length
    ? state.groups.map((g) => el('div', { class: 'f-row' },
        deviceAvatarSvg(g.id, 34),
        el('div', { class: 'f-info' },
          el('div', { class: 'f-name' }, g.name),
          el('div', { class: 'f-meta' }, `${(g.memberIds || []).length} device${(g.memberIds || []).length === 1 ? '' : 's'}`)
        ),
        el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: () => {
            if (!connected.length) { showToast('Connect devices first', 'warn'); return; }
            document.getElementById('picker-send-files').click();
          },
        }, icon('send', 12), 'Send'),
        el('button', {
          class: 'btn-icon',
          title: 'Delete group',
          onClick: () => {
            state.groups = state.groups.filter((x) => x.id !== g.id);
            saveGroups();
            renderConnections();
          },
        }, icon('trash', 14))
      ))
    : [el('div', { class: 'radar-empty' }, 'Create a group to send files to multiple devices at once.')];

  stage.appendChild(
    el('div', { class: 'home-wrap' },
      el('div', { class: 'identity-hero' },
        el('div', { class: 'identity-hero-left' },
          deviceAvatarSvg(state.deviceId || state.deviceName, 40),
          el('div', null,
            el('div', { class: 'identity-hero-name' }, 'Connections'),
            el('div', { class: 'identity-hero-sub' }, state.internetTransfer ? 'LAN primary · Internet transfer ON (session)' : 'Local Wi-Fi only · Privacy mode')
          )
        ),
        el('div', { class: 'row-inline', style: { flexWrap: 'nowrap' } },
          el('button', {
            class: 'btn btn-secondary btn-sm',
            onClick: () => runScan(),
          }, icon('refresh', 13), state.scanning ? 'Scanning…' : 'Scan'),
          el('button', {
            class: 'btn btn-primary btn-sm',
            onClick: openAddIpModal,
          }, icon('plus', 13), 'Add IP')
        )
      ),
      el('div', { class: 'radar-card' },
        el('div', { class: 'radar-head' },
          el('span', { class: 'radar-title' }, `Connected Devices (${connected.length})`),
          el('span', { class: 'badge' }, state.internetTransfer ? 'LAN + Internet' : 'LAN Only')
        ),
        peerListEl
      ),
      el('div', { class: 'radar-card' },
        el('div', { class: 'radar-head' },
          el('span', { class: 'radar-title' }, icon('users', 14), ` Groups (${state.groups.length})`),
          el('button', {
            class: 'btn btn-secondary btn-sm',
            onClick: () => {
              const name = window.prompt('Group name (e.g. Home Devices):');
              if (!name || !name.trim()) return;
              const memberIds = connected.map((p) => p.id);
              state.groups.push({ id: `grp-${Date.now()}`, name: name.trim(), memberIds });
              saveGroups();
              renderConnections();
              showToast(`Created group "${name.trim()}"`, 'ok');
            },
          }, icon('plus', 12), 'New group')
        ),
        el('div', { class: 'explorer-list' }, ...groupRows)
      ),
      lanUrl ? el('div', { class: 'radar-card' },
        el('div', { class: 'radar-head' },
          el('span', { class: 'radar-title' }, 'Invite device without the app')
        ),
        el('div', { class: 'hint' }, 'Share this link on the same Wi-Fi to send and receive files in any browser.'),
        el('div', { class: 'row-between', style: { gap: '8px', flexWrap: 'wrap' } },
          el('code', { class: 'web-join-url mono' }, lanUrl),
          el('button', {
            class: 'btn btn-secondary btn-sm',
            onClick: async () => { await copyText(lanUrl); showToast('Link copied', 'ok'); },
          }, icon('copy', 13), 'Copy')
        )
      ) : null
    )
  );
}

function renderCurrent() {
  if (IS_GUEST) {
    renderGuestView();
    return;
  }
  if (!IS_NATIVE) {
    renderDownloadLanding();
    return;
  }
  if (state.tab === 'connections') renderConnections();
  else if (state.tab === 'files') renderFiles();
  else if (state.tab === 'transfers') renderTransfersTab();
  else renderHome();
}

/* ===========================
   VIEW 1: NATIVE HOME (Xender-simple)
   =========================== */
function renderHome() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);

  const nearby = getNearbyPeers();
  const lanUrl = state.lanInfo?.lanUrl || '';
  const connectedCount = state.connectedPeers.size;

  const qrBox = el('div', { class: 'web-join-qr' });
  if (lanUrl) {
    const qr = createQrSvgElement(lanUrl, 1);
    if (qr) qrBox.appendChild(qr.svg);
  } else {
    qrBox.appendChild(el('span', { class: 'hint' }, 'Starting…'));
  }

  const wrap = el('div', { class: 'home-wrap' },
    // Identity strip
    el('div', { class: 'identity-hero' },
      el('div', { class: 'identity-hero-left' },
        el('div', { class: 'device-avatar', style: { background: deviceColor(state.deviceId) } }, deviceInitials(state.deviceName)),
        el('div', { style: { minWidth: 0 } },
          el('div', { class: 'identity-hero-name' }, state.deviceName),
          el('div', { class: 'identity-hero-sub' }, `${state.os} · Saving to ${state.shareDirName}`)
        )
      ),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onClick: openManualIpModal,
      }, icon('plus', 13), 'Add IP')
    ),

    // Pending send bar (when user picked files before picking a peer)
    state.pendingSendFiles.length > 0 ? el('div', { class: 'callout info row-between' },
      el('span', null, `${state.pendingSendFiles.length} ${state.pendingSendFiles.length === 1 ? 'file' : 'files'} ready — tap any device below to send`),
      el('button', {
        class: 'btn btn-ghost btn-sm',
        onClick: () => { state.pendingSendFiles = []; renderHome(); },
      }, 'Cancel')
    ) : null,

    // Giant Xender-style Send / Receive Buttons
    el('div', { class: 'hero-actions' },
      el('button', {
        type: 'button',
        class: 'hero-card primary',
        onClick: () => document.getElementById('picker-send-files').click(),
      },
        el('div', { class: 'hero-card-icon' }, icon('upload', 22)),
        el('div', null,
          el('div', { class: 'hero-card-title' }, 'Send'),
          el('div', { class: 'hero-card-desc' }, connectedCount > 1 ? `Stream to ${connectedCount} devices` : 'Pick photos, videos & files')
        )
      ),
      el('button', {
        type: 'button',
        class: 'hero-card',
        onClick: () => openReceiveQrModal(),
      },
        el('div', { class: 'hero-card-icon' }, icon('qr', 22)),
        el('div', null,
          el('div', { class: 'hero-card-title' }, 'Receive'),
          el('div', { class: 'hero-card-desc' }, 'Show QR for any device')
        )
      )
    ),

    // Live Nearby Devices Radar
    el('div', { class: 'radar-card' },
      el('div', { class: 'radar-head' },
        el('div', { class: 'radar-title' },
          el('span', { class: 'radar-pulse' }),
          el('span', null, `Nearby Devices (${nearby.length})`)
        ),
        el('div', { class: 'row-inline' },
          connectedCount >= 2 ? el('button', {
            type: 'button',
            class: 'btn btn-primary btn-sm',
            onClick: () => { document.getElementById('picker-send-files').click(); },
          }, `Send to all (${connectedCount})`) : null,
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
              const isConn = state.connectedPeers.has(p.id);
              return el('button', {
                type: 'button',
                class: `radar-peer${isConn ? ' connected' : ''}`,
                onClick: () => {
                  if (isConn && state.pendingSendFiles.length === 0) {
                    state.activeFileTarget = p.id;
                    switchTab('files');
                  } else {
                    connectToPeer(p, true);
                  }
                },
              },
                el('div', { class: 'radar-avatar', style: { background: deviceColor(p.id) } }, deviceInitials(p.name)),
                el('div', { class: 'radar-peer-name' }, p.name),
                el('div', { class: 'radar-peer-meta' }, isConn ? `Connected · Tap to browse` : `${p.os || 'Device'} · Tap to connect`)
              );
            })
          )
        : el('div', { class: 'radar-empty' },
            el('div', null, 'Open Fero on another phone or PC on the same Wi-Fi, and it will appear here automatically.'),
            el('div', { class: 'hint' }, 'No app on the other device? Share the QR code below.')
          )
    ),

    // Browser Guest Join Card (Xender's "no app needed" link)
    el('div', { class: 'web-join-card' },
      qrBox,
      el('div', { class: 'web-join-info' },
        el('strong', { style: { fontSize: 'var(--text-sm)' } }, 'Other device doesn\'t have Fero?'),
        el('span', { class: 'hint' }, 'Scan this QR or open the address below in any browser on the same Wi-Fi — send & receive files with zero install.'),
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
        el('button', { class: 'btn-icon', 'aria-label': 'Close', onClick: close }, icon('x', 18))
      ),
      el('div', { class: 'modal-body', style: { alignItems: 'center', textAlign: 'center' } },
        qrBox,
        el('div', { class: 'web-join-url', style: { width: '100%' } }, lanUrl || 'Starting…'),
        el('p', { class: 'hint', style: { margin: 0 } },
          `Scan with any phone camera or open in a browser on the same Wi-Fi. Incoming files save straight into "${state.shareDirName}".`
        ),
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
    type: 'text',
    class: 'input mono',
    placeholder: state.lanInfo?.ip ? `${state.lanInfo.ip.split('.').slice(0, 3).join('.')}.` : '192.168.1.42:4183',
  });

  const submit = async () => {
    try {
      const url = normalizePeerUrl(inp.value);
      close();
      await connectToPeer(url, true);
    } catch (err) {
      showToast(err.message || 'Invalid address', 'warn');
    }
  };
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog narrow', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Connect by IP' },
      el('div', { class: 'modal-header' },
        el('h2', { class: 'modal-title' }, 'Connect by IP'),
        el('button', { class: 'btn-icon', 'aria-label': 'Close', onClick: close }, icon('x', 18))
      ),
      el('div', { class: 'modal-body' },
        el('p', { class: 'hint', style: { margin: 0 } }, 'Enter the address shown on the other Fero app (for Wi-Fi networks that block discovery).'),
        inp
      ),
      el('div', { class: 'modal-footer' },
        el('button', { class: 'btn btn-ghost btn-sm', onClick: close }, 'Cancel'),
        el('button', { class: 'btn btn-primary btn-sm', onClick: submit }, 'Connect')
      )
    )
  );
  document.body.appendChild(bd);
  setTimeout(() => inp.focus(), 50);
}

/* ===========================
   VIEW 2: NATIVE FILES EXPLORER (Multi-peer tabs!)
   =========================== */
function renderFiles() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);

  const peers = Array.from(state.connectedPeers.values());
  const isLocal = state.activeFileTarget === 'local' || !state.connectedPeers.has(state.activeFileTarget);
  const peer = isLocal ? null : state.connectedPeers.get(state.activeFileTarget);
  if (isLocal) state.activeFileTarget = 'local';

  // Top peer switcher tabs
  const tabsBar = el('div', { class: 'peer-tabs-bar', role: 'tablist' },
    el('button', {
      type: 'button',
      class: `peer-pill${isLocal ? ' active' : ''}`,
      onClick: () => { state.activeFileTarget = 'local'; refreshLocalFiles(); renderFiles(); },
    }, icon('hardDrive', 13), 'This Device'),
    ...peers.map((p) =>
      el('div', {
        class: `peer-pill${!isLocal && peer?.id === p.id ? ' active' : ''}`,
        onClick: (ev) => {
          if (ev.target.closest('.peer-pill-close')) return;
          state.activeFileTarget = p.id;
          if (!p.entries.length) refreshPeerFiles(p);
          renderFiles();
        },
      },
        el('span', { class: 'peer-tab-dot', style: { width: '6px', height: '6px', borderRadius: '50%', background: 'var(--ok)' } }),
        el('span', null, p.name),
        el('button', {
          type: 'button',
          class: 'peer-pill-close',
          title: `Disconnect ${p.name}`,
          onClick: (ev) => { ev.stopPropagation(); disconnectPeer(p.id); },
        }, icon('x', 11))
      )
    ),
    el('button', {
      type: 'button',
      class: 'peer-pill',
      onClick: () => switchTab('home'),
    }, icon('plus', 13), 'Add device')
  );

  const curPath = isLocal ? state.localPath : (peer.path || '/');
  const rawEntries = isLocal ? state.localEntries : (peer.entries || []);
  const loading = isLocal ? state.localLoading : peer.loading;
  const error = isLocal ? state.localError : peer.error;
  const selected = isLocal ? state.localSelected : peer.selected;
  const perms = isLocal ? { browse: true, upload: true, delete: true } : peer.perms;

  const q = state.searchQuery.trim().toLowerCase();
  const entries = q ? rawEntries.filter((e) => e.name.toLowerCase().includes(q)) : rawEntries;

  // Breadcrumbs
  const crumbs = el('nav', { class: 'breadcrumbs' });
  const rootLabel = isLocal ? (state.shareDirName || 'Fero') : peer.name;
  const parts = curPath.split('/').filter(Boolean);
  crumbs.appendChild(el('button', {
    class: `crumb-btn${parts.length === 0 ? ' current' : ''}`,
    onClick: () => {
      if (isLocal) { state.localPath = '/'; state.localSelected.clear(); refreshLocalFiles(); }
      else { peer.path = '/'; peer.selected.clear(); refreshPeerFiles(peer); }
    },
  }, rootLabel));
  let acc = '';
  parts.forEach((seg, i) => {
    acc += '/' + seg;
    const target = acc;
    crumbs.appendChild(el('span', { class: 'hint' }, '/'));
    crumbs.appendChild(el('button', {
      class: `crumb-btn${i === parts.length - 1 ? ' current' : ''}`,
      onClick: () => {
        if (isLocal) { state.localPath = target; state.localSelected.clear(); refreshLocalFiles(); }
        else { peer.path = target; peer.selected.clear(); refreshPeerFiles(peer); }
      },
    }, seg));
  });

  // Toolbar actions
  const barActions = el('div', { class: 'row-inline', style: { gap: '6px' } },
    el('input', {
      type: 'search',
      class: 'input',
      style: { width: '140px', padding: '5px 8px', fontSize: 'var(--text-xs)' },
      placeholder: 'Filter…',
      value: state.searchQuery,
      onInput: (ev) => { state.searchQuery = ev.target.value; renderFiles(); },
    }),
    isLocal && isTauriDesktop() ? el('button', {
      class: 'btn btn-ghost btn-sm',
      title: 'Open folder on disk',
      onClick: () => invoke('open_share_folder').catch(() => {}),
    }, icon('folder', 13), 'Open') : null,
    perms.upload ? el('button', {
      class: 'btn btn-ghost btn-sm',
      title: 'New folder',
      onClick: async () => {
        const name = prompt('New folder name:');
        if (!name) return;
        try {
          if (isLocal) { await invoke('mkdir_local', { path: state.localPath, name }); await refreshLocalFiles(); }
          else { await invoke('mkdir_peer', { peerUrl: peer.url, path: peer.path || '/', name }); await refreshPeerFiles(peer); }
        } catch (err) { showToast(String(err), 'error'); }
      },
    }, icon('folderPlus', 14)) : null,
    isLocal && peers.length > 0 ? el('button', {
      class: 'btn btn-primary btn-sm',
      onClick: () => document.getElementById('picker-send-files').click(),
    }, icon('upload', 13), 'Send') : null,
    el('button', {
      class: 'btn-icon',
      title: 'Refresh',
      onClick: () => (isLocal ? refreshLocalFiles() : refreshPeerFiles(peer)),
    }, icon('refresh', 14))
  );

  // Selection action bar
  let selBar = null;
  if (selected.size > 0) {
    const chosen = rawEntries.filter((e) => selected.has(e.path));
    const chosenFiles = chosen.filter((e) => !e.isDir).map((e) => e.path);
    selBar = el('div', { class: 'selection-strip' },
      el('span', null, `${chosen.length} selected`),
      el('div', { class: 'row-inline', style: { gap: '4px' } },
        isLocal && peers.length > 0 && chosenFiles.length > 0 ? el('button', {
          class: 'btn btn-primary btn-sm',
          onClick: async () => {
            openTransfersDrawer();
            const target = peers[0];
            await invoke('send_local_files', {
              paths: chosenFiles,
              targets: [{ url: target.url, name: target.name }],
              targetDir: target.path || '/',
            });
            selected.clear();
            renderFiles();
          },
        }, icon('send', 12), `Send to ${peers[0].name.split(' ')[0]}`) : null,
        isLocal && peers.length >= 2 && chosenFiles.length > 0 ? el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: async () => {
            openTransfersDrawer();
            await invoke('send_local_files', {
              paths: chosenFiles,
              targets: peers.map((p) => ({ url: p.url, name: p.name })),
              targetDir: '/',
            });
            selected.clear();
            renderFiles();
          },
        }, icon('swap', 12), `Send to all (${peers.length})`) : null,
        !isLocal && chosenFiles.length > 0 ? el('button', {
          class: 'btn btn-primary btn-sm',
          onClick: async () => {
            openTransfersDrawer();
            await invoke('pull_peer_files', {
              peerUrl: peer.url,
              peerName: peer.name,
              paths: chosenFiles,
              localDir: state.localPath || '/',
            });
            selected.clear();
            renderFiles();
          },
        }, icon('download', 12), `Save to ${state.shareDirName}`) : null,
        perms.delete ? el('button', {
          class: 'btn btn-danger-soft btn-sm',
          onClick: async () => {
            if (!confirm(`Delete ${chosen.length} item(s)?`)) return;
            for (const c of chosen) {
              try {
                if (isLocal) await invoke('delete_local', { path: c.path });
                else await invoke('delete_peer', { peerUrl: peer.url, path: c.path });
              } catch (err) { showToast(String(err), 'error'); }
            }
            selected.clear();
            if (isLocal) await refreshLocalFiles();
            else await refreshPeerFiles(peer);
          },
        }, icon('trash', 12)) : null,
        el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: () => { selected.clear(); renderFiles(); },
        }, 'Clear')
      )
    );
  }

  // List body
  const listEl = el('div', { class: 'explorer-list' });
  if (loading) {
    listEl.appendChild(el('div', { class: 'radar-empty' }, 'Loading…'));
  } else if (error) {
    listEl.appendChild(el('div', { class: 'radar-empty' }, error));
  } else if (entries.length === 0) {
    listEl.appendChild(el('div', { class: 'radar-empty' },
      isLocal ? `No files yet in ${state.shareDirName}. Received files appear here.` : 'This folder is empty.'
    ));
  } else {
    for (const item of entries) {
      const kind = item.isDir ? 'dir' : fileKind(item.name, item.mime);
      listEl.appendChild(
        el('div', {
          class: `f-row${selected.has(item.path) ? ' selected' : ''}`,
          onClick: (ev) => {
            if (ev.target.closest('input, button')) return;
            if (item.isDir) {
              if (isLocal) { state.localPath = item.path; state.localSelected.clear(); refreshLocalFiles(); }
              else { peer.path = item.path; peer.selected.clear(); refreshPeerFiles(peer); }
            } else if (!isLocal) {
              openRemotePreview(peer.url, item);
            } else if (selected.has(item.path)) {
              selected.delete(item.path);
              renderFiles();
            } else {
              selected.add(item.path);
              renderFiles();
            }
          },
        },
          el('input', {
            type: 'checkbox',
            class: 'row-check',
            checked: selected.has(item.path),
            onChange: () => {
              if (selected.has(item.path)) selected.delete(item.path);
              else selected.add(item.path);
              renderFiles();
            },
          }),
          el('div', { class: `f-icon${item.isDir ? ' dir' : ''}` }, icon(iconForKind(kind), 16)),
          el('div', { class: 'f-info' },
            el('div', { class: 'f-name', title: item.name }, item.name),
            el('div', { class: 'f-meta' }, item.isDir ? 'Folder' : formatBytes(item.size))
          ),
          el('div', { class: 'f-acts' },
            !item.isDir && isLocal && peers.length > 0 ? el('button', {
              class: 'btn-icon',
              title: `Send to ${peers[0].name}`,
              onClick: async () => {
                openTransfersDrawer();
                await invoke('send_local_files', {
                  paths: [item.path],
                  targets: [{ url: peers[0].url, name: peers[0].name }],
                  targetDir: peers[0].path || '/',
                });
              },
            }, icon('send', 14)) : null,
            !item.isDir && !isLocal ? el('button', {
              class: 'btn-icon',
              title: `Save to ${state.shareDirName}`,
              onClick: async () => {
                openTransfersDrawer();
                await invoke('pull_peer_files', {
                  peerUrl: peer.url, peerName: peer.name,
                  paths: [item.path], localDir: state.localPath || '/',
                });
              },
            }, icon('download', 14)) : null,
            perms.delete ? el('button', {
              class: 'btn-icon',
              title: 'Rename',
              onClick: async () => {
                const next = prompt('Rename to:', item.name);
                if (!next || next === item.name) return;
                try {
                  if (isLocal) { await invoke('rename_local', { path: item.path, newName: next }); await refreshLocalFiles(); }
                  else { await invoke('rename_peer', { peerUrl: peer.url, path: item.path, newName: next }); await refreshPeerFiles(peer); }
                } catch (err) { showToast(String(err), 'error'); }
              },
            }, icon('edit', 13)) : null
          )
        )
      );
    }
  }

  stage.appendChild(
    el('div', { class: 'files-shell' },
      tabsBar,
      el('div', { class: 'explorer-card' },
        el('div', { class: 'explorer-bar' }, crumbs, barActions),
        selBar,
        listEl
      )
    )
  );
}

/* ===========================
   VIEW 3: ZERO-INSTALL WEB GUEST MODE
   (When a phone/PC without Fero opens http://<host-ip>:4183/)
   =========================== */
function detectOsDownload() {
  const ua = navigator.userAgent || '';
  const base = `https://github.com/ShyamRaval/Fero/releases/download/v${APP_VERSION}`;
  if (/android/i.test(ua)) return { os: 'Android', label: 'Get Android App', url: `${base}/Fero-v${APP_VERSION}-android-arm64.apk` };
  if (/windows|win32|win64/i.test(ua)) return { os: 'Windows', label: 'Get Windows App', url: `${base}/Fero_${APP_VERSION}_x64-setup.exe` };
  if (/macintosh|mac os x/i.test(ua)) return { os: 'macOS', label: 'Get macOS App', url: `${base}/Fero_${APP_VERSION}_aarch64.dmg` };
  if (/linux/i.test(ua)) return { os: 'Linux', label: 'Get Linux App', url: `${base}/Fero_${APP_VERSION}_amd64.AppImage` };
  return { os: 'All devices', label: 'Download Fero', url: RELEASE_LATEST_PAGE };
}

let guestEventSource = null;
async function initGuestMode() {
  document.getElementById('nav-home')?.classList.add('hidden');
  document.getElementById('nav-connections')?.classList.add('hidden');
  document.getElementById('nav-files')?.classList.add('hidden');
  document.getElementById('mobile-nav')?.classList.add('hidden');
  updateStatusPill();

  try {
    const info = await fetch('./api/info').then((r) => r.json());
    state.perms = info.perms || state.perms;
    state.shareDirName = info.shareDirName || 'Fero';
    state.lanInfo = { lanUrl: info.lanUrl, ip: '' };
  } catch { /* noop */ }

  await refreshGuestFiles();
  if (typeof EventSource !== 'undefined' && !guestEventSource) {
    guestEventSource = new EventSource('./api/events?name=Browser%20Guest');
    guestEventSource.addEventListener('files-changed', () => refreshGuestFiles());
  }
}

async function refreshGuestFiles() {
  state.localLoading = true;
  state.localError = null;
  renderGuestView();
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
    renderGuestView();
  }
}

function renderGuestView() {
  const stage = document.getElementById('main-stage');
  clearEl(stage);

  const listEl = el('div', { class: 'explorer-list' });
  if (state.localLoading) {
    listEl.appendChild(el('div', { class: 'radar-empty' }, 'Loading files…'));
  } else if (state.localError) {
    listEl.appendChild(el('div', { class: 'radar-empty' }, state.localError));
  } else if (state.localEntries.length === 0) {
    listEl.appendChild(el('div', { class: 'radar-empty' }, 'No shared files yet. Send a file above!'));
  } else {
    for (const item of state.localEntries) {
      const kind = item.isDir ? 'dir' : fileKind(item.name, item.mime);
      listEl.appendChild(
        el('div', {
          class: 'f-row',
          onClick: (ev) => {
            if (ev.target.closest('a, button')) return;
            if (item.isDir) {
              state.localPath = item.path;
              refreshGuestFiles();
            } else {
              openRemotePreview('', item);
            }
          },
        },
          el('div', { class: `f-icon${item.isDir ? ' dir' : ''}` }, icon(iconForKind(kind), 16)),
          el('div', { class: 'f-info' },
            el('div', { class: 'f-name' }, item.name),
            el('div', { class: 'f-meta' }, item.isDir ? 'Folder' : formatBytes(item.size))
          ),
          !item.isDir ? el('a', {
            href: `./api/download?path=${encodeURIComponent(item.path)}`,
            class: 'btn btn-secondary btn-sm',
            download: item.name,
          }, icon('download', 13), 'Save') : null
        )
      );
    }
  }

  const parts = state.localPath.split('/').filter(Boolean);
  const crumbs = el('nav', { class: 'breadcrumbs' },
    el('button', {
      class: `crumb-btn${parts.length === 0 ? ' current' : ''}`,
      onClick: () => { state.localPath = '/'; refreshGuestFiles(); },
    }, GUEST_HOST_NAME)
  );
  let acc = '';
  parts.forEach((seg) => {
    acc += '/' + seg;
    const t = acc;
    crumbs.appendChild(el('span', { class: 'hint' }, '/'));
    crumbs.appendChild(el('button', { class: 'crumb-btn', onClick: () => { state.localPath = t; refreshGuestFiles(); } }, seg));
  });

  const dl = detectOsDownload();
  stage.appendChild(
    el('div', { class: 'home-wrap', style: { maxWidth: '720px' } },
      el('div', { class: 'identity-hero' },
        el('div', { class: 'identity-hero-left' },
          el('div', { class: 'device-avatar', style: { background: deviceColor(GUEST_HOST_NAME) } }, deviceInitials(GUEST_HOST_NAME)),
          el('div', null,
            el('div', { class: 'identity-hero-name' }, GUEST_HOST_NAME),
            el('div', { class: 'identity-hero-sub' }, `Direct Wi-Fi · No install needed`)
          )
        ),
        el('div', { class: 'row-inline', style: { flexWrap: 'wrap', justifyContent: 'flex-end' } },
          el('a', {
            href: dl.url,
            target: '_blank',
            rel: 'noopener',
            class: 'btn btn-secondary btn-sm',
          }, icon('download', 13), dl.label),
          state.perms.upload ? el('button', {
            type: 'button',
            class: 'btn btn-primary btn-sm',
            onClick: () => document.getElementById('picker-guest-upload').click(),
          }, icon('upload', 14), 'Send files') : null
        )
      ),
      el('div', { class: 'explorer-card', style: { minHeight: '300px' } },
        el('div', { class: 'explorer-bar' },
          crumbs,
          el('button', { class: 'btn-icon', title: 'Refresh', onClick: refreshGuestFiles }, icon('refresh', 14))
        ),
        listEl
      )
    )
  );
}

/* Inline Preview Modal (Works in both Native remote browse and Guest browser!) */
function openRemotePreview(baseUrl, item) {
  const cleanBase = baseUrl ? baseUrl.replace(/\/$/, '') : '';
  const previewUrl = `${cleanBase}/api/preview?path=${encodeURIComponent(item.path)}`;
  const downloadUrl = `${cleanBase}/api/download?path=${encodeURIComponent(item.path)}`;
  const kind = fileKind(item.name, item.mime);

  const close = () => { bd.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);

  let mediaEl;
  if (kind === 'image') mediaEl = el('img', { src: previewUrl, alt: item.name });
  else if (kind === 'video') mediaEl = el('video', { src: previewUrl, controls: true, autoplay: false });
  else if (kind === 'audio') mediaEl = el('audio', { src: previewUrl, controls: true });
  else if ((item.mime || '').includes('pdf')) mediaEl = el('iframe', { src: previewUrl, title: item.name });
  else mediaEl = el('div', { class: 'radar-empty' }, `${item.name} · ${formatBytes(item.size)}`);

  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog wide', role: 'dialog', 'aria-modal': 'true', 'aria-label': item.name },
      el('div', { class: 'modal-header' },
        el('h2', { class: 'modal-title' }, item.name),
        el('button', { class: 'btn-icon', 'aria-label': 'Close preview', onClick: close }, icon('x', 18))
      ),
      el('div', { class: 'modal-body' },
        el('div', { class: 'preview-stage' }, mediaEl)
      ),
      el('div', { class: 'modal-footer' },
        el('a', { href: downloadUrl, download: item.name, class: 'btn btn-primary btn-sm' }, icon('download', 13), 'Download'),
        el('button', { class: 'btn btn-ghost btn-sm', onClick: close }, 'Close')
      )
    )
  );
  document.body.appendChild(bd);
}

/* ===========================
   VIEW 4: GITHUB PAGES DOWNLOAD LANDING
   =========================== */
function renderDownloadLanding() {
  document.getElementById('nav-home').classList.add('hidden');
  document.getElementById('nav-files').classList.add('hidden');
  document.getElementById('btn-transfers').classList.add('hidden');
  document.getElementById('btn-settings').classList.add('hidden');
  document.getElementById('mobile-nav').classList.add('hidden');
  updateStatusPill();

  const stage = document.getElementById('main-stage');
  clearEl(stage);
  stage.appendChild(
    el('div', { class: 'landing-wrap' },
      el('img', { src: './icons/icon.svg', alt: 'Fero', class: 'landing-logo' }),
      el('h2', { class: 'landing-title' }, 'Share files across Wi-Fi like magic.'),
      el('p', { class: 'landing-sub' },
        'Fero is now a full native app for Windows, macOS, Linux, and Android. Automatic nearby scanning, direct multi-device streaming, and zero-install QR browser sharing.'
      ),
      el('div', { class: 'dl-grid' },
        el('a', { href: RELEASE_LATEST_PAGE, class: 'btn btn-primary', style: { height: '42px' } }, icon('download', 15), 'Download Latest Release'),
        el('a', { href: 'https://github.com/ShyamRaval/Fero', class: 'btn btn-secondary', style: { height: '42px' } }, 'View Source on GitHub')
      ),
      el('p', { class: 'hint' }, 'Free & open-source · No cloud · No accounts · No fees.')
    )
  );
}

/* Settings Modal (Native) */
function openSettingsModal() {
  if (!IS_NATIVE) return;
  const close = () => { bd.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);

  const nameInput = el('input', { type: 'text', class: 'input', value: state.deviceName, maxlength: 48 });
  const themeSeg = el('div', { class: 'segmented' });
  ['dark', 'light', 'system'].forEach((t) => {
    themeSeg.appendChild(el('button', {
      class: state.theme === t ? 'active' : '',
      onClick: (ev) => {
        state.theme = t;
        applyTheme();
        invoke('set_prefs', { theme: t }).catch(() => {});
        Array.from(themeSeg.children).forEach((b) => b.classList.remove('active'));
        ev.currentTarget.classList.add('active');
      },
    }, t[0].toUpperCase() + t.slice(1)));
  });

  const makePermSwitch = (title, desc, key) => el('div', { class: 'switch-row' },
    el('div', { class: 'switch-info' },
      el('span', { class: 'switch-title' }, title),
      el('span', { class: 'switch-desc' }, desc)
    ),
    el('label', { class: 'switch' },
      el('input', {
        type: 'checkbox',
        checked: Boolean(state.perms[key]),
        onChange: async (ev) => {
          state.perms[key] = ev.target.checked;
          try { await invoke('set_perms', { perms: state.perms }); } catch (err) { showToast(String(err), 'error'); }
        },
      }),
      el('span', { class: 'switch-track' })
    )
  );

  const updateStatusEl = el('span', { class: 'hint' }, '');
  let devTaps = 0;
  let devTimer = null;
  const onVerTap = () => {
    if (state.devUnlocked) return;
    devTaps++;
    clearTimeout(devTimer);
    devTimer = setTimeout(() => { devTaps = 0; }, 2200);
    if (devTaps >= 5 && devTaps < 7) showToast(`${7 - devTaps} more taps for Developer Mode`, 'default', 1200);
    if (devTaps >= 7) {
      devTaps = 0;
      state.devUnlocked = true;
      toggleDevMode(true);
      close();
      showToast('Developer Mode unlocked', 'ok');
    }
  };

  const bd = el('div', { class: 'modal-backdrop', onClick: (ev) => { if (ev.target === bd) close(); } },
    el('div', { class: 'modal-dialog narrow', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Settings' },
      el('div', { class: 'modal-header' },
        el('h2', { class: 'modal-title' }, 'Settings'),
        el('button', { class: 'btn-icon', 'aria-label': 'Close settings', onClick: close }, icon('x', 18))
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
                try {
                  await invoke('set_device_name', { name: v });
                  state.deviceName = v;
                  renderCurrent();
                  showToast('Device name saved', 'ok');
                } catch (err) { showToast(String(err), 'error'); }
              },
            }, 'Save')
          )
        ),
        el('div', { class: 'field' }, el('label', null, 'Appearance'), themeSeg),
        el('div', { class: 'divider' }),
        el('div', { class: 'field' },
          el('label', null, 'Shared Folder'),
          el('div', { class: 'row-between', style: { gap: '8px' } },
            el('span', { class: 'hint mono', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, state.shareDir || state.shareDirName),
            isTauriDesktop() ? el('button', {
              class: 'btn btn-secondary btn-sm',
              onClick: () => invoke('open_share_folder').catch(() => {}),
            }, 'Open') : null
          )
        ),
        el('div', { class: 'divider' }),
        el('div', { class: 'field' },
          el('label', null, 'Permissions for Nearby Devices'),
          makePermSwitch('Allow browsing', 'Peers can list and download files from your folder.', 'browse'),
          makePermSwitch('Allow sending files', 'Peers can send files and create folders.', 'upload'),
          makePermSwitch('Allow renaming & deleting', 'Off by default for safety.', 'delete')
        ),
        el('div', { class: 'divider' }),
        el('div', { class: 'field' },
          el('label', null, 'Transfer Mode'),
          el('div', { class: 'switch-row' },
            el('div', { class: 'switch-info' },
              el('span', { class: 'switch-title' }, 'Internet transfer'),
              el('span', { class: 'switch-desc' }, 'Share across networks when away from local Wi-Fi. Local LAN always stays primary.')
            ),
            el('label', { class: 'switch' },
              el('input', {
                type: 'checkbox',
                checked: Boolean(state.internetTransfer),
                onChange: (ev) => {
                  state.internetTransfer = ev.target.checked;
                  if (IS_NATIVE) {
                    invoke('set_prefs', { internetTransfer: state.internetTransfer }).catch(() => {});
                  } else {
                    try { localStorage.setItem('fero.internetTransfer', state.internetTransfer ? '1' : '0'); } catch {}
                  }
                  showToast(state.internetTransfer ? 'Internet transfer enabled (LAN stays primary)' : 'LAN-only mode enabled', 'ok');
                  renderCurrent();
                },
              }),
              el('span', { class: 'switch-track' })
            )
          )
        ),
        el('div', { class: 'divider' }),
        el('div', { class: 'field' },
          el('label', null, 'Updates'),
          el('div', { class: 'switch-row' },
            el('div', { class: 'switch-info' },
              el('span', { class: 'switch-title' }, 'Auto-check for updates'),
              el('span', { class: 'switch-desc' }, 'Checks GitHub Releases when online.')
            ),
            el('label', { class: 'switch' },
              el('input', {
                type: 'checkbox',
                checked: Boolean(state.autoCheckUpdates),
                onChange: (ev) => {
                  state.autoCheckUpdates = ev.target.checked;
                  invoke('set_prefs', { autoCheckUpdates: state.autoCheckUpdates }).catch(() => {});
                },
              }),
              el('span', { class: 'switch-track' })
            )
          ),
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
        ),
        state.devUnlocked ? el('div', { class: 'divider' }) : null,
        state.devUnlocked ? el('div', { class: 'field' },
          el('label', null, 'Developer Options'),
          el('div', { class: 'switch-row' },
            el('div', { class: 'switch-info' },
              el('span', { class: 'switch-title' }, 'Developer mode'),
              el('span', { class: 'switch-desc' }, 'Show diagnostics console. Turn off to hide developer options again.')
            ),
            el('label', { class: 'switch' },
              el('input', {
                type: 'checkbox',
                checked: Boolean(state.devMode),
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
          el('button', {
            type: 'button',
            class: 'about-version-btn mono',
            onClick: onVerTap,
          }, `v${APP_VERSION} · Native LAN`)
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
  if (state.devMode) devtools?.open();
  else devtools?.close();
}

/* Wire Global Events */
function bindGlobalEvents() {
  document.getElementById('btn-status-pill')?.addEventListener('click', () => { if (IS_NATIVE) switchTab('connections'); });
  document.getElementById('nav-home')?.addEventListener('click', () => switchTab('home'));
  document.getElementById('nav-connections')?.addEventListener('click', () => switchTab('connections'));
  document.getElementById('nav-files')?.addEventListener('click', () => switchTab('files'));
  document.getElementById('btn-transfers')?.addEventListener('click', () => switchTab('transfers'));
  document.getElementById('btn-settings')?.addEventListener('click', openSettingsModal);

  document.getElementById('mnav-home')?.addEventListener('click', () => switchTab('home'));
  document.getElementById('mnav-connections')?.addEventListener('click', () => switchTab('connections'));
  document.getElementById('mnav-files')?.addEventListener('click', () => switchTab('files'));
  document.getElementById('mnav-transfers')?.addEventListener('click', () => switchTab('transfers'));

  document.getElementById('btn-update-action').addEventListener('click', async () => {
    const rel = state.availableRelease;
    if (!rel) return;
    if (rel.source === 'tauri' && isTauriDesktop()) {
      try { showToast('Installing update…', 'info'); await installTauriUpdate(); }
      catch (err) { showToast(String(err), 'warn'); window.open(rel.url || RELEASE_LATEST_PAGE, '_blank', 'noopener'); }
    } else {
      window.open(rel.url || RELEASE_LATEST_PAGE, '_blank', 'noopener');
    }
  });
  document.getElementById('btn-update-dismiss').addEventListener('click', () => {
    document.getElementById('update-banner').classList.add('hidden');
  });

  // Native "Send" picker: streams straight to connected peers OR holds ready for 1-tap send!
  document.getElementById('picker-send-files').addEventListener('change', async (ev) => {
    const files = Array.from(ev.target.files || []);
    ev.target.value = '';
    if (!files.length) return;
    const targets = Array.from(state.connectedPeers.values());
    if (targets.length > 0) {
      await sendPickedFilesToTargets(files, targets);
    } else {
      state.pendingSendFiles = files;
      switchTab('home');
      showToast('Now tap a nearby device to send!', 'info');
    }
  });

  // Web Guest upload picker
  document.getElementById('picker-guest-upload').addEventListener('change', async (ev) => {
    const files = Array.from(ev.target.files || []);
    ev.target.value = '';
    if (!files.length) return;
    openTransfersDrawer();
    for (const f of files) {
      try { await uploadBrowserFileToUrl('', GUEST_HOST_NAME, f, state.localPath || '/'); }
      catch (err) { showToast(`Upload failed: ${err.message}`, 'error'); }
    }
    await refreshGuestFiles();
  });

  window.addEventListener('keydown', (ev) => {
    if (state.devUnlocked && (ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === 'd') {
      ev.preventDefault();
      toggleDevMode();
    } else if (ev.key === 'Escape' && drawerBackdropEl) {
      closeTransfersDrawer();
    }
  });
}

/* Bootstrap */
async function start() {
  initIcons();
  applyTheme();
  bindGlobalEvents();

  if (IS_GUEST) {
    await initGuestMode();
    return;
  }

  if (!IS_NATIVE) {
    renderDownloadLanding();
    return;
  }

  document.getElementById('mobile-nav').classList.remove('hidden');

  devtools = new DevToolsPanel(document.getElementById('devtools-dock'), {
    appVersion: APP_VERSION,
    getSnapshot: () => ({
      deviceId: state.deviceId,
      deviceName: state.deviceName,
      lanInfo: state.lanInfo,
      shareDir: state.shareDir,
      mdnsCount: state.mdnsPeers.size,
      scanCount: state.scanPeers.size,
      connectedCount: state.connectedPeers.size,
      guestCount: state.guestPeers.length,
    }),
    onScanNow: () => runLanScan(false),
    onClose: () => toggleDevMode(false),
    onLock: () => { state.devUnlocked = false; toggleDevMode(false); showToast('Developer Mode hidden', 'info'); },
    onToast: showToast,
  });

  const boot = await invoke('get_app_state');
  state.deviceId = boot.deviceId;
  state.deviceName = boot.deviceName;
  state.os = boot.os;
  state.shareDir = boot.shareDir;
  state.shareDirName = boot.shareDirName;
  state.perms = boot.perms || state.perms;
  state.theme = boot.theme || 'dark';
  state.autoCheckUpdates = boot.autoCheckUpdates !== false;
  state.lanInfo = boot.lanInfo;
  applyTheme();
  updateStatusPill();
  renderHome();
  await refreshLocalFiles();

  // Live Rust events
  listen('fero://lan-ready', (ev) => {
    state.lanInfo = ev.payload;
    updateStatusPill();
    if (state.tab === 'home') renderHome();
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
      state.connectedPeers.set(p.id, {
        id: p.id, name: p.name, os: p.os || 'Device', url: p.url,
        perms: { browse: true, upload: true, delete: false },
        path: '/', entries: [], loading: false, error: null, selected: new Set(),
      });
      showToast(`${p.name} connected`, 'ok');
      updateStatusPill();
      renderCurrent();
    }
  });
  listen('fero://guest-peers', (ev) => {
    state.guestPeers = ev.payload?.peers || [];
    updateStatusPill();
  });
  listen('fero://transfer', (ev) => upsertTransfer(ev.payload));
  listen('fero://files-changed', () => { refreshLocalFiles(); });

  // Kick off fast LAN subnet scan (finds peers even if mDNS multicast is blocked!)
  runLanScan(true);
  scanTimer = setInterval(() => {
    if (state.tab === 'home') runLanScan(true);
  }, 18000);

  if (state.autoCheckUpdates) {
    setTimeout(async () => {
      const rel = await checkForAppUpdate(APP_VERSION);
      if (rel.available) showUpdateBanner(rel);
    }, 2500);
  }

  logger.info('app', 'Fero v2.0.0 native initialized', { deviceName: state.deviceName, os: state.os });
}

start().catch((err) => {
  console.error('Fero init error:', err);
  showToast('Failed to start Fero: ' + (err?.message || err), 'error', 6000);
});
