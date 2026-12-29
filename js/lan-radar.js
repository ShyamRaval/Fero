/* Fero LAN Hub Client — Auto-Discovery on Local Wi-Fi + Graceful Tab-Close Leave */
import { logger } from './logger.js';

export class LanHubClient {
  constructor() {
    this.active = false;
    this.lanUrl = '';
    this.isHost = false;
    this.deviceId = '';
    this.deviceName = '';
    this.peers = []; // [{ id, name, isHost }]
    this.es = null;
    this.onPeers = null;
    this.onSignal = null;
    this.onStatus = null;
    this._leaveBound = false;
  }

  /** Detect whether this page was served by lan-hub.py (no 404 probes on GitHub Pages!). */
  static isAvailable() {
    return Boolean(document.querySelector('meta[name="fero-lan-hub"]'));
  }

  static getInjectedLanUrl() {
    return document.querySelector('meta[name="fero-lan-url"]')?.getAttribute('content') || '';
  }

  start({ deviceId, deviceName, onPeers, onSignal, onStatus }) {
    if (!LanHubClient.isAvailable() || typeof EventSource === 'undefined') return false;
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.onPeers = onPeers;
    this.onSignal = onSignal;
    this.onStatus = onStatus;
    this.lanUrl = LanHubClient.getInjectedLanUrl();

    const qs = new URLSearchParams({ id: deviceId, name: deviceName });
    this.es = new EventSource(`./__fero/events?${qs.toString()}`);

    this.es.addEventListener('ready', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        this.active = true;
        this.isHost = Boolean(data.isHost);
        this.lanUrl = data.lanUrl || this.lanUrl;
        this.peers = (data.peers || []).filter((p) => p.id !== this.deviceId);
        this.onPeers?.(this.peers);
        this.onStatus?.({ active: true, lanUrl: this.lanUrl, isHost: this.isHost });
        logger.info('lan', `LAN Hub connected (${this.lanUrl})`, { isHost: this.isHost, peers: this.peers.length });
      } catch (err) {
        logger.warn('lan', 'Invalid ready payload', err);
      }
    });

    this.es.addEventListener('peers', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        this.peers = (data.peers || []).filter((p) => p.id !== this.deviceId);
        this.onPeers?.(this.peers);
      } catch { /* noop */ }
    });

    this.es.addEventListener('signal', (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        this.onSignal?.(msg);
      } catch (err) {
        logger.warn('lan', 'Invalid LAN signal payload', err);
      }
    });

    this.es.onerror = () => {
      if (this.active) {
        this.active = false;
        this.peers = [];
        this.onPeers?.([]);
        this.onStatus?.({ active: false, lanUrl: this.lanUrl, isHost: this.isHost });
        logger.warn('lan', 'LAN Hub stream disconnected (retrying…)');
      }
    };

    if (!this._leaveBound) {
      this._leaveBound = true;
      const sendLeave = (ev) => {
        // Ignore bfcache page hides where the page stays alive in memory?
        // Actually sendBeacon on !ev.persisted ensures hub closes right after tab closes!
        if (ev && ev.persisted) return;
        this.leave();
      };
      window.addEventListener('pagehide', sendLeave);
      window.addEventListener('beforeunload', sendLeave);
    }

    return true;
  }

  leave() {
    if (!this.deviceId) return;
    try {
      const blob = new Blob([JSON.stringify({ id: this.deviceId })], { type: 'application/json' });
      if (navigator.sendBeacon) {
        navigator.sendBeacon('./__fero/leave', blob);
      } else {
        fetch('./__fero/leave', { method: 'POST', body: blob, keepalive: true }).catch(() => {});
      }
    } catch { /* noop */ }
    if (this.es) {
      this.es.close();
      this.es = null;
    }
    this.active = false;
  }

  async rename(newName) {
    this.deviceName = newName;
    if (!this.active) return;
    try {
      await fetch('./__fero/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: this.deviceId, name: newName }),
      });
    } catch { /* noop */ }
  }

  async sendSignal(targetId, payload) {
    const res = await fetch('./__fero/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: this.deviceId,
        fromName: this.deviceName,
        to: targetId,
        payload,
      }),
    });
    if (!res.ok) throw new Error('That device is no longer reachable on the LAN hub.');
    return true;
  }

  async stopHub() {
    const res = await fetch('./__fero/shutdown', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not stop LAN Hub.');
    if (this.es) {
      this.es.close();
      this.es = null;
    }
    this.active = false;
    this.peers = [];
    this.onPeers?.([]);
    this.onStatus?.({ active: false, lanUrl: this.lanUrl, isHost: this.isHost });
    return data;
  }
}
