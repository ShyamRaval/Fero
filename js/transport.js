/* Fero Unified P2P Transport — WebRTC DataChannel (Serverless) + BroadcastChannel (Same-Device) */
import { encodeSignal, decodeSignal, parseCandidatesFromSdp } from './codec.js';
import { LanHubClient } from './lan-radar.js';
import { uid } from './utils.js';
import { logger } from './logger.js';

const DISCOVERY_CHANNEL = 'fero-discovery-v1';

export class PeerTransport {
  constructor(getConfig, opts = {}) {
    this.getConfig = getConfig; // () => ({ deviceId, deviceName, iceServers, compressSignal, highWaterMark })
    this.skipDiscovery = Boolean(opts.skipDiscovery);
    this.listeners = new Map();

    // Presence discovery (same-device tabs + optional offline LAN Hub)
    this.discoveryBc = null;
    this.discoveredPeers = new Map(); // id -> { id, name, lastSeen }
    this.lanHub = new LanHubClient();
    this.lanPeers = []; // [{ id, name, isHost }]
    this._presenceTimer = null;
    this._pruneTimer = null;

    // Active peer connection state
    this.mode = 'none'; // 'none' | 'broadcast' | 'webrtc'
    this.state = 'disconnected'; // 'disconnected' | 'gathering' | 'waiting' | 'connecting' | 'connected' | 'error'
    this.remotePeerName = '';
    this.remotePeerId = '';

    // BroadcastChannel link
    this.linkBc = null;
    this.linkSessionId = null;

    // WebRTC state
    this.pc = null;
    this.dc = null;
    this.lastLocalSignal = null;   // { type, token, rawSdp, method, rawLength, encodedLength, candidates }
    this.lastRemoteSignal = null;

    // Stats & telemetry
    this.bytesSent = 0;
    this.bytesRecv = 0;
    this.stats = {
      rttMs: null,
      localType: '—',
      remoteType: '—',
      protocol: '—',
      localAddr: '—',
      remoteAddr: '—',
      bufferedAmount: 0,
      maxMessageSize: null,
      iceState: 'new',
      connState: 'new',
      sigState: 'stable',
      txBps: 0,
      rxBps: 0,
      history: [], // [{ ts, txBps, rxBps }]
    };
    this._statsTimer = null;
    this._lastStatsSample = { ts: Date.now(), sent: 0, recv: 0 };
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
      try { fn(payload); } catch (err) { logger.error('app', `Event listener error (${event})`, err); }
    }
  }

  get isOpen() {
    if (this.mode === 'broadcast') return Boolean(this.linkBc && this.state === 'connected');
    if (this.mode === 'webrtc') return Boolean(this.dc && this.dc.readyState === 'open' && this.state === 'connected');
    return false;
  }

  get bufferedAmount() {
    if (this.mode === 'webrtc' && this.dc) return this.dc.bufferedAmount || 0;
    return 0;
  }

  /* Same-Device Tab Discovery (BroadcastChannel) + Optional Offline LAN Hub */
  startDiscovery() {
    if (this.skipDiscovery) return;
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
          for (const [id, p] of this.discoveredPeers.entries()) {
            if (now - p.lastSeen > 8500) {
              this.discoveredPeers.delete(id);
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

    // Automatically activate Wi-Fi LAN discovery if served by lan-hub.py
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
    this.lanHub.leave();
  }

  notifyNameChanged(newName) {
    this.lanHub.rename(newName);
    if (this.discoveryBc) {
      const cfg = this.getConfig();
      try { this.discoveryBc.postMessage({ type: 'HELLO', id: cfg.deviceId, name: newName, ts: Date.now() }); } catch { /* noop */ }
    }
  }

  getDiscoveredPeers() {
    const merged = new Map();
    for (const p of this.lanPeers) {
      merged.set(p.id, { id: p.id, name: p.name, via: 'lan', isHost: Boolean(p.isHost) });
    }
    for (const p of this.discoveredPeers.values()) {
      merged.set(p.id, { id: p.id, name: p.name, via: 'tab', lastSeen: p.lastSeen });
    }
    return Array.from(merged.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  async connectLanPeer(targetId, targetName = 'Wi-Fi Device') {
    if (!this.lanHub.active) throw new Error('LAN Hub is not connected.');
    this.remotePeerName = targetName;
    this.remotePeerId = targetId;
    const offer = await this.createOfferInvite();
    await this.lanHub.sendSignal(targetId, { type: 'offer', token: offer.token });
    logger.info('lan', `Sent automatic WebRTC offer to "${targetName}"`);
  }

  async _handleLanSignal(msg) {
    const payload = msg?.payload;
    if (!payload || !msg.from) return;
    try {
      if (payload.type === 'offer' && payload.token) {
        logger.info('lan', `Incoming Wi-Fi connection from "${msg.fromName}"`);
        const ans = await this.acceptOfferAndCreateAnswer(payload.token);
        await this.lanHub.sendSignal(msg.from, { type: 'answer', token: ans.token });
        logger.info('lan', `Sent automatic WebRTC answer to "${msg.fromName}"`);
      } else if (payload.type === 'answer' && payload.token) {
        await this.applyAnswer(payload.token);
        logger.info('lan', `Applied automatic WebRTC answer from "${msg.fromName}"`);
      }
    } catch (err) {
      logger.error('lan', 'Automatic LAN signaling failed', err);
      this._setState('error', err.message || 'Could not establish LAN connection.');
    }
  }

  _handleDiscoveryMsg(msg) {
    if (!msg || typeof msg !== 'object') return;
    const cfg = this.getConfig();
    if (msg.id === cfg.deviceId) return;

    if (msg.type === 'HELLO' && msg.id) {
      const isNew = !this.discoveredPeers.has(msg.id);
      this.discoveredPeers.set(msg.id, { id: msg.id, name: String(msg.name || 'Another Tab'), lastSeen: Date.now() });
      if (isNew) {
        // Reply immediately so the newcomer discovers us instantly
        this.discoveryBc?.postMessage({ type: 'HELLO', id: cfg.deviceId, name: cfg.deviceName, ts: Date.now() });
      }
      this.emit('discovery', this.getDiscoveredPeers());
      return;
    }

    if (msg.type === 'BYE' && msg.id) {
      this.discoveredPeers.delete(msg.id);
      this.emit('discovery', this.getDiscoveredPeers());
      return;
    }

    if (msg.type === 'CONNECT_REQ' && msg.targetId === cfg.deviceId) {
      // Accept incoming same-device tab link automatically if not already connected
      if (this.isOpen && this.remotePeerId === msg.fromId) return;
      this.disconnect(false);
      this._openBroadcastLink(msg.sessionId, msg.fromId, msg.fromName || 'Another Tab');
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
      if (this.linkSessionId === msg.sessionId && this.mode === 'broadcast') {
        this.remotePeerId = msg.fromId;
        this.remotePeerName = msg.fromName || 'Another Tab';
        this._setState('connected');
        this.emit('open', { mode: 'broadcast', peerId: this.remotePeerId, peerName: this.remotePeerName });
        logger.info('bc', `Tab link established with "${this.remotePeerName}"`);
      }
    }
  }

  connectBroadcastPeer(targetPeerId, targetPeerName = 'Another Tab') {
    if (!this.discoveryBc) this.startDiscovery();
    if (!this.discoveryBc) throw new Error('BroadcastChannel is not supported in this browser.');
    this.disconnect(false);
    const cfg = this.getConfig();
    const sessionId = uid('bc');
    this.openOutgoingBroadcastLink(sessionId, targetPeerId, targetPeerName);
    this.discoveryBc.postMessage({
      type: 'CONNECT_REQ',
      targetId: targetPeerId,
      fromId: cfg.deviceId,
      fromName: cfg.deviceName,
      sessionId,
    });
    logger.info('bc', `Sent tab link request to "${targetPeerName}"`, { sessionId });
  }

  openIncomingBroadcastLink(sessionId, peerId, peerName) {
    this._openBroadcastLink(sessionId, peerId, peerName, true);
  }

  openOutgoingBroadcastLink(sessionId, peerId, peerName) {
    this._openBroadcastLink(sessionId, peerId, peerName, false);
  }

  completeOutgoingBroadcastLink(peerId, peerName) {
    if (this.mode !== 'broadcast') return;
    this.remotePeerId = peerId;
    this.remotePeerName = peerName || this.remotePeerName || 'Another Tab';
    this.stats.connState = 'connected';
    this._setState('connected');
    this.emit('open', { mode: 'broadcast', peerId: this.remotePeerId, peerName: this.remotePeerName });
  }

  _openBroadcastLink(sessionId, peerId, peerName, markOpen = true) {
    this.mode = 'broadcast';
    this.linkSessionId = sessionId;
    this.remotePeerId = peerId;
    this.remotePeerName = peerName;
    this.bytesSent = 0;
    this.bytesRecv = 0;
    this.linkBc = new BroadcastChannel(`fero-link-${sessionId}`);
    this.linkBc.onmessage = (ev) => {
      const data = ev.data;
      if (data && data.__ctrl === 'DISCONNECT') {
        logger.info('bc', 'Peer closed tab link');
        this.disconnect(false);
        return;
      }
      if (data instanceof ArrayBuffer) {
        this.bytesRecv += data.byteLength;
        this.emit('frame', new Uint8Array(data));
      } else if (data instanceof Uint8Array) {
        this.bytesRecv += data.byteLength;
        this.emit('frame', data);
      }
    };
    this.stats.localType = 'tab-ipc';
    this.stats.remoteType = 'tab-ipc';
    this.stats.protocol = 'BroadcastChannel';
    this.stats.rttMs = 0.2;
    this.stats.iceState = 'local-tab';
    this.stats.connState = markOpen ? 'connected' : 'connecting';
    this._startStatsLoop();

    if (markOpen) {
      this._setState('connected');
      this.emit('open', { mode: 'broadcast', peerId, peerName });
    } else {
      this._setState('connecting');
    }
  }

  /* Serverless WebRTC DataChannel Pairing */
  _createPeerConnection() {
    if (typeof RTCPeerConnection === 'undefined') {
      throw new Error('WebRTC is not supported in this browser.');
    }
    const cfg = this.getConfig();
    const iceServers = Array.isArray(cfg.iceServers) ? cfg.iceServers : [];
    const pc = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 0 });
    this.pc = pc;
    this.mode = 'webrtc';
    this.bytesSent = 0;
    this.bytesRecv = 0;

    pc.oniceconnectionstatechange = () => {
      this.stats.iceState = pc.iceConnectionState;
      logger.proto('rtc', `iceConnectionState -> ${pc.iceConnectionState}`);
      this.emit('stats', this.getStatsSnapshot());
      if (pc.iceConnectionState === 'failed') {
        this._setState('error', 'ICE connection failed. Try enabling STUN or ensure both devices share the same Wi-Fi.');
      } else if (pc.iceConnectionState === 'disconnected') {
        logger.warn('rtc', 'ICE connection interrupted');
      } else if (pc.iceConnectionState === 'closed' && this.mode === 'webrtc') {
        this.disconnect(false);
      }
    };

    pc.onconnectionstatechange = () => {
      this.stats.connState = pc.connectionState;
      logger.proto('rtc', `connectionState -> ${pc.connectionState}`);
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        if (this.state === 'connected') this.disconnect(false);
      }
      this.emit('stats', this.getStatsSnapshot());
    };

    pc.onsignalingstatechange = () => {
      this.stats.sigState = pc.signalingState;
      logger.proto('rtc', `signalingState -> ${pc.signalingState}`);
    };

    return pc;
  }

  _wireDataChannel(dc) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    const cfg = this.getConfig();
    dc.bufferedAmountLowThreshold = Math.min(262144, Math.floor((cfg.highWaterMark || 1048576) / 2));

    dc.onopen = () => {
      this.stats.maxMessageSize = this.pc?.sctp?.maxMessageSize || null;
      this.stats.connState = 'connected';
      this.stats.iceState = this.pc?.iceConnectionState || 'connected';
      this._setState('connected');
      this._startStatsLoop();
      logger.info('rtc', 'DataChannel open', {
        label: dc.label,
        maxMessageSize: this.stats.maxMessageSize,
      });
      this.emit('open', { mode: 'webrtc', peerId: this.remotePeerId, peerName: this.remotePeerName });
    };

    dc.onclose = () => {
      logger.info('rtc', 'DataChannel closed');
      if (this.mode === 'webrtc') this.disconnect(false);
    };

    dc.onerror = (ev) => {
      logger.error('rtc', 'DataChannel error', ev?.error?.message || ev?.message || 'Unknown');
    };

    dc.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        this.bytesRecv += ev.data.byteLength;
        this.emit('frame', new Uint8Array(ev.data));
      } else if (typeof ev.data === 'string') {
        this.bytesRecv += ev.data.length;
        this.emit('text', ev.data);
      }
    };
  }

  _waitForIceGathering(pc, timeoutMs = 4500) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onState);
        pc.removeEventListener('icecandidate', onCand);
        resolve();
      };
      const onState = () => {
        if (pc.iceGatheringState === 'complete') finish();
      };
      const onCand = (e) => {
        if (!e.candidate) finish();
      };
      const timer = setTimeout(() => {
        logger.warn('rtc', `ICE gathering timed out after ${timeoutMs}ms — using gathered candidates`);
        finish();
      }, timeoutMs);
      pc.addEventListener('icegatheringstatechange', onState);
      pc.addEventListener('icecandidate', onCand);
    });
  }

  async createOfferInvite() {
    this.disconnect(false);
    const cfg = this.getConfig();
    this._setState('gathering');
    const pc = this._createPeerConnection();
    const dc = pc.createDataChannel('fero', { ordered: true });
    this._wireDataChannel(dc);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await this._waitForIceGathering(pc, cfg.iceServers?.length ? 6000 : 3000);

    const localSdp = pc.localDescription?.sdp || '';
    const enc = await encodeSignal(
      { t: 'offer', n: cfg.deviceName, id: cfg.deviceId, sdp: localSdp },
      cfg.compressSignal !== false
    );
    const candidates = parseCandidatesFromSdp(localSdp);
    this.lastLocalSignal = { type: 'offer', ...enc, rawSdp: localSdp, candidates };
    this._setState('waiting');
    logger.proto('rtc', 'Offer invite ready', {
      method: enc.method,
      rawBytes: enc.rawLength,
      tokenChars: enc.encodedLength,
      candidates: candidates.length,
    });
    return this.lastLocalSignal;
  }

  async acceptOfferAndCreateAnswer(offerToken) {
    this.disconnect(false);
    const cfg = this.getConfig();
    const decoded = await decodeSignal(offerToken);
    if (decoded.t !== 'offer') {
      throw new Error('This code is a Reply (answer), not an Invite (offer).');
    }
    this.remotePeerName = decoded.n || 'Host Device';
    this.remotePeerId = decoded.id || '';
    this.lastRemoteSignal = {
      type: 'offer',
      rawSdp: decoded.sdp,
      candidates: parseCandidatesFromSdp(decoded.sdp),
    };

    this._setState('gathering');
    const pc = this._createPeerConnection();
    pc.ondatachannel = (ev) => {
      logger.proto('rtc', `Incoming DataChannel "${ev.channel.label}"`);
      this._wireDataChannel(ev.channel);
    };

    await pc.setRemoteDescription({ type: 'offer', sdp: decoded.sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await this._waitForIceGathering(pc, cfg.iceServers?.length ? 6000 : 3000);

    const localSdp = pc.localDescription?.sdp || '';
    const enc = await encodeSignal(
      { t: 'answer', n: cfg.deviceName, id: cfg.deviceId, sdp: localSdp },
      cfg.compressSignal !== false
    );
    const candidates = parseCandidatesFromSdp(localSdp);
    this.lastLocalSignal = { type: 'answer', ...enc, rawSdp: localSdp, candidates };
    this._setState('connecting');
    logger.proto('rtc', 'Answer reply ready', {
      peer: this.remotePeerName,
      method: enc.method,
      rawBytes: enc.rawLength,
      tokenChars: enc.encodedLength,
      candidates: candidates.length,
    });
    return { ...this.lastLocalSignal, peerName: this.remotePeerName };
  }

  async applyAnswer(answerToken) {
    if (!this.pc || this.mode !== 'webrtc') {
      throw new Error('Create an Invite first before applying a Reply code.');
    }
    const decoded = await decodeSignal(answerToken);
    if (decoded.t !== 'answer') {
      throw new Error('This code is an Invite (offer), not a Reply (answer).');
    }
    this.remotePeerName = decoded.n || 'Peer Device';
    this.remotePeerId = decoded.id || '';
    this.lastRemoteSignal = {
      type: 'answer',
      rawSdp: decoded.sdp,
      candidates: parseCandidatesFromSdp(decoded.sdp),
    };
    this._setState('connecting');
    await this.pc.setRemoteDescription({ type: 'answer', sdp: decoded.sdp });
    logger.proto('rtc', 'Applied remote answer SDP', {
      peer: this.remotePeerName,
      candidates: this.lastRemoteSignal.candidates.length,
    });
    return { peerName: this.remotePeerName };
  }

  /* Sending & Backpressure */
  sendBytes(uint8) {
    if (!this.isOpen) throw new Error('No active peer connection.');
    const data = uint8 instanceof Uint8Array ? uint8 : new Uint8Array(uint8);
    if (this.mode === 'broadcast') {
      // Transfer a clean slice copy so caller buffer reuse never corrupts cloned frames
      const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      this.linkBc.postMessage(copy);
      this.bytesSent += data.byteLength;
      return;
    }
    if (this.mode === 'webrtc' && this.dc) {
      this.dc.send(data);
      this.bytesSent += data.byteLength;
    }
  }

  async waitForDrain(maxBufferedBytes = 1048576) {
    if (this.mode !== 'webrtc' || !this.dc) return;
    if (this.dc.bufferedAmount <= maxBufferedBytes) return;
    this.dc.bufferedAmountLowThreshold = Math.max(65536, Math.floor(maxBufferedBytes / 2));

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearInterval(poll);
        clearTimeout(timer);
        this.dc?.removeEventListener('bufferedamountlow', finish);
        resolve();
      };
      this.dc.addEventListener('bufferedamountlow', finish);
      const poll = setInterval(() => {
        if (!this.dc || this.dc.readyState !== 'open' || this.dc.bufferedAmount <= maxBufferedBytes / 2) {
          finish();
        }
      }, 40);
      const timer = setTimeout(finish, 4000);
    });
  }

  _setState(nextState, errorMessage = null) {
    this.state = nextState;
    this.emit('state', { state: nextState, mode: this.mode, peerName: this.remotePeerName, error: errorMessage });
  }

  disconnect(notify = true) {
    if (this._statsTimer) {
      clearInterval(this._statsTimer);
      this._statsTimer = null;
    }
    if (this.linkBc) {
      if (notify) {
        try { this.linkBc.postMessage({ __ctrl: 'DISCONNECT' }); } catch { /* noop */ }
      }
      this.linkBc.close();
      this.linkBc = null;
    }
    if (this.dc) {
      this.dc.onopen = this.dc.onclose = this.dc.onmessage = this.dc.onerror = null;
      try { this.dc.close(); } catch { /* noop */ }
      this.dc = null;
    }
    if (this.pc) {
      this.pc.oniceconnectionstatechange = this.pc.onconnectionstatechange = this.pc.onsignalingstatechange = this.pc.ondatachannel = null;
      try { this.pc.close(); } catch { /* noop */ }
      this.pc = null;
    }
    const wasConnected = this.state === 'connected';
    this.mode = 'none';
    this.linkSessionId = null;
    this.remotePeerId = '';
    this.remotePeerName = '';
    this.stats.bufferedAmount = 0;
    this.stats.txBps = 0;
    this.stats.rxBps = 0;
    this.stats.connState = 'closed';
    this._setState('disconnected');
    if (wasConnected) {
      logger.info('app', 'Peer disconnected');
      this.emit('close', {});
    }
  }

  _startStatsLoop() {
    if (this._statsTimer) clearInterval(this._statsTimer);
    this._lastStatsSample = { ts: Date.now(), sent: this.bytesSent, recv: this.bytesRecv };
    this._statsTimer = setInterval(() => this._sampleStats(), 1000);
  }

  async _sampleStats() {
    const now = Date.now();
    const dt = Math.max(0.2, (now - this._lastStatsSample.ts) / 1000);
    const txBps = (this.bytesSent - this._lastStatsSample.sent) / dt;
    const rxBps = (this.bytesRecv - this._lastStatsSample.recv) / dt;
    this._lastStatsSample = { ts: now, sent: this.bytesSent, recv: this.bytesRecv };

    this.stats.txBps = Math.max(0, txBps);
    this.stats.rxBps = Math.max(0, rxBps);
    this.stats.bufferedAmount = this.bufferedAmount;
    this.stats.history.push({ ts: now, txBps: this.stats.txBps, rxBps: this.stats.rxBps });
    if (this.stats.history.length > 60) this.stats.history.shift();

    if (this.mode === 'webrtc' && this.pc) {
      try {
        const report = await this.pc.getStats();
        let selectedPair = null;
        const locals = new Map();
        const remotes = new Map();
        report.forEach((stat) => {
          if (stat.type === 'local-candidate') locals.set(stat.id, stat);
          if (stat.type === 'remote-candidate') remotes.set(stat.id, stat);
          if (stat.type === 'candidate-pair' && (stat.selected || (stat.state === 'succeeded' && stat.nominated))) {
            selectedPair = stat;
          }
        });
        if (selectedPair) {
          this.stats.rttMs = typeof selectedPair.currentRoundTripTime === 'number'
            ? +(selectedPair.currentRoundTripTime * 1000).toFixed(1)
            : this.stats.rttMs;
          const lc = locals.get(selectedPair.localCandidateId);
          const rc = remotes.get(selectedPair.remoteCandidateId);
          if (lc) {
            this.stats.localType = lc.candidateType || '—';
            this.stats.protocol = (lc.protocol || '—').toUpperCase();
            this.stats.localAddr = lc.address ? `${lc.address}:${lc.port}` : (lc.ip ? `${lc.ip}:${lc.port}` : '—');
          }
          if (rc) {
            this.stats.remoteType = rc.candidateType || '—';
            this.stats.remoteAddr = rc.address ? `${rc.address}:${rc.port}` : (rc.ip ? `${rc.ip}:${rc.port}` : '—');
          }
        }
        this.stats.maxMessageSize = this.pc.sctp?.maxMessageSize || this.stats.maxMessageSize;
      } catch { /* noop */ }
    }

    this.emit('stats', this.getStatsSnapshot());
  }

  getStatsSnapshot() {
    return {
      ...this.stats,
      mode: this.mode,
      state: this.state,
      bytesSent: this.bytesSent,
      bytesRecv: this.bytesRecv,
      peerName: this.remotePeerName,
      history: this.stats.history.slice(),
    };
  }
}
