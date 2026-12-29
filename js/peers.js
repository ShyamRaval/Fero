/* Fero Multi-Peer Manager — Simultaneous WebRTC, LAN Hub, BroadcastChannel & Native mDNS */
import { PeerTransport } from './transport.js';
import { PeerProtocol } from './protocol.js';
import { LanHubClient } from './lan-radar.js';
import { uid } from './utils.js';
import { logger } from './logger.js';

const DISCOVERY_CHANNEL = 'fero-discovery-v1';

export class PeerManager {
  constructor({ getConfig, getLocalSource, vault, getSettings, onEvent }) {
    this.getConfig = getConfig;
    this.getLocalSource = getLocalSource;
    this.vault = vault;
    this.getSettings = getSettings;
    this.onEvent = onEvent;

    this.listeners = new Map();

    // Centralized discovery (single BroadcastChannel + single LAN Hub SSE + optional Tauri mDNS)
    this.discoveryBc = null;
    this.discoveredTabs = new Map(); // id -> { id, name, lastSeen }
    this.lanHub = new LanHubClient();
    this.lanPeers = [];              // [{ id, name, isHost }]
    this.mdnsPeers = [];             // [{ id, name, url, host, port }]
    this._presenceTimer = null;
    this._pruneTimer = null;
    this._mdnsUnlisten = null;

    // Active & pending peer sessions: key -> PeerSession
    this.sessions = new Map();
    this.activePeerKey = null;
    this.pendingInviteSession = null;

    // Retained history of transfers from disconnected peers so users can still see/locate them
    this._archivedTransfers = [];
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
    return () => this.listeners.get(event)?.delete(fn);
  }

  emit(event, payload) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try { fn(payload); } catch (err) { logger.error('app', `PeerManager listener error (${event})`, err); }
    }
  }

  /* Discovery lifecycle */
  startDiscovery() {
    if (typeof BroadcastChannel !== 'undefined' && !this.discoveryBc) {
      try {
        this.discoveryBc = new BroadcastChannel(DISCOVERY_CHANNEL);
        this.discoveryBc.onmessage = (ev) => this._handleDiscoveryMsg(ev.data);
        const announce = () => {
          const cfg = this.getConfig();
          try {
            this.discoveryBc?.postMessage({ type: 'HELLO', id: cfg.deviceId, name: cfg.deviceName, ts: Date.now() });
          } catch { /* noop */ }
        };
        announce();
        this._presenceTimer = setInterval(announce, 2500);
        this._pruneTimer = setInterval(() => {
          const now = Date.now();
          let changed = false;
          for (const [id, p] of this.discoveredTabs.entries()) {
            if (now - p.lastSeen > 8500) {
              this.discoveredTabs.delete(id);
              changed = true;
            }
          }
          if (changed) this.emit('discovery', this.getDiscoveredPeers());
        }, 3000);
        logger.info('bc', 'Tab discovery active');
      } catch (err) {
        logger.warn('bc', 'BroadcastChannel unavailable', err);
      }
    }

    // Auto-start LAN Hub SSE discovery if served by lan-hub.py or Tauri embedded LAN server
    if (LanHubClient.isAvailable() && !this.lanHub.es) {
      const cfg = this.getConfig();
      this.lanHub.start({
        deviceId: cfg.deviceId,
        deviceName: cfg.deviceName,
        onPeers: (list) => {
          this.lanPeers = list;
          this.emit('discovery', this.getDiscoveredPeers());
        },
        onSignal: (msg) => this._handleLanSignal(msg),
        onStatus: (st) => {
          this.emit('lan-status', st);
          this.emit('discovery', this.getDiscoveredPeers());
        },
      });
    }

    // Native Tauri mDNS peer discovery (_fero._tcp.local.)
    const tauriListen = window.__TAURI__?.event?.listen;
    if (typeof tauriListen === 'function' && !this._mdnsUnlisten) {
      const cfg = this.getConfig();
      tauriListen('fero://mdns-peers', (ev) => {
        const raw = Array.isArray(ev?.payload) ? ev.payload : [];
        this.mdnsPeers = raw.filter((p) => p && p.id !== cfg.deviceId);
        this.emit('discovery', this.getDiscoveredPeers());
      }).then((unlisten) => {
        this._mdnsUnlisten = unlisten;
        logger.info('lan', 'Native mDNS listener attached');
      }).catch(() => {});
    }
  }

  stopDiscovery() {
    if (this._presenceTimer) clearInterval(this._presenceTimer);
    if (this._pruneTimer) clearInterval(this._pruneTimer);
    this._presenceTimer = null;
    this._pruneTimer = null;
    if (this.discoveryBc) {
      const cfg = this.getConfig();
      try { this.discoveryBc.postMessage({ type: 'BYE', id: cfg.deviceId }); } catch { /* noop */ }
      this.discoveryBc.close();
      this.discoveryBc = null;
    }
    if (this._mdnsUnlisten) {
      try { this._mdnsUnlisten(); } catch { /* noop */ }
      this._mdnsUnlisten = null;
    }
    this.lanHub.leave();
  }

  notifyNameChanged(newName) {
    this.lanHub.rename(newName);
    if (this.discoveryBc) {
      const cfg = this.getConfig();
      try { this.discoveryBc.postMessage({ type: 'HELLO', id: cfg.deviceId, name: newName, ts: Date.now() }); } catch { /* noop */ }
    }
    if (window.__TAURI__?.core?.invoke) {
      window.__TAURI__.core.invoke('update_device_name', { name: newName }).catch(() => {});
    }
  }

  getDiscoveredPeers() {
    const merged = new Map();
    for (const p of this.mdnsPeers) {
      merged.set(p.id, {
        id: p.id,
        name: p.name || 'Nearby Fero',
        via: 'mdns',
        url: p.url || '',
        host: p.host || '',
        port: p.port || 0,
      });
    }
    for (const p of this.lanPeers) {
      merged.set(p.id, { id: p.id, name: p.name, via: 'lan', isHost: Boolean(p.isHost) });
    }
    for (const p of this.discoveredTabs.values()) {
      merged.set(p.id, { id: p.id, name: p.name, via: 'tab', lastSeen: p.lastSeen });
    }
    return Array.from(merged.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  /* Session factory & registry */
  _createSession(key, peerName = 'Peer Device', preferredMode = 'webrtc') {
    const existing = this.sessions.get(key);
    if (existing) return existing;

    const transport = new PeerTransport(this.getConfig, { skipDiscovery: true });
    const session = {
      key,
      peerId: key.startsWith('pending:') ? '' : key,
      peerName,
      mode: preferredMode,
      transport,
      protocol: null,
      remoteInfo: null,
      path: '/',
      entries: [],
      loading: false,
      error: null,
      search: '',
      sort: 'name:asc',
      view: 'list',
      selected: new Set(),
      sourceLabel: 'Peer Shelf',
      connectedAt: 0,
    };

    const protocol = new PeerProtocol(transport, {
      getLocalSource: this.getLocalSource,
      vault: this.vault,
      getSettings: this.getSettings,
      onEvent: (eventName, payload) => {
        if (eventName === 'peer-info') {
          session.remoteInfo = payload;
          if (payload?.deviceName) session.peerName = payload.deviceName;
          if (payload?.deviceId) session.peerId = payload.deviceId;
          this.emit('peers', this.getConnectedSessions());
          this.onEvent?.('peer-info', { session, info: payload });
        } else if (eventName === 'transfers') {
          this.emit('transfers', this.getAllTransfers());
          this.onEvent?.('transfers', this.getAllTransfers());
        } else if (eventName === 'local-changed') {
          this.onEvent?.('local-changed', { session, path: payload });
        } else if (eventName === 'remote-changed') {
          this.onEvent?.('remote-changed', { session, path: payload });
        } else if (eventName === 'download-ready') {
          this.onEvent?.('download-ready', payload);
        }
      },
    });
    session.protocol = protocol;

    transport.on('state', (ev) => {
      session.mode = transport.mode;
      if (ev.peerName) session.peerName = ev.peerName;
      if (ev.state === 'connected') {
        session.connectedAt = session.connectedAt || Date.now();
        // Re-key pending manual QR session to its real deviceId when available
        const realId = transport.remotePeerId;
        if (realId && session.key.startsWith('pending:') && !this.sessions.has(realId)) {
          this.sessions.delete(session.key);
          session.key = realId;
          session.peerId = realId;
          this.sessions.set(realId, session);
        }
        if (this.pendingInviteSession === session) {
          this.pendingInviteSession = null;
        }
        if (!this.activePeerKey || !this.sessions.get(this.activePeerKey)?.transport.isOpen) {
          this.activePeerKey = session.key;
        }
      }
      this.emit('state', { ...ev, sessionKey: session.key, session });
      this.emit('peers', this.getConnectedSessions());
    });

    transport.on('stats', (snap) => {
      this.emit('stats', { sessionKey: session.key, peerName: session.peerName, snap });
    });

    transport.on('close', () => {
      this._archiveSessionTransfers(session);
      if (this.sessions.get(session.key) === session) {
        this.sessions.delete(session.key);
      }
      if (this.pendingInviteSession === session) {
        this.pendingInviteSession = null;
      }
      if (this.activePeerKey === session.key) {
        const remaining = this.getConnectedSessions();
        this.activePeerKey = remaining.length > 0 ? remaining[0].key : null;
      }
      this.emit('peers', this.getConnectedSessions());
      this.emit('close', { sessionKey: session.key, peerName: session.peerName });
      this.emit('transfers', this.getAllTransfers());
      this.onEvent?.('transfers', this.getAllTransfers());
    });

    this.sessions.set(key, session);
    return session;
  }

  _archiveSessionTransfers(session) {
    const list = session.protocol?.getTransfersList() || [];
    for (const t of list) {
      this._archivedTransfers.push({
        ...t,
        peerKey: session.key,
        peerName: session.remoteInfo?.deviceName || session.peerName || 'Peer',
        archived: true,
      });
    }
    if (this._archivedTransfers.length > 100) {
      this._archivedTransfers = this._archivedTransfers.slice(-100);
    }
  }

  getConnectedSessions() {
    return Array.from(this.sessions.values())
      .filter((s) => s.transport.isOpen)
      .sort((a, b) => (a.connectedAt || 0) - (b.connectedAt || 0));
  }

  getAllSessions() {
    return Array.from(this.sessions.values());
  }

  getSession(key) {
    return this.sessions.get(key) || null;
  }

  getActiveSession() {
    if (this.activePeerKey) {
      const s = this.sessions.get(this.activePeerKey);
      if (s?.transport.isOpen) return s;
    }
    const list = this.getConnectedSessions();
    if (list.length > 0) {
      this.activePeerKey = list[0].key;
      return list[0];
    }
    return null;
  }

  setActivePeer(key) {
    const s = this.sessions.get(key);
    if (!s || !s.transport.isOpen) return;
    this.activePeerKey = key;
    this.emit('active-peer', s);
    this.emit('peers', this.getConnectedSessions());
  }

  get isAnyOpen() {
    for (const s of this.sessions.values()) {
      if (s.transport.isOpen) return true;
    }
    return false;
  }

  get connectedCount() {
    return this.getConnectedSessions().length;
  }

  isPeerConnected(peerId) {
    const s = this.sessions.get(peerId);
    if (s?.transport.isOpen) return true;
    for (const sess of this.sessions.values()) {
      if (sess.transport.isOpen && (sess.peerId === peerId || sess.transport.remotePeerId === peerId)) {
        return true;
      }
    }
    return false;
  }

  getPendingCount() {
    let n = 0;
    for (const s of this.sessions.values()) {
      const st = s.transport.state;
      if (st === 'gathering' || st === 'waiting' || st === 'connecting') n++;
    }
    return n;
  }

  getAggregateState() {
    const open = this.getConnectedSessions();
    if (open.length > 0) return 'connected';
    for (const s of this.sessions.values()) {
      if (s.transport.state === 'connecting') return 'connecting';
      if (s.transport.state === 'waiting') return 'waiting';
      if (s.transport.state === 'gathering') return 'gathering';
    }
    return 'disconnected';
  }

  /* BroadcastChannel multi-peer link handling */
  _handleDiscoveryMsg(msg) {
    if (!msg || typeof msg !== 'object') return;
    const cfg = this.getConfig();
    if (msg.id === cfg.deviceId) return;

    if (msg.type === 'HELLO' && msg.id) {
      const isNew = !this.discoveredTabs.has(msg.id);
      this.discoveredTabs.set(msg.id, { id: msg.id, name: String(msg.name || 'Another Tab'), lastSeen: Date.now() });
      if (isNew) {
        this.discoveryBc?.postMessage({ type: 'HELLO', id: cfg.deviceId, name: cfg.deviceName, ts: Date.now() });
      }
      this.emit('discovery', this.getDiscoveredPeers());
      return;
    }

    if (msg.type === 'BYE' && msg.id) {
      this.discoveredTabs.delete(msg.id);
      this.emit('discovery', this.getDiscoveredPeers());
      return;
    }

    if (msg.type === 'CONNECT_REQ' && msg.targetId === cfg.deviceId) {
      // Accept incoming tab link WITHOUT closing any existing peer connections
      if (this.isPeerConnected(msg.fromId)) return;
      const existing = this.sessions.get(msg.fromId);
      if (existing && !existing.transport.isOpen) {
        existing.transport.disconnect(false);
        this.sessions.delete(msg.fromId);
      }
      const session = this._createSession(msg.fromId, msg.fromName || 'Another Tab', 'broadcast');
      session.transport.openIncomingBroadcastLink(msg.sessionId, msg.fromId, msg.fromName || 'Another Tab');
      this.discoveryBc?.postMessage({
        type: 'CONNECT_ACK',
        targetId: msg.fromId,
        fromId: cfg.deviceId,
        fromName: cfg.deviceName,
        sessionId: msg.sessionId,
      });
      logger.info('bc', `Accepted tab link from "${msg.fromName}"`, { sessionId: msg.sessionId });
      return;
    }

    if (msg.type === 'CONNECT_ACK' && msg.targetId === cfg.deviceId) {
      for (const session of this.sessions.values()) {
        if (session.transport.mode === 'broadcast' && session.transport.linkSessionId === msg.sessionId) {
          session.transport.completeOutgoingBroadcastLink(msg.fromId, msg.fromName || 'Another Tab');
          logger.info('bc', `Tab link established with "${msg.fromName}"`);
          break;
        }
      }
    }
  }

  connectBroadcastPeer(targetPeerId, targetPeerName = 'Another Tab') {
    if (!this.discoveryBc) this.startDiscovery();
    if (!this.discoveryBc) throw new Error('BroadcastChannel is not supported in this browser.');
    if (this.isPeerConnected(targetPeerId)) {
      this.setActivePeer(targetPeerId);
      return this.sessions.get(targetPeerId);
    }
    const old = this.sessions.get(targetPeerId);
    if (old && !old.transport.isOpen) {
      old.transport.disconnect(false);
      this.sessions.delete(targetPeerId);
    }
    const cfg = this.getConfig();
    const sessionId = uid('bc');
    const session = this._createSession(targetPeerId, targetPeerName, 'broadcast');
    session.transport.openOutgoingBroadcastLink(sessionId, targetPeerId, targetPeerName);
    this.discoveryBc.postMessage({
      type: 'CONNECT_REQ',
      targetId: targetPeerId,
      fromId: cfg.deviceId,
      fromName: cfg.deviceName,
      sessionId,
    });
    logger.info('bc', `Sent tab link request to "${targetPeerName}"`, { sessionId });
    return session;
  }

  /* LAN Hub multi-peer automatic WebRTC signaling */
  async connectLanPeer(targetId, targetName = 'Wi-Fi Device') {
    if (!this.lanHub.active) throw new Error('LAN Hub is not connected.');
    if (this.isPeerConnected(targetId)) {
      this.setActivePeer(targetId);
      return this.sessions.get(targetId);
    }
    const old = this.sessions.get(targetId);
    if (old && !old.transport.isOpen) {
      old.transport.disconnect(false);
      this.sessions.delete(targetId);
    }
    const session = this._createSession(targetId, targetName, 'webrtc');
    session.transport.remotePeerId = targetId;
    session.transport.remotePeerName = targetName;
    const offer = await session.transport.createOfferInvite();
    await this.lanHub.sendSignal(targetId, { type: 'offer', token: offer.token });
    logger.info('lan', `Sent automatic WebRTC offer to "${targetName}"`);
    return session;
  }

  async _handleLanSignal(msg) {
    const payload = msg?.payload;
    if (!payload || !msg.from) return;
    try {
      if (payload.type === 'offer' && payload.token) {
        if (this.isPeerConnected(msg.from)) return;
        const old = this.sessions.get(msg.from);
        if (old && !old.transport.isOpen) {
          old.transport.disconnect(false);
          this.sessions.delete(msg.from);
        }
        const session = this._createSession(msg.from, msg.fromName || 'Wi-Fi Device', 'webrtc');
        logger.info('lan', `Incoming Wi-Fi connection from "${msg.fromName}"`);
        const ans = await session.transport.acceptOfferAndCreateAnswer(payload.token);
        await this.lanHub.sendSignal(msg.from, { type: 'answer', token: ans.token });
        logger.info('lan', `Sent automatic WebRTC answer to "${msg.fromName}"`);
      } else if (payload.type === 'answer' && payload.token) {
        const session = this.sessions.get(msg.from);
        if (!session) {
          logger.warn('lan', `No pending session found for answer from "${msg.fromName}"`);
          return;
        }
        await session.transport.applyAnswer(payload.token);
        logger.info('lan', `Applied automatic WebRTC answer from "${msg.fromName}"`);
      }
    } catch (err) {
      logger.error('lan', 'Automatic LAN signaling failed', err);
      this.emit('state', { state: 'error', error: err.message || 'Could not establish LAN connection.' });
    }
  }

  /* Manual QR / Link pairing (keeps existing peers connected!) */
  getOrCreateInviteSession(forceNew = false) {
    if (forceNew && this.pendingInviteSession && !this.pendingInviteSession.transport.isOpen) {
      this.pendingInviteSession.transport.disconnect(false);
      this.sessions.delete(this.pendingInviteSession.key);
      this.pendingInviteSession = null;
    }
    if (this.pendingInviteSession && !this.pendingInviteSession.transport.isOpen) {
      return this.pendingInviteSession;
    }
    const key = `pending:${uid('qr')}`;
    const session = this._createSession(key, 'Peer Device', 'webrtc');
    this.pendingInviteSession = session;
    return session;
  }

  createJoinSession() {
    const key = `pending:${uid('join')}`;
    return this._createSession(key, 'Host Device', 'webrtc');
  }

  discardSessionIfUnconnected(session) {
    if (!session || session.transport.isOpen) return;
    session.transport.disconnect(false);
    this.sessions.delete(session.key);
    if (this.pendingInviteSession === session) this.pendingInviteSession = null;
  }

  /* Disconnecting & fan-out */
  disconnectPeer(key) {
    const s = this.sessions.get(key);
    if (!s) return;
    const wasOpen = s.transport.isOpen;
    s.transport.disconnect(true);
    if (!wasOpen) {
      this.sessions.delete(key);
      if (this.pendingInviteSession === s) this.pendingInviteSession = null;
      this.emit('peers', this.getConnectedSessions());
    }
  }

  disconnectAll() {
    for (const s of Array.from(this.sessions.values())) {
      s.transport.disconnect(true);
    }
    this.sessions.clear();
    this.pendingInviteSession = null;
    this.activePeerKey = null;
    this.emit('peers', []);
  }

  broadcastPermsUpdate() {
    for (const s of this.getConnectedSessions()) {
      s.protocol.broadcastPermsUpdate();
    }
  }

  notifyLocalChanged(path = '/', exceptSessionKey = null) {
    for (const s of this.getConnectedSessions()) {
      if (exceptSessionKey && s.key === exceptSessionKey) continue;
      s.protocol.notifyLocalChanged(path);
    }
  }

  /* Aggregated multi-peer transfers */
  getAllTransfers() {
    const items = [];
    for (const s of this.sessions.values()) {
      const pName = s.remoteInfo?.deviceName || s.peerName || 'Peer';
      for (const t of s.protocol.getTransfersList()) {
        items.push({ ...t, peerKey: s.key, peerName: pName });
      }
    }
    for (const t of this._archivedTransfers) {
      items.push(t);
    }
    return items.sort((a, b) => b.createdAt - a.createdAt);
  }

  pauseTransfer(peerKey, id) {
    this.sessions.get(peerKey)?.protocol?.pauseTransfer(id);
  }

  resumeTransfer(peerKey, id) {
    this.sessions.get(peerKey)?.protocol?.resumeTransfer(id);
  }

  cancelTransfer(peerKey, id) {
    return this.sessions.get(peerKey)?.protocol?.cancelTransfer(id);
  }

  clearCompletedTransfers() {
    this._archivedTransfers = this._archivedTransfers.filter(
      (t) => t.status === 'active' || t.status === 'queued' || t.status === 'paused'
    );
    for (const s of this.sessions.values()) {
      s.protocol.clearCompletedTransfers();
    }
    this.emit('transfers', this.getAllTransfers());
    this.onEvent?.('transfers', this.getAllTransfers());
  }
}
