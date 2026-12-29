/* Fero Main Application Bootstrap & Multi-Peer Orchestration */
import {
  el, clearEl, uid, formatBytes, normalizePath, joinPath, parentPath,
  sanitizeName, downloadBlob, clamp,
} from './utils.js';
import { logger } from './logger.js';
import { VaultStorage, LocalFolderAdapter, drainShareTargetInbox } from './storage.js';
import { buildZipBlob } from './zip.js';
import { PeerManager } from './peers.js';
import { icon } from './ui/icons.js';
import { renderExplorerBody, renderBreadcrumbs } from './ui/explorer.js';
import { openPreviewModal } from './ui/preview.js';
import { openConnectModal } from './ui/connect.js';
import { renderTransfersList } from './ui/transfers.js';
import { DevToolsPanel } from './ui/devtools.js';
import { generateDeviceName } from './names.js';
import {
  isNativeRuntime, isTauriDesktop, checkForAppUpdate, installTauriUpdate, RELEASE_LATEST_PAGE,
} from './updater.js';

const SETTINGS_KEY = 'fero-settings-v1';
const APP_VERSION = '1.3.0';
const GENERIC_OLD_NAMES = new Set(['iPhone', 'iPad', 'Android Device', 'Mac', 'Windows PC', 'Linux PC', 'My Device']);

function loadSettings() {
  const newId = uid('dev');
  const defaults = {
    deviceId: newId,
    deviceName: generateDeviceName(newId),
    deviceNameCustomized: false,
    theme: 'dark', // dark (default obsidian monochrome) | light | system
    autoCheckUpdates: isNativeRuntime(), // native defaults ON; pure PWA uses Service Worker updates
    devUnlocked: false,
    devMode: false,
    usePublicStun: false,
    customStunUrls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'],
    compressSignal: true,
    perms: { browse: true, upload: true, delete: false },
    tuning: {
      chunkSize: 65536,
      highWaterMark: 1048576,
      verifyHash: true,
      faultDelayMs: 0,
      faultDropPct: 0,
    },
    splitPct: 50,
  };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    const merged = {
      ...defaults,
      ...parsed,
      perms: { ...defaults.perms, ...(parsed.perms || {}) },
      tuning: { ...defaults.tuning, ...(parsed.tuning || {}) },
    };
    if (!merged.deviceNameCustomized && (!merged.deviceName || GENERIC_OLD_NAMES.has(merged.deviceName))) {
      merged.deviceName = generateDeviceName(merged.deviceId);
    }
    if (!merged.devUnlocked) {
      merged.devMode = false;
      merged.usePublicStun = false;
    }
    return merged;
  } catch {
    return defaults;
  }
}

const settings = loadSettings();
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* noop */ }
}

function getEffectiveIceServers() {
  // Strictly offline/LAN only unless Developer Mode is unlocked AND STUN is explicitly enabled
  if (!settings.devUnlocked || !settings.usePublicStun) return [];
  const urls = (settings.customStunUrls || []).filter(Boolean);
  return urls.length ? [{ urls }] : [];
}

/* Theme Handling */
function applyTheme() {
  const pref = settings.theme;
  const resolved = pref === 'system'
    ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    : pref;
  document.documentElement.dataset.theme = resolved;
  const meta = document.getElementById('meta-theme-color');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0a0a0a' : '#fafafa');
  const btn = document.getElementById('btn-theme');
  if (btn) {
    clearEl(btn);
    btn.appendChild(icon(resolved === 'dark' ? 'sun' : 'moon', 17));
  }
}
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (settings.theme === 'system') applyTheme();
});

/* Toast Helper */
const toastContainer = document.getElementById('toast-container');
function showToast(message, kind = 'default', durationMs = 3200) {
  const node = el('div', { class: `toast ${kind}`, role: 'status' }, message);
  toastContainer.appendChild(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transition = 'opacity 180ms';
    setTimeout(() => node.remove(), 200);
  }, durationMs);
}

/* Core Instances */
const vault = new VaultStorage();
const localFolder = new LocalFolderAdapter();

const state = {
  localSource: 'vault', // 'vault' | 'folder'
  localPath: '/',
  localEntries: [],
  localLoading: false,
  localError: null,
  localSearch: '',
  localSort: 'name:asc',
  localView: 'list',
  localSelected: new Set(),

  mobilePane: 'local',
  transfersDrawerOpen: false,
  transfersBodyEl: null,
  deferredInstallPrompt: null,
  waitingSwWorker: null,
  availableRelease: null,
  updateBannerMode: null, // 'sw' | 'release'
  draggedLocalEntry: null,
};

function getActiveLocalSource() {
  if (state.localSource === 'folder' && localFolder.isOpen) {
    return { adapter: localFolder, label: localFolder.rootName || 'Local Folder', writable: localFolder.writable };
  }
  return { adapter: vault, label: 'Vault', writable: true };
}

const peerManager = new PeerManager({
  getConfig: () => ({
    deviceId: settings.deviceId,
    deviceName: settings.deviceName,
    iceServers: getEffectiveIceServers(),
    compressSignal: settings.compressSignal,
    highWaterMark: settings.tuning.highWaterMark,
  }),
  getLocalSource: getActiveLocalSource,
  vault,
  getSettings: () => settings,
  onEvent: (eventName, payload) => {
    if (eventName === 'peer-info') {
      updateConnectionUI();
      if (payload?.info && payload.session === peerManager.getActiveSession()) {
        payload.session.path = '/';
        payload.session.selected.clear();
        refreshRemote(payload.session);
      } else {
        renderRemotePane();
      }
    } else if (eventName === 'transfers') {
      updateTransferBadges(payload);
      if (state.transfersDrawerOpen && state.transfersBodyEl) {
        renderTransfersList(state.transfersBodyEl, payload, transferHandlers);
      }
    } else if (eventName === 'local-changed') {
      refreshLocal();
      peerManager.notifyLocalChanged(payload?.path || '/', payload?.session?.key || null);
    } else if (eventName === 'remote-changed') {
      if (payload?.session && payload.session === peerManager.getActiveSession()) {
        refreshRemote(payload.session);
      }
    } else if (eventName === 'download-ready') {
      downloadBlob(payload.blob, payload.name);
      showToast(`Downloaded "${payload.name}"`, 'ok');
    }
  },
});

const devtools = new DevToolsPanel(document.getElementById('devtools-dock'), {
  peerManager,
  vault,
  appVersion: APP_VERSION,
  getSettings: () => settings,
  updateTuning: (patch) => {
    if ('compressSignal' in patch) settings.compressSignal = patch.compressSignal;
    if ('customStunUrls' in patch) settings.customStunUrls = patch.customStunUrls;
    if ('usePublicStun' in patch) settings.usePublicStun = Boolean(patch.usePublicStun);
    const tKeys = ['chunkSize', 'highWaterMark', 'verifyHash', 'faultDelayMs', 'faultDropPct'];
    for (const k of tKeys) {
      if (k in patch) settings.tuning[k] = patch[k];
    }
    saveSettings();
    logger.info('app', 'Updated protocol tuning', patch);
  },
  onClose: () => toggleDevMode(false),
  onLock: () => lockDevMode(),
  onVaultChanged: () => refreshLocal(),
  onToast: showToast,
});

/* Transfer Handlers (routed by peerKey + transfer id) */
const transferHandlers = {
  onPause: (peerKey, id) => peerManager.pauseTransfer(peerKey, id),
  onResume: (peerKey, id) => peerManager.resumeTransfer(peerKey, id),
  onCancel: (peerKey, id) => peerManager.cancelTransfer(peerKey, id),
  onLocate: async (vaultPath) => {
    closeTransfersDrawer();
    state.localSource = 'vault';
    state.localPath = parentPath(vaultPath);
    state.mobilePane = 'local';
    syncMobilePaneSwitch();
    syncSourceTabs();
    await refreshLocal();
  },
};

function updateTransferBadges(list) {
  const active = list.filter((t) => t.status === 'active' || t.status === 'queued').length;
  for (const id of ['transfer-badge', 'mob-transfer-badge']) {
    const b = document.getElementById(id);
    if (!b) continue;
    b.textContent = String(active);
    b.classList.toggle('hidden', active === 0);
  }
}

/* Populate Static Header & Toolbar Icons */
function initIcons() {
  const put = (id, name, size = 16) => {
    const node = document.getElementById(id);
    if (node) { clearEl(node); node.appendChild(icon(name, size)); }
  };
  put('ico-install', 'downloadApp', 16);
  put('ico-connect', 'link', 16);
  put('ico-transfers', 'swap', 16);
  put('btn-settings', 'settings', 17);
  put('ico-local-search', 'search', 13);
  put('ico-remote-search', 'search', 13);
  put('local-view-list', 'list', 13);
  put('local-view-grid', 'grid', 13);
  put('remote-view-list', 'list', 13);
  put('remote-view-grid', 'grid', 13);
  put('mico-files', 'folder', 20);
  put('mico-connect', 'link', 20);
  put('mico-transfers', 'swap', 20);
  put('mico-settings', 'settings', 20);
}

/* Local & Remote Data Loading */
async function refreshLocal() {
  const src = getActiveLocalSource();
  if (state.localSource === 'folder' && !localFolder.isOpen) {
    state.localEntries = [];
    state.localError = null;
    renderLocalPane();
    return;
  }
  state.localLoading = true;
  state.localError = null;
  renderLocalPane();
  try {
    state.localEntries = await src.adapter.listDir(state.localPath);
  } catch (err) {
    state.localError = err?.message || String(err);
    state.localEntries = [];
  } finally {
    state.localLoading = false;
    renderLocalPane();
  }
}

async function refreshRemote(session = peerManager.getActiveSession()) {
  if (!session || !session.transport.isOpen) {
    renderRemotePane();
    return;
  }
  session.loading = true;
  session.error = null;
  if (session === peerManager.getActiveSession()) renderRemotePane();
  try {
    const res = await session.protocol.listRemote(session.path);
    session.entries = res.entries || [];
    session.sourceLabel = res.sourceLabel || 'Shelf';
  } catch (err) {
    session.error = err?.message || String(err);
    session.entries = [];
  } finally {
    session.loading = false;
    if (session === peerManager.getActiveSession()) renderRemotePane();
  }
}

/* Render Pane Headers, Peer Tabs, Selection Bars & Bodies */
function syncSourceTabs() {
  document.getElementById('src-tab-vault').classList.toggle('active', state.localSource === 'vault');
  document.getElementById('src-tab-folder').classList.toggle('active', state.localSource === 'folder');
  document.getElementById('src-tab-vault').setAttribute('aria-selected', String(state.localSource === 'vault'));
  document.getElementById('src-tab-folder').setAttribute('aria-selected', String(state.localSource === 'folder'));
}

function renderLocalPane() {
  const src = getActiveLocalSource();
  const connectedCount = peerManager.connectedCount;
  const anyConnected = connectedCount > 0;
  const actionsEl = document.getElementById('local-header-actions');
  clearEl(actionsEl);

  if (state.localSource === 'folder' && !localFolder.isOpen) {
    actionsEl.appendChild(
      el('button', {
        class: 'btn btn-primary btn-sm',
        onClick: openLocalFolderPicker,
      }, icon('hardDrive', 13), 'Open Folder')
    );
  } else {
    if (src.writable) {
      actionsEl.appendChild(
        el('button', {
          class: 'btn btn-ghost btn-sm',
          title: 'New folder',
          onClick: createNewLocalFolder,
        }, icon('folderPlus', 14))
      );
      actionsEl.appendChild(
        el('button', {
          class: 'btn btn-primary btn-sm',
          title: 'Add files to this folder',
          onClick: () => document.getElementById('hidden-file-input').click(),
        }, icon('upload', 13), 'Add')
      );
    } else {
      actionsEl.appendChild(
        el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: openLocalFolderPicker,
        }, 'Change')
      );
    }
    actionsEl.appendChild(
      el('button', {
        class: 'btn-icon',
        title: 'Refresh',
        'aria-label': 'Refresh local files',
        onClick: () => refreshLocal(),
      }, icon('refresh', 14))
    );
  }

  renderBreadcrumbs(
    document.getElementById('local-breadcrumbs'),
    state.localSource === 'folder' && localFolder.isOpen ? localFolder.rootName : 'Vault',
    state.localPath,
    (p) => { state.localPath = p; state.localSelected.clear(); refreshLocal(); }
  );

  // Selection bar (adds "Send to all" when >= 2 peers are connected simultaneously)
  const selBar = document.getElementById('local-sel-bar');
  if (state.localSelected.size > 0) {
    selBar.classList.remove('hidden');
    clearEl(selBar);
    const chosen = state.localEntries.filter((e) => state.localSelected.has(e.path));
    selBar.appendChild(el('span', null, `${chosen.length} selected`));
    selBar.appendChild(
      el('div', { class: 'selection-actions' },
        anyConnected ? el('button', {
          class: 'btn btn-primary btn-sm',
          onClick: () => sendLocalEntries(chosen, peerManager.getActiveSession()),
        }, icon('send', 12), 'Send') : null,
        connectedCount >= 2 ? el('button', {
          class: 'btn btn-secondary btn-sm',
          title: `Send simultaneously to all ${connectedCount} connected peers`,
          onClick: () => sendLocalEntriesToAll(chosen),
        }, icon('swap', 12), `Send to all (${connectedCount})`) : null,
        el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: () => downloadLocalEntries(chosen),
        }, icon('download', 12), chosen.length > 1 || chosen.some((c) => c.isDir) ? 'ZIP' : 'Download'),
        navigator.share ? el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: () => shareLocalEntries(chosen),
        }, icon('share', 12), 'Share') : null,
        src.writable ? el('button', {
          class: 'btn btn-danger-soft btn-sm',
          onClick: () => deleteLocalEntries(chosen),
        }, icon('trash', 12)) : null,
        el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: () => { state.localSelected.clear(); renderLocalPane(); },
        }, 'Clear')
      )
    );
  } else {
    selBar.classList.add('hidden');
  }

  const [sortBy, sortDir] = state.localSort.split(':');
  const folderEmpty = (state.localSource === 'folder' && !localFolder.isOpen)
    ? el('div', { class: 'empty-state' },
        el('div', { class: 'empty-icon-wrap' }, icon('hardDrive', 24)),
        el('h2', null, 'Browse a folder on this device'),
        el('p', null, localFolder.supportsNativePicker
          ? 'Open any local directory to browse, preview, and share its files directly with other devices — nothing is uploaded anywhere.'
          : 'Pick a folder from your device to browse and share its files directly. (Your browser uses read-only folder import.)'
        ),
        el('div', { class: 'empty-actions' },
          el('button', { class: 'btn btn-primary', onClick: openLocalFolderPicker }, icon('folder', 15), 'Choose Folder'),
          el('button', {
            class: 'btn btn-secondary',
            onClick: () => { state.localSource = 'vault'; state.localPath = '/'; syncSourceTabs(); refreshLocal(); },
          }, 'Back to Vault')
        )
      )
    : null;

  renderExplorerBody(document.getElementById('local-body'), {
    paneType: 'local',
    entries: state.localEntries,
    loading: state.localLoading,
    error: state.localError,
    search: state.localSearch,
    sortBy,
    sortDir,
    viewMode: state.localView,
    selected: state.localSelected,
    canSend: anyConnected,
    canModify: src.writable,
    isDisconnected: Boolean(folderEmpty),
    emptyState: folderEmpty,
    onOpen: (entry) => {
      if (entry.isDir) {
        state.localPath = entry.path;
        state.localSelected.clear();
        refreshLocal();
      } else {
        openPreviewModal({
          entry,
          origin: 'local',
          getBlob: () => src.adapter.getFileBlob(entry.path),
          canSend: anyConnected,
          devMode: settings.devUnlocked && settings.devMode,
          onSendOrPull: (e) => sendLocalEntries([e], peerManager.getActiveSession()),
          onToast: showToast,
        });
      }
    },
    onToggleSelect: (p) => {
      if (state.localSelected.has(p)) state.localSelected.delete(p);
      else state.localSelected.add(p);
      renderLocalPane();
    },
    onToggleSelectAll: (paths, sel) => {
      if (sel) paths.forEach((p) => state.localSelected.add(p));
      else paths.forEach((p) => state.localSelected.delete(p));
      renderLocalPane();
    },
    onPrimaryTransfer: (entry) => sendLocalEntries([entry], peerManager.getActiveSession()),
    onDownload: (entry) => downloadLocalEntries([entry]),
    onRename: (entry) => renameLocalEntry(entry),
    onDelete: (entry) => deleteLocalEntries([entry]),
    onDragStartEntry: (ev, entry) => {
      state.draggedLocalEntry = entry;
      try { ev.dataTransfer.setData('application/x-fero-local', entry.path); } catch { /* noop */ }
      ev.dataTransfer.effectAllowed = 'copy';
    },
  });

  const totalBytes = state.localEntries.reduce((acc, e) => acc + (e.isDir ? 0 : e.size || 0), 0);
  document.getElementById('local-footer-left').textContent =
    `${state.localEntries.length} ${state.localEntries.length === 1 ? 'item' : 'items'}${totalBytes ? ` · ${formatBytes(totalBytes)}` : ''}`;
  document.getElementById('local-footer-right').textContent =
    state.localSource === 'folder'
      ? (localFolder.isOpen ? `${localFolder.mode === 'fsa' ? 'Disk Folder' : 'Imported Folder'}${localFolder.writable ? '' : ' (RO)'}` : 'Folder not opened')
      : 'Offline Vault';
}

function renderPeerTabs() {
  const strip = document.getElementById('remote-peer-tabs');
  const connected = peerManager.getConnectedSessions();
  const active = peerManager.getActiveSession();

  if (connected.length === 0) {
    strip.classList.add('hidden');
    clearEl(strip);
    return;
  }

  strip.classList.remove('hidden');
  clearEl(strip);
  for (const s of connected) {
    const name = s.remoteInfo?.deviceName || s.peerName || 'Peer';
    const isAct = active?.key === s.key;
    strip.appendChild(
      el('div', {
        class: `peer-tab${isAct ? ' active' : ''}`,
        role: 'tab',
        tabindex: '0',
        'aria-selected': String(isAct),
        onClick: (ev) => {
          if (ev.target.closest('.peer-tab-close')) return;
          peerManager.setActivePeer(s.key);
          if (!s.entries.length && !s.loading) refreshRemote(s);
          renderRemotePane();
        },
        onKeydown: (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            peerManager.setActivePeer(s.key);
            renderRemotePane();
          }
        },
      },
        el('span', { class: 'peer-tab-dot' }),
        el('span', { class: 'peer-tab-name', title: name }, name),
        el('button', {
          type: 'button',
          class: 'peer-tab-close',
          title: `Disconnect ${name}`,
          'aria-label': `Disconnect ${name}`,
          onClick: (ev) => {
            ev.stopPropagation();
            peerManager.disconnectPeer(s.key);
          },
        }, icon('x', 11))
      )
    );
  }
  strip.appendChild(
    el('button', {
      type: 'button',
      class: 'peer-tab-add',
      title: 'Connect another device',
      onClick: () => openConnect(),
    }, icon('plus', 12), 'Add')
  );
}

function syncRemoteToolbarControls(session) {
  const sEl = document.getElementById('remote-search');
  const sortEl = document.getElementById('remote-sort');
  const lv = document.getElementById('remote-view-list');
  const gv = document.getElementById('remote-view-grid');
  if (!session) return;
  if (document.activeElement !== sEl) sEl.value = session.search || '';
  sortEl.value = session.sort || 'name:asc';
  lv.classList.toggle('active', session.view !== 'grid');
  gv.classList.toggle('active', session.view === 'grid');
}

function renderRemotePane() {
  renderPeerTabs();
  const session = peerManager.getActiveSession();
  const connected = Boolean(session && session.transport.isOpen);
  const info = session?.remoteInfo;
  const perms = info?.perms || { browse: true, upload: true, delete: false };

  document.getElementById('remote-pane-title').textContent =
    connected ? (info?.deviceName || session.peerName || 'Remote Peer') : 'Remote Peers';

  const permTag = document.getElementById('remote-perm-tag');
  if (connected) {
    permTag.classList.remove('hidden');
    permTag.textContent = perms.delete ? 'Read / Write / Delete' : perms.upload ? 'Read / Upload' : 'Read-Only';
  } else {
    permTag.classList.add('hidden');
  }

  document.getElementById('remote-toolbar').classList.toggle('hidden', !connected);
  if (connected) syncRemoteToolbarControls(session);

  const actionsEl = document.getElementById('remote-header-actions');
  clearEl(actionsEl);
  if (connected) {
    if (perms.upload) {
      actionsEl.appendChild(
        el('button', {
          class: 'btn btn-ghost btn-sm',
          title: 'Create folder on peer',
          onClick: () => createNewRemoteFolder(session),
        }, icon('folderPlus', 14))
      );
    }
    actionsEl.appendChild(
      el('button', {
        class: 'btn-icon',
        title: 'Refresh remote shelf',
        'aria-label': 'Refresh remote files',
        onClick: () => refreshRemote(session),
      }, icon('refresh', 14))
    );
    actionsEl.appendChild(
      el('button', {
        class: 'btn btn-ghost btn-sm',
        title: 'Disconnect this peer',
        onClick: () => peerManager.disconnectPeer(session.key),
      }, icon('unlink', 13))
    );
  }

  if (connected) {
    renderBreadcrumbs(
      document.getElementById('remote-breadcrumbs'),
      session.sourceLabel || 'Peer',
      session.path,
      (p) => { session.path = p; session.selected.clear(); refreshRemote(session); }
    );
  }

  const selBar = document.getElementById('remote-sel-bar');
  if (connected && session.selected.size > 0) {
    selBar.classList.remove('hidden');
    clearEl(selBar);
    const chosen = session.entries.filter((e) => session.selected.has(e.path));
    selBar.appendChild(el('span', null, `${chosen.length} selected`));
    selBar.appendChild(
      el('div', { class: 'selection-actions' },
        el('button', {
          class: 'btn btn-primary btn-sm',
          onClick: () => pullRemoteEntries(session, chosen, false),
        }, icon('pull', 12), 'Pull to Vault'),
        el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: () => pullRemoteEntries(session, chosen, true),
        }, icon('download', 12), 'Save'),
        perms.delete ? el('button', {
          class: 'btn btn-danger-soft btn-sm',
          onClick: () => deleteRemoteEntries(session, chosen),
        }, icon('trash', 12)) : null,
        el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: () => { session.selected.clear(); renderRemotePane(); },
        }, 'Clear')
      )
    );
  } else {
    selBar.classList.add('hidden');
  }

  const disconnectedState = !connected
    ? el('div', { class: 'empty-state' },
        el('div', { class: 'empty-icon-wrap' }, icon('swap', 24)),
        el('h2', null, 'Connect devices'),
        el('p', null, 'Pair one or multiple devices simultaneously over local Wi-Fi or across tabs — no backend, account, or fees.'),
        el('div', { class: 'empty-actions' },
          el('button', {
            class: 'btn btn-primary',
            onClick: () => openConnect(),
          }, icon('link', 15), 'Connect')
        )
      )
    : null;

  const [sortBy, sortDir] = (session?.sort || 'name:asc').split(':');
  renderExplorerBody(document.getElementById('remote-body'), {
    paneType: 'remote',
    entries: session?.entries || [],
    loading: Boolean(session?.loading),
    error: session?.error || null,
    search: session?.search || '',
    sortBy,
    sortDir,
    viewMode: session?.view || 'list',
    selected: session?.selected || new Set(),
    canSend: connected,
    canModify: connected && perms.delete,
    isDisconnected: !connected,
    emptyState: disconnectedState,
    onOpen: (entry) => {
      if (entry.isDir) {
        session.path = entry.path;
        session.selected.clear();
        refreshRemote(session);
      } else {
        openPreviewModal({
          entry,
          origin: 'remote',
          getRemoteSlice: (maxBytes) => session.protocol.fetchRemotePreview(entry.path, maxBytes),
          canSend: true,
          devMode: settings.devUnlocked && settings.devMode,
          onSendOrPull: (e) => pullRemoteEntries(session, [e], false),
          onToast: showToast,
        });
      }
    },
    onToggleSelect: (p) => {
      if (session.selected.has(p)) session.selected.delete(p);
      else session.selected.add(p);
      renderRemotePane();
    },
    onToggleSelectAll: (paths, sel) => {
      if (sel) paths.forEach((p) => session.selected.add(p));
      else paths.forEach((p) => session.selected.delete(p));
      renderRemotePane();
    },
    onPrimaryTransfer: (entry) => pullRemoteEntries(session, [entry], false),
    onDownload: (entry) => pullRemoteEntries(session, [entry], true),
    onRename: (entry) => renameRemoteEntry(session, entry),
    onDelete: (entry) => deleteRemoteEntries(session, [entry]),
  });

  document.getElementById('remote-footer-left').textContent = connected
    ? `${session.entries.length} ${session.entries.length === 1 ? 'item' : 'items'}`
    : 'Not connected';
  document.getElementById('remote-footer-right').textContent = connected
    ? (session.transport.mode === 'broadcast' ? 'Same-device link' : (settings.devUnlocked && settings.usePublicStun ? 'Direct P2P (STUN)' : 'Direct LAN'))
    : 'Offline / LAN';
}

function updateConnectionUI() {
  const pill = document.getElementById('btn-status-pill');
  const txt = document.getElementById('status-text');
  pill.classList.remove('connected', 'connecting');

  const connected = peerManager.getConnectedSessions();
  const agg = peerManager.getAggregateState();

  if (connected.length > 1) {
    pill.classList.add('connected');
    txt.textContent = `${connected.length} peers connected`;
  } else if (connected.length === 1) {
    pill.classList.add('connected');
    const s = connected[0];
    const name = s.remoteInfo?.deviceName || s.peerName || 'Peer';
    const modeLabel = s.transport.mode === 'broadcast' ? 'Tab' : 'LAN';
    txt.textContent = `${modeLabel} · ${name}`;
  } else if (agg === 'connecting' || agg === 'gathering' || agg === 'waiting') {
    pill.classList.add('connecting');
    txt.textContent =
      agg === 'gathering' ? 'Preparing invite…' :
      agg === 'waiting' ? 'Waiting for reply' :
      'Connecting…';
  } else {
    txt.textContent = settings.deviceName;
  }

  renderLocalPane();
  renderRemotePane();
}

/* File Actions */
async function openLocalFolderPicker() {
  if (localFolder.supportsNativePicker) {
    try {
      await localFolder.openNative();
      state.localSource = 'folder';
      state.localPath = '/';
      state.localSelected.clear();
      syncSourceTabs();
      await refreshLocal();
      showToast(`Opened "${localFolder.rootName}"`, 'ok');
    } catch (err) {
      if (err?.name !== 'AbortError') {
        showToast(err.message || 'Could not open folder', 'warn');
      }
    }
  } else {
    document.getElementById('hidden-dir-input').click();
  }
}

async function createNewLocalFolder() {
  const name = prompt('New folder name:');
  if (!name) return;
  const src = getActiveLocalSource();
  try {
    const target = joinPath(state.localPath, sanitizeName(name));
    await src.adapter.mkdir(target);
    await refreshLocal();
    peerManager.notifyLocalChanged(target);
  } catch (err) {
    showToast(err.message || 'Could not create folder', 'error');
  }
}

async function createNewRemoteFolder(session) {
  if (!session) return;
  const name = prompt('New folder name on peer:');
  if (!name) return;
  try {
    await session.protocol.mkdirRemote(session.path, sanitizeName(name));
    await refreshRemote(session);
    showToast('Folder created on peer', 'ok');
  } catch (err) {
    showToast(err.message || 'Failed to create folder', 'error');
  }
}

async function renameLocalEntry(entry) {
  if (state.localSource === 'folder') {
    showToast('Rename is supported in Vault.', 'warn');
    return;
  }
  const next = prompt('Rename to:', entry.name);
  if (!next || next === entry.name) return;
  try {
    await vault.rename(entry.path, next);
    state.localSelected.clear();
    await refreshLocal();
    peerManager.notifyLocalChanged(entry.path);
  } catch (err) {
    showToast(err.message || 'Rename failed', 'error');
  }
}

async function renameRemoteEntry(session, entry) {
  if (!session) return;
  const next = prompt('Rename on peer to:', entry.name);
  if (!next || next === entry.name) return;
  try {
    await session.protocol.renameRemote(entry.path, next);
    session.selected.clear();
    await refreshRemote(session);
  } catch (err) {
    showToast(err.message || 'Rename failed', 'error');
  }
}

async function deleteLocalEntries(entries) {
  if (entries.length === 0) return;
  const label = entries.length === 1 ? `"${entries[0].name}"` : `${entries.length} items`;
  if (!confirm(`Delete ${label} from this device?`)) return;
  const src = getActiveLocalSource();
  for (const e of entries) {
    try {
      await src.adapter.delete(e.path);
    } catch (err) {
      showToast(err.message || `Failed to delete ${e.name}`, 'error');
    }
  }
  state.localSelected.clear();
  await refreshLocal();
  peerManager.notifyLocalChanged(state.localPath);
  showToast(`Deleted ${label}`, 'ok');
}

async function deleteRemoteEntries(session, entries) {
  if (!session || entries.length === 0) return;
  const label = entries.length === 1 ? `"${entries[0].name}"` : `${entries.length} items`;
  if (!confirm(`Delete ${label} from peer?`)) return;
  for (const e of entries) {
    try { await session.protocol.deleteRemote(e.path); } catch (err) { showToast(err.message, 'error'); }
  }
  session.selected.clear();
  await refreshRemote(session);
}

async function addFilesToLocal(fileItems) {
  const src = getActiveLocalSource();
  if (!src.writable) {
    state.localSource = 'vault';
    state.localPath = '/';
    syncSourceTabs();
  }
  const destAdapter = getActiveLocalSource().adapter;
  let added = 0;
  for (const { file, relPath } of fileItems) {
    try {
      let target;
      if (relPath) {
        const cleanSegs = relPath.split('/').filter((s) => s && s !== '.' && s !== '..').map(sanitizeName);
        target = normalizePath(state.localPath + '/' + cleanSegs.join('/'));
      } else {
        target = joinPath(state.localPath, sanitizeName(file.name));
      }
      if (destAdapter === vault) target = await vault.uniquePath(target);
      await destAdapter.putFile(target, file, { mime: file.type, lastModified: file.lastModified });
      added++;
    } catch (err) {
      showToast(`Failed to add ${file.name}: ${err.message}`, 'error');
    }
  }
  if (added > 0) {
    await refreshLocal();
    peerManager.notifyLocalChanged(state.localPath);
    showToast(`Added ${added} ${added === 1 ? 'file' : 'files'}`, 'ok');
  }
}

async function sendLocalEntries(entries, targetSession = peerManager.getActiveSession()) {
  if (!targetSession || !targetSession.transport.isOpen) {
    openConnect();
    return;
  }
  const src = getActiveLocalSource();
  let queued = 0;
  for (const entry of entries) {
    try {
      const tree = await src.adapter.walkRecursive(entry.path);
      for (const item of tree) {
        if (item.isDir) continue;
        const blob = await src.adapter.getFileBlob(item.path);
        if (!blob) continue;
        let relPath = null;
        if (entry.isDir) {
          const baseParent = parentPath(entry.path);
          relPath = baseParent === '/' ? item.path.slice(1) : item.path.slice(baseParent.length + 1);
        }
        targetSession.protocol.sendBlobToPeer(blob, {
          name: item.name,
          mime: item.mime,
          lastModified: item.lastModified,
          targetDir: targetSession.path || '/Inbox',
          relativePath: relPath,
        }).catch(() => {});
        queued++;
      }
    } catch (err) {
      showToast(`Failed sending ${entry.name}: ${err.message}`, 'error');
    }
  }
  state.localSelected.clear();
  renderLocalPane();
  if (queued > 0) {
    const pName = targetSession.remoteInfo?.deviceName || targetSession.peerName || 'peer';
    showToast(`Sending ${queued} ${queued === 1 ? 'file' : 'files'} to ${pName}…`, 'info');
    if (queued > 1) openTransfersDrawer();
  }
}

async function sendLocalEntriesToAll(entries) {
  const targets = peerManager.getConnectedSessions();
  if (targets.length === 0) {
    openConnect();
    return;
  }
  const src = getActiveLocalSource();
  // Read blobs once and fan out across all connected peer channels efficiently
  const payloads = [];
  for (const entry of entries) {
    try {
      const tree = await src.adapter.walkRecursive(entry.path);
      for (const item of tree) {
        if (item.isDir) continue;
        const blob = await src.adapter.getFileBlob(item.path);
        if (!blob) continue;
        let relPath = null;
        if (entry.isDir) {
          const baseParent = parentPath(entry.path);
          relPath = baseParent === '/' ? item.path.slice(1) : item.path.slice(baseParent.length + 1);
        }
        payloads.push({ blob, item, relPath });
      }
    } catch (err) {
      showToast(`Failed reading ${entry.name}: ${err.message}`, 'error');
    }
  }
  for (const s of targets) {
    for (const { blob, item, relPath } of payloads) {
      s.protocol.sendBlobToPeer(blob, {
        name: item.name,
        mime: item.mime,
        lastModified: item.lastModified,
        targetDir: s.path || '/Inbox',
        relativePath: relPath,
      }).catch(() => {});
    }
  }
  state.localSelected.clear();
  renderLocalPane();
  if (payloads.length > 0) {
    showToast(`Sending ${payloads.length} ${payloads.length === 1 ? 'file' : 'files'} to ${targets.length} peers…`, 'info');
    openTransfersDrawer();
  }
}

async function sendRawFilesToPeer(fileItems, targetSession = peerManager.getActiveSession()) {
  if (!targetSession || !targetSession.transport.isOpen) {
    showToast('Connect a device first to send files directly.', 'warn');
    return;
  }
  for (const { file, relPath } of fileItems) {
    targetSession.protocol.sendBlobToPeer(file, {
      name: file.name,
      mime: file.type,
      lastModified: file.lastModified,
      targetDir: targetSession.path || '/Inbox',
      relativePath: relPath || null,
    }).catch(() => {});
  }
  showToast(`Sending ${fileItems.length} ${fileItems.length === 1 ? 'file' : 'files'}…`, 'info');
}

async function pullRemoteEntries(session, entries, saveAsDownload = false) {
  if (!session || !session.transport.isOpen) return;
  let count = 0;
  for (const entry of entries) {
    try {
      if (entry.isDir) {
        const res = await session.protocol.walkRemote(entry.path);
        const baseParent = parentPath(entry.path);
        for (const item of res.entries || []) {
          if (item.isDir) continue;
          const relPath = baseParent === '/' ? item.path.slice(1) : item.path.slice(baseParent.length + 1);
          await session.protocol.requestPullFile(item.path, {
            targetDir: state.localSource === 'vault' ? state.localPath : '/Inbox',
            relativePath: relPath,
            saveAsDownload,
          });
          count++;
        }
      } else {
        await session.protocol.requestPullFile(entry.path, {
          targetDir: state.localSource === 'vault' ? state.localPath : '/Inbox',
          saveAsDownload,
        });
        count++;
      }
    } catch (err) {
      showToast(`Failed to pull ${entry.name}: ${err.message}`, 'error');
    }
  }
  session.selected.clear();
  renderRemotePane();
  if (count > 0) showToast(`Pulling ${count} ${count === 1 ? 'file' : 'files'}…`, 'info');
}

async function downloadLocalEntries(entries) {
  const src = getActiveLocalSource();
  if (entries.length === 1 && !entries[0].isDir) {
    const blob = await src.adapter.getFileBlob(entries[0].path);
    if (blob) downloadBlob(blob, entries[0].name);
    return;
  }
  try {
    showToast('Building ZIP archive…', 'info');
    const zipEntries = [];
    for (const entry of entries) {
      const tree = await src.adapter.walkRecursive(entry.path);
      const baseParent = parentPath(entry.path);
      for (const item of tree) {
        const rel = baseParent === '/' ? item.path.slice(1) : item.path.slice(baseParent.length + 1);
        if (item.isDir) zipEntries.push({ path: rel, isDir: true, lastModified: item.lastModified });
        else {
          const blob = await src.adapter.getFileBlob(item.path);
          if (blob) zipEntries.push({ path: rel, blob, isDir: false, lastModified: item.lastModified });
        }
      }
    }
    const zipBlob = await buildZipBlob(zipEntries);
    const outName = entries.length === 1 ? `${entries[0].name}.zip` : `fero-bundle-${Date.now()}.zip`;
    downloadBlob(zipBlob, outName);
    showToast(`Exported ${outName}`, 'ok');
  } catch (err) {
    showToast(err.message || 'ZIP export failed', 'error');
  }
}

async function exportEntireVaultZip() {
  const all = await vault.walkRecursive('/');
  const zipEntries = [];
  let bytes = 0;
  for (const item of all) {
    if (item.path === '/') continue;
    const rel = item.path.slice(1);
    if (item.isDir) zipEntries.push({ path: rel, isDir: true, lastModified: item.lastModified });
    else {
      const blob = await vault.getFileBlob(item.path);
      if (blob) {
        bytes += blob.size;
        zipEntries.push({ path: rel, blob, isDir: false, lastModified: item.lastModified });
      }
    }
  }
  if (zipEntries.length === 0) throw new Error('Vault is empty.');
  const zipBlob = await buildZipBlob(zipEntries);
  downloadBlob(zipBlob, `fero-vault-${new Date().toISOString().slice(0, 10)}.zip`);
  return { count: zipEntries.filter((e) => !e.isDir).length, bytes };
}

async function shareLocalEntries(entries) {
  if (!navigator.share) return;
  const src = getActiveLocalSource();
  const files = [];
  for (const e of entries) {
    if (e.isDir) continue;
    const blob = await src.adapter.getFileBlob(e.path);
    if (blob) files.push(new File([blob], e.name, { type: e.mime || blob.type }));
  }
  if (files.length === 0) {
    showToast('Select individual files to use OS Share.', 'warn');
    return;
  }
  if (navigator.canShare && !navigator.canShare({ files })) {
    showToast('Your browser cannot share these file types via Share Sheet.', 'warn');
    return;
  }
  navigator.share({ files, title: 'Fero Files' }).catch(() => {});
}

/* Modals & Drawers */
function openConnect(prefillOffer = '') {
  openConnectModal({
    peerManager,
    prefillOffer,
    getSettings: () => settings,
    onExportVaultZip: exportEntireVaultZip,
    onToast: showToast,
  });
}

let drawerBackdropEl = null;
function openTransfersDrawer() {
  if (drawerBackdropEl) return;
  const body = el('div', { class: 'modal-body' });
  state.transfersBodyEl = body;
  state.transfersDrawerOpen = true;
  renderTransfersList(body, peerManager.getAllTransfers(), transferHandlers);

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
            onClick: () => peerManager.clearCompletedTransfers(),
          }, 'Clear finished'),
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
  state.transfersBodyEl = null;
  state.transfersDrawerOpen = false;
}

function openSettingsModal() {
  const close = () => { backdrop.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);

  const nameInput = el('input', { type: 'text', class: 'input', value: settings.deviceName, maxlength: 48 });
  const themeSeg = el('div', { class: 'segmented' });
  ['dark', 'light', 'system'].forEach((t) => {
    themeSeg.appendChild(el('button', {
      class: settings.theme === t ? 'active' : '',
      onClick: (ev) => {
        settings.theme = t;
        saveSettings();
        applyTheme();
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
        checked: Boolean(settings.perms[key]),
        onChange: (ev) => {
          settings.perms[key] = ev.target.checked;
          saveSettings();
          peerManager.broadcastPermsUpdate();
        },
      }),
      el('span', { class: 'switch-track' })
    )
  );

  const updateStatusEl = el('span', { class: 'hint' }, '');
  const runManualUpdateCheck = async () => {
    updateStatusEl.textContent = 'Checking GitHub Releases…';
    const res = await checkForAppUpdate(APP_VERSION);
    if (res.available) {
      updateStatusEl.textContent = `Fero v${res.version} is available!`;
      showReleaseUpdateBanner(res);
    } else if (res.offline) {
      updateStatusEl.textContent = 'Offline — could not check right now.';
    } else {
      updateStatusEl.textContent = `You're up to date (v${APP_VERSION}).`;
    }
  };

  // Subtle 7-tap unlock on version label inside About (keeps Developer Mode out of sight)
  let devTapCount = 0;
  let devTapReset = null;
  const onVersionTap = () => {
    if (settings.devUnlocked) return;
    devTapCount++;
    clearTimeout(devTapReset);
    devTapReset = setTimeout(() => { devTapCount = 0; }, 2200);
    if (devTapCount >= 5 && devTapCount < 7) {
      const left = 7 - devTapCount;
      showToast(`${left} more ${left === 1 ? 'tap' : 'taps'} to unlock developer options`, 'default', 1600);
    } else if (devTapCount >= 7) {
      devTapCount = 0;
      settings.devUnlocked = true;
      saveSettings();
      toggleDevMode(true);
      close();
      showToast('Developer Mode unlocked', 'ok');
    }
  };

  const modalBody = el('div', { class: 'modal-body' },
    el('div', { class: 'field' },
      el('label', null, 'Device Display Name'),
      el('div', { class: 'row-inline', style: { flexWrap: 'nowrap' } },
        nameInput,
        el('button', {
          class: 'btn btn-ghost btn-sm',
          title: 'Generate a new friendly name',
          onClick: () => {
            const next = generateDeviceName();
            nameInput.value = next;
            settings.deviceName = next;
            settings.deviceNameCustomized = false;
            saveSettings();
            peerManager.notifyNameChanged(next);
            updateConnectionUI();
            showToast(`Renamed to ${next}`, 'ok');
          },
        }, icon('refresh', 13)),
        el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: () => {
            const v = nameInput.value.trim();
            if (!v) return;
            settings.deviceName = v;
            settings.deviceNameCustomized = true;
            saveSettings();
            peerManager.notifyNameChanged(v);
            updateConnectionUI();
            showToast('Device name updated', 'ok');
          },
        }, 'Save')
      )
    ),
    el('div', { class: 'field' }, el('label', null, 'Appearance'), themeSeg),
    el('div', { class: 'divider' }),
    el('div', { class: 'field' },
      el('label', null, 'Peer Permissions (What connected devices can do on your shelf)'),
      makePermSwitch('Allow browsing my shelf', 'Peers can list folders and preview files.', 'browse'),
      makePermSwitch('Allow uploading files', 'Peers can send files and create folders.', 'upload'),
      makePermSwitch('Allow deleting & renaming', 'Off by default for safety.', 'delete')
    ),
    el('div', { class: 'divider' }),
    el('div', { class: 'field' },
      el('label', null, 'App Updates'),
      el('div', { class: 'switch-row' },
        el('div', { class: 'switch-info' },
          el('span', { class: 'switch-title' }, 'Auto-check for updates'),
          el('span', { class: 'switch-desc' }, 'Read-only version check on GitHub Releases when online.')
        ),
        el('label', { class: 'switch' },
          el('input', {
            type: 'checkbox',
            checked: Boolean(settings.autoCheckUpdates),
            onChange: (ev) => {
              settings.autoCheckUpdates = ev.target.checked;
              saveSettings();
            },
          }),
          el('span', { class: 'switch-track' })
        )
      ),
      el('div', { class: 'row-between', style: { paddingTop: '4px' } },
        updateStatusEl,
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onClick: runManualUpdateCheck,
        }, icon('refresh', 12), 'Check now')
      )
    ),
    settings.devUnlocked ? el('div', { class: 'divider' }) : null,
    settings.devUnlocked ? el('div', { class: 'switch-row' },
      el('div', { class: 'switch-info' },
        el('span', { class: 'switch-title' }, 'Developer Mode'),
        el('span', { class: 'switch-desc' }, 'Show diagnostics console, SDP inspector & internet STUN option.')
      ),
      el('label', { class: 'switch' },
        el('input', {
          type: 'checkbox',
          checked: Boolean(settings.devMode),
          onChange: (ev) => toggleDevMode(ev.target.checked),
        }),
        el('span', { class: 'switch-track' })
      )
    ) : null,
    el('div', { class: 'divider' }),
    el('div', { class: 'about-row' },
      el('span', null, 'About Fero'),
      el('button', {
        type: 'button',
        class: 'about-version-btn mono',
        onClick: onVersionTap,
      }, `v${APP_VERSION} · Offline-first`)
    )
  );

  const backdrop = el('div', {
    class: 'modal-backdrop',
    onClick: (ev) => { if (ev.target === backdrop) close(); },
  },
    el('div', { class: 'modal-dialog narrow', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Settings' },
      el('div', { class: 'modal-header' },
        el('h2', { class: 'modal-title' }, 'Settings'),
        el('button', { class: 'btn-icon', 'aria-label': 'Close settings', onClick: close }, icon('x', 18))
      ),
      modalBody,
      el('div', { class: 'modal-footer' },
        el('button', { class: 'btn btn-primary btn-sm', onClick: close }, 'Done')
      )
    )
  );
  document.body.appendChild(backdrop);
}

function toggleDevMode(forceVal) {
  if (!settings.devUnlocked) {
    settings.devMode = false;
    devtools.close();
    return;
  }
  settings.devMode = typeof forceVal === 'boolean' ? forceVal : !settings.devMode;
  saveSettings();
  if (settings.devMode) {
    devtools.open();
  } else {
    devtools.close();
  }
}

function lockDevMode() {
  settings.devUnlocked = false;
  settings.devMode = false;
  settings.usePublicStun = false;
  saveSettings();
  devtools.close();
  renderRemotePane();
  showToast('Developer Mode hidden (Offline / LAN only restored)', 'info');
}

/* Drag & Drop Recursive Entry Extraction */
async function collectDroppedFiles(dataTransfer) {
  const results = [];
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const hasEntries = items.some((it) => typeof it.webkitGetAsEntry === 'function');

  if (hasEntries) {
    const readEntry = (entry, prefix = '') => new Promise((resolve) => {
      if (!entry) return resolve();
      if (entry.isFile) {
        entry.file((file) => {
          results.push({ file, relPath: prefix ? `${prefix}/${file.name}` : file.name });
          resolve();
        }, () => resolve());
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
        const readAll = () => {
          reader.readEntries(async (batch) => {
            if (!batch || batch.length === 0) return resolve();
            for (const child of batch) await readEntry(child, nextPrefix);
            readAll();
          }, () => resolve());
        };
        readAll();
      } else {
        resolve();
      }
    });
    for (const it of items) {
      const entry = it.webkitGetAsEntry();
      if (entry) await readEntry(entry, '');
    }
    return results;
  }

  for (const file of Array.from(dataTransfer.files || [])) {
    results.push({ file, relPath: file.name });
  }
  return results;
}

function wirePaneDrop(paneEl, onDropOsFiles, onDropLocalEntry) {
  let depth = 0;
  paneEl.addEventListener('dragenter', (ev) => {
    ev.preventDefault();
    depth++;
    paneEl.classList.add('drag-over');
  });
  paneEl.addEventListener('dragover', (ev) => {
    ev.preventDefault();
  });
  paneEl.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) paneEl.classList.remove('drag-over');
  });
  paneEl.addEventListener('drop', async (ev) => {
    ev.preventDefault();
    depth = 0;
    paneEl.classList.remove('drag-over');

    const localEntryPath = ev.dataTransfer?.getData('application/x-fero-local');
    if (localEntryPath && onDropLocalEntry) {
      const entry = state.draggedLocalEntry;
      state.draggedLocalEntry = null;
      if (entry) await onDropLocalEntry(entry);
      return;
    }

    const dropped = await collectDroppedFiles(ev.dataTransfer);
    if (dropped.length > 0) await onDropOsFiles(dropped);
  });
}

/* Split-Pane Resize */
function wireSplitter() {
  const splitter = document.getElementById('pane-splitter');
  const container = document.getElementById('panes-container');
  const leftPane = document.getElementById('pane-local');
  const applyPct = (pct) => {
    const p = clamp(pct, 26, 74);
    leftPane.style.flex = `0 0 ${p}%`;
    settings.splitPct = p;
  };
  applyPct(settings.splitPct || 50);

  let dragging = false;
  const onMove = (ev) => {
    if (!dragging) return;
    const x = ev.touches ? ev.touches[0].clientX : ev.clientX;
    const rect = container.getBoundingClientRect();
    applyPct(((x - rect.left) / Math.max(1, rect.width)) * 100);
  };
  const onUp = () => {
    if (!dragging) return;
    dragging = false;
    splitter.classList.remove('dragging');
    saveSettings();
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
  };
  splitter.addEventListener('mousedown', () => {
    dragging = true;
    splitter.classList.add('dragging');
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
}

function syncMobilePaneSwitch() {
  document.getElementById('panes-container').dataset.mobilePane = state.mobilePane;
  document.getElementById('mob-tab-local').classList.toggle('active', state.mobilePane === 'local');
  document.getElementById('mob-tab-remote').classList.toggle('active', state.mobilePane === 'remote');
  document.getElementById('mob-tab-local').setAttribute('aria-selected', String(state.mobilePane === 'local'));
  document.getElementById('mob-tab-remote').setAttribute('aria-selected', String(state.mobilePane === 'remote'));
}

/* Service Worker, Install & Native Release Update Handling */
function showSwUpdateBanner(worker) {
  state.waitingSwWorker = worker;
  state.updateBannerMode = 'sw';
  const txt = document.getElementById('update-banner-text');
  const btn = document.getElementById('btn-sw-reload');
  if (txt) txt.textContent = 'A new version of Fero is ready.';
  if (btn) btn.textContent = 'Reload';
  document.getElementById('update-banner')?.classList.remove('hidden');
}

function showReleaseUpdateBanner(rel) {
  state.availableRelease = rel;
  state.updateBannerMode = 'release';
  const txt = document.getElementById('update-banner-text');
  const btn = document.getElementById('btn-sw-reload');
  if (txt) txt.textContent = `Fero v${rel.version} is available on GitHub Releases.`;
  if (btn) btn.textContent = rel.source === 'tauri' ? 'Update & Restart' : (rel.source === 'android' ? 'Download APK' : 'View Release');
  document.getElementById('update-banner')?.classList.remove('hidden');
}

function setupPwa() {
  const offlineChip = document.getElementById('offline-chip');
  const updateOffline = () => offlineChip.classList.toggle('hidden', navigator.onLine);
  window.addEventListener('online', updateOffline);
  window.addEventListener('offline', updateOffline);
  updateOffline();

  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault();
    state.deferredInstallPrompt = ev;
    document.getElementById('btn-install').classList.remove('hidden');
  });
  window.addEventListener('appinstalled', () => {
    state.deferredInstallPrompt = null;
    document.getElementById('btn-install').classList.add('hidden');
    showToast('Fero installed!', 'ok');
  });

  document.getElementById('btn-install').addEventListener('click', async () => {
    if (state.deferredInstallPrompt) {
      state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      document.getElementById('btn-install').classList.add('hidden');
    }
  });

  if ('serviceWorker' in navigator && window.isSecureContext && !isNativeRuntime()) {
    navigator.serviceWorker.register('./sw.js', { scope: './' })
      .then((reg) => {
        logger.info('sw', 'Service worker registered', { scope: reg.scope });
        if (reg.waiting) showSwUpdateBanner(reg.waiting);
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', () => {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              showSwUpdateBanner(nw);
            }
          });
        });
      })
      .catch((err) => logger.warn('sw', 'SW registration skipped/failed', err));

    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (refreshing) return;
      refreshing = true;
      window.location.reload();
    });
  }

  document.getElementById('btn-sw-reload').addEventListener('click', async () => {
    if (state.updateBannerMode === 'sw') {
      state.waitingSwWorker?.postMessage({ type: 'SKIP_WAITING' });
    } else if (state.updateBannerMode === 'release' && state.availableRelease) {
      if (state.availableRelease.source === 'tauri' && isTauriDesktop()) {
        try {
          showToast('Downloading update…', 'info');
          await installTauriUpdate();
        } catch (err) {
          showToast(err.message || 'Could not install update automatically.', 'warn');
          window.open(state.availableRelease.url || RELEASE_LATEST_PAGE, '_blank', 'noopener');
        }
      } else {
        window.open(state.availableRelease.url || RELEASE_LATEST_PAGE, '_blank', 'noopener');
      }
    }
  });
  document.getElementById('btn-sw-dismiss').addEventListener('click', () => {
    document.getElementById('update-banner').classList.add('hidden');
  });
}

/* Bind UI Event Listeners */
function bindEvents() {
  document.getElementById('btn-status-pill').addEventListener('click', () => openConnect());
  document.getElementById('btn-connect').addEventListener('click', () => openConnect());
  document.getElementById('btn-transfers').addEventListener('click', openTransfersDrawer);
  document.getElementById('btn-settings').addEventListener('click', openSettingsModal);
  document.getElementById('btn-theme').addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme;
    settings.theme = cur === 'dark' ? 'light' : 'dark';
    saveSettings();
    applyTheme();
  });

  // Mobile nav
  document.getElementById('mob-tab-local').addEventListener('click', () => { state.mobilePane = 'local'; syncMobilePaneSwitch(); });
  document.getElementById('mob-tab-remote').addEventListener('click', () => { state.mobilePane = 'remote'; syncMobilePaneSwitch(); });
  document.getElementById('mnav-files').addEventListener('click', () => {
    if (settings.devMode) toggleDevMode(false);
    closeTransfersDrawer();
  });
  document.getElementById('mnav-connect').addEventListener('click', () => openConnect());
  document.getElementById('mnav-transfers').addEventListener('click', openTransfersDrawer);
  document.getElementById('mnav-settings').addEventListener('click', openSettingsModal);

  // Source tabs
  document.getElementById('src-tab-vault').addEventListener('click', () => {
    state.localSource = 'vault';
    state.localPath = '/';
    state.localSelected.clear();
    syncSourceTabs();
    refreshLocal();
  });
  document.getElementById('src-tab-folder').addEventListener('click', () => {
    state.localSource = 'folder';
    state.localPath = '/';
    state.localSelected.clear();
    syncSourceTabs();
    refreshLocal();
  });

  // Search / Sort / View toggles
  document.getElementById('local-search').addEventListener('input', (e) => { state.localSearch = e.target.value; renderLocalPane(); });
  document.getElementById('local-sort').addEventListener('change', (e) => { state.localSort = e.target.value; renderLocalPane(); });
  document.getElementById('local-view-list').addEventListener('click', () => {
    state.localView = 'list';
    document.getElementById('local-view-list').classList.add('active');
    document.getElementById('local-view-grid').classList.remove('active');
    renderLocalPane();
  });
  document.getElementById('local-view-grid').addEventListener('click', () => {
    state.localView = 'grid';
    document.getElementById('local-view-grid').classList.add('active');
    document.getElementById('local-view-list').classList.remove('active');
    renderLocalPane();
  });

  document.getElementById('remote-search').addEventListener('input', (e) => {
    const s = peerManager.getActiveSession();
    if (!s) return;
    s.search = e.target.value;
    renderRemotePane();
  });
  document.getElementById('remote-sort').addEventListener('change', (e) => {
    const s = peerManager.getActiveSession();
    if (!s) return;
    s.sort = e.target.value;
    renderRemotePane();
  });
  document.getElementById('remote-view-list').addEventListener('click', () => {
    const s = peerManager.getActiveSession();
    if (!s) return;
    s.view = 'list';
    renderRemotePane();
  });
  document.getElementById('remote-view-grid').addEventListener('click', () => {
    const s = peerManager.getActiveSession();
    if (!s) return;
    s.view = 'grid';
    renderRemotePane();
  });

  // Hidden file & folder inputs
  document.getElementById('hidden-file-input').addEventListener('change', async (ev) => {
    const files = Array.from(ev.target.files || []).map((file) => ({ file }));
    ev.target.value = '';
    if (files.length) await addFilesToLocal(files);
  });
  document.getElementById('hidden-dir-input').addEventListener('change', async (ev) => {
    if (ev.target.files?.length) {
      localFolder.openFromFileList(ev.target.files);
      state.localSource = 'folder';
      state.localPath = '/';
      state.localSelected.clear();
      syncSourceTabs();
      await refreshLocal();
      showToast(`Imported folder "${localFolder.rootName}"`, 'ok');
    }
    ev.target.value = '';
  });

  // Drag-and-drop panes
  wirePaneDrop(
    document.getElementById('pane-local'),
    (files) => addFilesToLocal(files),
    null
  );
  wirePaneDrop(
    document.getElementById('pane-remote'),
    (files) => sendRawFilesToPeer(files, peerManager.getActiveSession()),
    (localEntry) => sendLocalEntries([localEntry], peerManager.getActiveSession())
  );

  // Multi-peer events
  peerManager.on('state', () => updateConnectionUI());
  peerManager.on('peers', () => updateConnectionUI());
  peerManager.on('close', () => updateConnectionUI());
  peerManager.on('active-peer', (session) => {
    if (session && !session.entries.length && !session.loading) refreshRemote(session);
    renderRemotePane();
  });

  // Keyboard shortcuts (Dev Mode toggle active only once unlocked in Settings -> About)
  window.addEventListener('keydown', (ev) => {
    if (settings.devUnlocked && (ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === 'd') {
      ev.preventDefault();
      toggleDevMode();
    } else if (ev.key === 'Escape' && drawerBackdropEl) {
      closeTransfersDrawer();
    }
  });

  window.addEventListener('beforeunload', () => peerManager.stopDiscovery());
}

/* Bootstrap */
async function start() {
  applyTheme();
  initIcons();
  bindEvents();
  wireSplitter();
  setupPwa();

  await vault.init();

  // Ingest any files received via Android Share Target
  const shared = await drainShareTargetInbox();
  if (shared.length > 0) {
    await vault.mkdir('/Inbox');
    for (const item of shared) {
      const dest = await vault.uniquePath(joinPath('/Inbox', sanitizeName(item.name)));
      await vault.putFile(dest, item.blob, { mime: item.type, lastModified: item.lastModified });
    }
    state.localPath = '/Inbox';
    showToast(`Saved ${shared.length} shared ${shared.length === 1 ? 'item' : 'items'} to Inbox`, 'ok');
  }

  peerManager.startDiscovery();
  if (settings.devUnlocked && settings.devMode) toggleDevMode(true);
  updateConnectionUI();
  await refreshLocal();

  // Handle URL hash shortcuts (#join=..., #connect)
  const hash = window.location.hash || '';
  if (hash.startsWith('#join=')) {
    const token = hash.slice(6);
    history.replaceState(null, '', window.location.pathname + window.location.search);
    openConnect(token);
  } else if (hash === '#connect') {
    history.replaceState(null, '', window.location.pathname + window.location.search);
    openConnect();
  } else if (hash === '#dev' && settings.devUnlocked) {
    history.replaceState(null, '', window.location.pathname + window.location.search);
    toggleDevMode(true);
  }

  // Optional silent release check (defaults ON in native app, OFF in pure PWA)
  if (settings.autoCheckUpdates) {
    setTimeout(async () => {
      const rel = await checkForAppUpdate(APP_VERSION);
      if (rel.available) showReleaseUpdateBanner(rel);
    }, 2500);
  }

  logger.info('app', 'Fero initialized', {
    version: APP_VERSION,
    deviceName: settings.deviceName,
    offlineLanOnly: !settings.devUnlocked || !settings.usePublicStun,
    secureContext: window.isSecureContext,
    native: isNativeRuntime(),
  });
}

start().catch((err) => {
  console.error('Fero failed to start:', err);
  showToast('Failed to initialize storage: ' + err.message, 'error', 6000);
});
