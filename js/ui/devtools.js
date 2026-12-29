/* Fero Developer Mode Console — Logs, Transport Stats, Tuning, Storage/PWA, Capabilities */
import {
  el, clearEl, formatBytes, formatSpeed, formatTimeMs, copyText, downloadBlob,
} from '../utils.js';
import { logger } from '../logger.js';
import { icon } from './icons.js';

export class DevToolsPanel {
  constructor(mountEl, { peerManager, vault, getSettings, updateTuning, onClose, onLock, onVaultChanged, onToast, appVersion = '1.3.0' }) {
    this.mountEl = mountEl;
    this.peerManager = peerManager;
    this.vault = vault;
    this.getSettings = getSettings;
    this.updateTuning = updateTuning;
    this.onClose = onClose;
    this.onLock = onLock;
    this.onVaultChanged = onVaultChanged;
    this.onToast = onToast;
    this.appVersion = appVersion;

    this.activeTab = 'logs'; // logs | transport | tuning | storage | caps
    this.selectedPeerKey = null;
    this.levelFilter = 'all';
    this.searchQuery = '';
    this.autoScroll = true;
    this.isOpen = false;
    this._unsubs = [];
    this._built = false;
  }

  _getInspectedSession() {
    if (this.selectedPeerKey) {
      const s = this.peerManager.getSession(this.selectedPeerKey);
      if (s) return s;
    }
    const active = this.peerManager.getActiveSession();
    if (active) {
      this.selectedPeerKey = active.key;
      return active;
    }
    const all = this.peerManager.getAllSessions();
    return all[0] || null;
  }

  _renderPeerSelector(onPick) {
    const sessions = this.peerManager.getAllSessions().filter((s) => s.transport.isOpen || s.transport.lastLocalSignal);
    if (sessions.length === 0) return null;
    const current = this._getInspectedSession();
    const sel = el('select', {
      class: 'select',
      style: { width: 'auto', minWidth: '170px', padding: '4px 8px', fontSize: 'var(--text-xs)' },
      onChange: (e) => {
        this.selectedPeerKey = e.target.value;
        onPick?.();
      },
    }, sessions.map((s) => {
      const label = `${s.remoteInfo?.deviceName || s.peerName || 'Peer'} (${s.transport.isOpen ? s.transport.mode : s.transport.state})`;
      return el('option', { value: s.key, selected: current?.key === s.key }, label);
    }));
    return el('div', { class: 'row-inline', style: { gap: '8px' } },
      el('span', { class: 'field-label' }, 'Inspect peer:'),
      sel
    );
  }

  open() {
    this.isOpen = true;
    this.mountEl.classList.remove('hidden');
    if (!this._built) this._build();
    this._renderActiveTab();
  }

  close() {
    this.isOpen = false;
    this.mountEl.classList.add('hidden');
  }

  destroy() {
    this._unsubs.forEach((u) => u());
    this._unsubs = [];
  }

  _build() {
    this._built = true;
    clearEl(this.mountEl);

    const handle = el('div', { class: 'devtools-resize-handle', title: 'Drag to resize console' });
    this._wireResize(handle);

    this.tabBtns = {};
    const makeTab = (id, label) => {
      const btn = el('button', {
        class: `devtools-tab${this.activeTab === id ? ' active' : ''}`,
        onClick: () => {
          this.activeTab = id;
          Object.entries(this.tabBtns).forEach(([k, b]) => b.classList.toggle('active', k === id));
          this._renderActiveTab();
        },
      }, label);
      this.tabBtns[id] = btn;
      return btn;
    };

    const header = el('div', { class: 'devtools-header' },
      el('div', { class: 'devtools-tabs' },
        makeTab('logs', 'Logs'),
        makeTab('transport', 'Transport & SDP'),
        makeTab('tuning', 'Tuning & Bench'),
        makeTab('storage', 'Storage & PWA'),
        makeTab('caps', 'Capabilities')
      ),
      el('div', { class: 'row-inline' },
        el('button', {
          class: 'btn btn-ghost btn-sm',
          title: 'Export sanitized diagnostics JSON',
          onClick: () => this._exportDiagnostics(),
        }, icon('download', 13), 'Report'),
        this.onLock ? el('button', {
          class: 'btn btn-ghost btn-sm',
          title: 'Lock and hide Developer Mode (restores Offline/LAN-only)',
          onClick: () => this.onLock(),
        }, 'Hide') : null,
        el('button', {
          class: 'btn-icon',
          'aria-label': 'Close Developer Mode',
          onClick: () => this.onClose(),
        }, icon('x', 15))
      )
    );

    this.bodyEl = el('div', { class: 'devtools-body' });
    this.mountEl.appendChild(handle);
    this.mountEl.appendChild(header);
    this.mountEl.appendChild(this.bodyEl);

    this._unsubs.push(
      logger.subscribe((entry) => {
        if (!this.isOpen || this.activeTab !== 'logs') return;
        if (entry.cleared) {
          this._renderLogs();
        } else {
          this._appendLogRow(entry);
        }
      })
    );
    this._unsubs.push(
      this.peerManager.on('stats', ({ sessionKey, snap }) => {
        if (!this.isOpen || this.activeTab !== 'transport') return;
        const cur = this._getInspectedSession();
        if (cur && cur.key === sessionKey) this._updateTransportValues(snap);
      })
    );
    this._unsubs.push(
      this.peerManager.on('peers', () => {
        if (!this.isOpen) return;
        if (this.activeTab === 'transport') this._renderTransport();
        else if (this.activeTab === 'tuning') this._renderTuning();
      })
    );
  }

  _wireResize(handle) {
    let startY = 0;
    let startH = 0;
    const onMove = (ev) => {
      const y = ev.touches ? ev.touches[0].clientY : ev.clientY;
      const next = Math.max(150, Math.min(window.innerHeight * 0.65, startH + (startY - y)));
      this.mountEl.style.flex = `0 0 ${next}px`;
    };
    const onUp = () => {
      handle.classList.remove('dragging');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('touchend', onUp);
    };
    const onDown = (ev) => {
      startY = ev.touches ? ev.touches[0].clientY : ev.clientY;
      startH = this.mountEl.getBoundingClientRect().height;
      handle.classList.add('dragging');
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      window.addEventListener('touchmove', onMove, { passive: true });
      window.addEventListener('touchend', onUp);
    };
    handle.addEventListener('mousedown', onDown);
    handle.addEventListener('touchstart', onDown, { passive: true });
  }

  _renderActiveTab() {
    if (!this.bodyEl) return;
    if (this.activeTab === 'logs') this._renderLogs();
    else if (this.activeTab === 'transport') this._renderTransport();
    else if (this.activeTab === 'tuning') this._renderTuning();
    else if (this.activeTab === 'storage') this._renderStorage();
    else this._renderCapabilities();
  }

  /* TAB 1: LOGS */
  _renderLogs() {
    clearEl(this.bodyEl);
    const levels = ['all', 'info', 'proto', 'storage', 'warn', 'error'];
    const chips = el('div', { class: 'filter-chips' });
    for (const lv of levels) {
      chips.appendChild(
        el('button', {
          class: `chip-btn${this.levelFilter === lv ? ' active' : ''}`,
          onClick: () => { this.levelFilter = lv; this._renderLogs(); },
        }, lv.toUpperCase())
      );
    }

    const searchInput = el('input', {
      type: 'search',
      class: 'pane-search',
      style: { width: '160px' },
      placeholder: 'Filter logs…',
      value: this.searchQuery,
      onInput: (ev) => { this.searchQuery = ev.target.value; this._populateLogStream(); },
    });

    const controls = el('div', { class: 'log-controls' },
      chips,
      el('div', { class: 'row-inline' },
        searchInput,
        el('button', {
          class: `chip-btn${this.autoScroll ? ' active' : ''}`,
          onClick: (ev) => {
            this.autoScroll = !this.autoScroll;
            ev.currentTarget.classList.toggle('active', this.autoScroll);
          },
        }, 'Auto-scroll'),
        el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: async () => {
            await copyText(logger.toJsonl());
            this.onToast('Logs copied as JSONL', 'ok');
          },
        }, 'Copy'),
        el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: () => logger.clear(),
        }, 'Clear')
      )
    );

    this.logStreamEl = el('div', { class: 'log-stream', role: 'log' });
    this.bodyEl.appendChild(controls);
    this.bodyEl.appendChild(this.logStreamEl);
    this._populateLogStream();
  }

  _matchesFilter(entry) {
    if (this.levelFilter !== 'all' && entry.level !== this.levelFilter) return false;
    const q = this.searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      entry.message.toLowerCase().includes(q) ||
      entry.category.toLowerCase().includes(q) ||
      (entry.detail && JSON.stringify(entry.detail).toLowerCase().includes(q))
    );
  }

  _makeLogRow(entry) {
    const row = el('div', { class: `log-row lvl-${entry.level}` },
      el('span', { class: 'log-ts' }, formatTimeMs(entry.ts)),
      el('span', { class: 'log-lvl' }, entry.level),
      el('span', { class: 'log-cat' }, entry.category),
      el('span', { class: 'log-msg' }, entry.message),
      entry.detail !== null ? el('div', { class: 'log-detail' },
        typeof entry.detail === 'string' ? entry.detail : JSON.stringify(entry.detail)
      ) : null
    );
    return row;
  }

  _populateLogStream() {
    if (!this.logStreamEl) return;
    clearEl(this.logStreamEl);
    const items = logger.snapshot().filter((e) => this._matchesFilter(e)).slice(-300);
    for (const e of items) this.logStreamEl.appendChild(this._makeLogRow(e));
    if (this.autoScroll) this.logStreamEl.scrollTop = this.logStreamEl.scrollHeight;
  }

  _appendLogRow(entry) {
    if (!this.logStreamEl || !this._matchesFilter(entry)) return;
    this.logStreamEl.appendChild(this._makeLogRow(entry));
    while (this.logStreamEl.children.length > 350) this.logStreamEl.firstChild.remove();
    if (this.autoScroll) this.logStreamEl.scrollTop = this.logStreamEl.scrollHeight;
  }

  /* TAB 2: TRANSPORT & SDP */
  _renderTransport() {
    clearEl(this.bodyEl);
    const selector = this._renderPeerSelector(() => this._renderTransport());
    if (selector) this.bodyEl.appendChild(selector);

    const session = this._getInspectedSession();
    if (!session) {
      this._statEls = null;
      this.sparkCanvas = null;
      this.bodyEl.appendChild(el('p', { class: 'hint', style: { margin: 0 } }, 'No active or pending peer connections. Open Connect to inspect WebRTC candidates, latency, and throughput.'));
      return;
    }
    const snap = session.transport.getStatsSnapshot();

    this._statEls = {
      mode: el('span', { class: 'stat-v' }),
      rtt: el('span', { class: 'stat-v' }),
      tx: el('span', { class: 'stat-v' }),
      rx: el('span', { class: 'stat-v' }),
      buf: el('span', { class: 'stat-v' }),
      pair: el('span', { class: 'stat-v' }),
      maxMsg: el('span', { class: 'stat-v' }),
      totals: el('span', { class: 'stat-v' }),
    };

    const makeCell = (k, node) => el('div', { class: 'stat-cell' }, el('span', { class: 'stat-k' }, k), node);
    this.bodyEl.appendChild(
      el('div', { class: 'stat-strip' },
        makeCell('Transport / ICE', this._statEls.mode),
        makeCell('RTT Latency', this._statEls.rtt),
        makeCell('TX Throughput', this._statEls.tx),
        makeCell('RX Throughput', this._statEls.rx),
        makeCell('Buffered Queue', this._statEls.buf),
        makeCell('Candidate Pair', this._statEls.pair),
        makeCell('SCTP Max Msg', this._statEls.maxMsg),
        makeCell('Total Sent / Recv', this._statEls.totals)
      )
    );

    this.sparkCanvas = el('canvas', { class: 'sparkline-canvas', width: 600, height: 58 });
    this.bodyEl.appendChild(
      el('div', { class: 'sparkline-box' },
        el('div', { class: 'row-between' },
          el('span', { class: 'stat-k' }, 'Live Throughput Sparkline (TX solid / RX dashed, 60s)'),
          el('button', {
            class: 'btn btn-secondary btn-sm',
            onClick: async () => {
              try {
                const res = await session.protocol.ping();
                this.onToast(`Peer Ping RTT: ${res.rttMs} ms`, 'ok');
                logger.proto('proto', `PING reply from "${res.deviceName}"`, res);
              } catch (err) {
                this.onToast(err.message, 'warn');
              }
            },
          }, 'Send PING')
        ),
        this.sparkCanvas
      )
    );

    // SDP Inspector
    const localSig = session.transport.lastLocalSignal;
    if (localSig) {
      const ratioPct = Math.round((1 - localSig.ratio) * 100);
      this.bodyEl.appendChild(
        el('div', { class: 'field' },
          el('div', { class: 'row-between' },
            el('span', { class: 'field-label' }, `Last Local Signal (${localSig.type}) — ${localSig.rawLength} B raw → ${localSig.encodedLength} chars (${localSig.method}, ${ratioPct >= 0 ? `-${ratioPct}%` : `+${-ratioPct}%`})`),
            el('button', {
              class: 'btn btn-ghost btn-sm',
              onClick: async () => { await copyText(localSig.rawSdp); this.onToast('Raw SDP copied', 'ok'); },
            }, 'Copy SDP')
          ),
          el('pre', { class: 'sdp-pre' }, localSig.rawSdp)
        )
      );

      if (localSig.candidates?.length) {
        const tbl = el('table', { class: 'dev-table' },
          el('thead', null, el('tr', null, el('th', null, 'Type'), el('th', null, 'Proto'), el('th', null, 'Address'), el('th', null, 'Port'))),
          el('tbody', null, localSig.candidates.map((c) => el('tr', null,
            el('td', null, c.type),
            el('td', null, c.protocol),
            el('td', null, c.address),
            el('td', null, c.port)
          )))
        );
        this.bodyEl.appendChild(tbl);
      }
    }

    this._updateTransportValues(snap);
  }

  _updateTransportValues(snap) {
    if (!this._statEls) return;
    this._statEls.mode.textContent = `${snap.mode} · ${snap.iceState}`;
    this._statEls.rtt.textContent = snap.rttMs !== null ? `${snap.rttMs} ms` : '—';
    this._statEls.tx.textContent = formatSpeed(snap.txBps);
    this._statEls.rx.textContent = formatSpeed(snap.rxBps);
    this._statEls.buf.textContent = formatBytes(snap.bufferedAmount);
    this._statEls.pair.textContent = `${snap.localType} ↔ ${snap.remoteType} (${snap.protocol})`;
    this._statEls.maxMsg.textContent = snap.maxMessageSize ? formatBytes(snap.maxMessageSize) : '—';
    this._statEls.totals.textContent = `${formatBytes(snap.bytesSent)} / ${formatBytes(snap.bytesRecv)}`;
    this._drawSparkline(snap.history || []);
  }

  _drawSparkline(history) {
    const canvas = this.sparkCanvas;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const max = Math.max(1024, ...history.map((p) => Math.max(p.txBps, p.rxBps)));
    const drawSeries = (key, color, dash = []) => {
      if (history.length < 2) return;
      ctx.save();
      ctx.beginPath();
      ctx.setLineDash(dash);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      history.forEach((pt, idx) => {
        const x = (idx / Math.max(1, history.length - 1)) * w;
        const y = h - 4 - (pt[key] / max) * (h - 10);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();
    };
    const isDark = document.documentElement.dataset.theme === 'dark';
    drawSeries('txBps', isDark ? '#fafafa' : '#0a0a0a');
    drawSeries('rxBps', isDark ? '#888888' : '#737373', [4, 3]);
  }

  /* TAB 3: TUNING & BENCHMARK */
  _renderTuning() {
    clearEl(this.bodyEl);
    const s = this.getSettings();
    const t = s.tuning;

    const makeSelect = (label, options, val, onChange) => {
      const sel = el('select', { class: 'select', style: { padding: '6px 8px', fontSize: 'var(--text-xs)' }, onChange: (e) => onChange(e.target.value) },
        options.map(([v, text]) => el('option', { value: v, selected: String(v) === String(val) }, text))
      );
      return el('div', { class: 'field' }, el('label', null, label), sel);
    };

    const grid = el('div', { class: 'tuning-grid' },
      makeSelect('Chunk Size', [
        [16384, '16 KB (Safest)'],
        [32768, '32 KB'],
        [65536, '64 KB (Default)'],
        [131072, '128 KB (Fast LAN)'],
        [262144, '256 KB (Desktop Chromium)'],
      ], t.chunkSize, (v) => this.updateTuning({ chunkSize: Number(v) })),
      makeSelect('Backpressure High-Water Mark', [
        [262144, '256 KB'],
        [524288, '512 KB'],
        [1048576, '1 MB (Default)'],
        [2097152, '2 MB'],
        [4194304, '4 MB'],
      ], t.highWaterMark, (v) => this.updateTuning({ highWaterMark: Number(v) })),
      makeSelect('Fault Injection: Delay / Chunk', [
        [0, '0 ms (Normal)'],
        [25, '25 ms'],
        [100, '100 ms'],
        [250, '250 ms'],
      ], t.faultDelayMs, (v) => this.updateTuning({ faultDelayMs: Number(v) })),
      makeSelect('Fault Injection: Drop Rate', [
        [0, '0% (Normal)'],
        [5, '5% simulated fail'],
        [20, '20% simulated fail'],
      ], t.faultDropPct, (v) => this.updateTuning({ faultDropPct: Number(v) })),
    );

    const toggles = el('div', { class: 'row-inline', style: { gap: '18px' } },
      el('label', { class: 'row-inline', style: { cursor: 'pointer', fontSize: 'var(--text-xs)' } },
        el('input', {
          type: 'checkbox',
          checked: t.verifyHash !== false,
          onChange: (e) => this.updateTuning({ verifyHash: e.target.checked }),
        }),
        'Verify SHA-256 checksum on transfer'
      ),
      el('label', { class: 'row-inline', style: { cursor: 'pointer', fontSize: 'var(--text-xs)' } },
        el('input', {
          type: 'checkbox',
          checked: s.compressSignal !== false,
          onChange: (e) => this.updateTuning({ compressSignal: e.target.checked }),
        }),
        'Compress pairing tokens (deflate-raw)'
      )
    );

    const stunArea = el('textarea', {
      class: 'textarea',
      style: { minHeight: '56px' },
      value: (s.customStunUrls || []).join('\n'),
      placeholder: 'stun:stun.l.google.com:19302',
    });

    const internetRow = el('div', { class: 'switch-row', style: { padding: '6px 10px', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', background: 'var(--bg-inset)' } },
      el('div', { class: 'switch-info' },
        el('span', { class: 'switch-title', style: { fontSize: 'var(--text-xs)' } }, 'Allow internet / cross-network pairing (STUN)'),
        el('span', { class: 'switch-desc' }, 'Off by default (strictly offline / local LAN only). Enable only when pairing across different networks.')
      ),
      el('label', { class: 'switch' },
        el('input', {
          type: 'checkbox',
          checked: Boolean(s.usePublicStun),
          onChange: (e) => {
            this.updateTuning({ usePublicStun: e.target.checked });
            this.onToast(e.target.checked ? 'Internet STUN enabled (Developer Mode)' : 'Offline / LAN only restored', 'info');
          },
        }),
        el('span', { class: 'switch-track' })
      )
    );

    const benchOut = el('span', { class: 'badge' }, 'Idle');
    const runBench = async (mb) => {
      const session = this._getInspectedSession();
      if (!session || !session.transport.isOpen) {
        benchOut.className = 'badge warn';
        benchOut.textContent = 'Connect a peer first';
        return;
      }
      try {
        benchOut.className = 'badge';
        benchOut.textContent = `Sending ${mb} MB…`;
        const res = await session.protocol.runBenchmark(mb * 1024 * 1024);
        benchOut.className = 'badge ok';
        benchOut.textContent = `${res.mbs} MB/s (${res.ms} ms RX)`;
      } catch (err) {
        benchOut.className = 'badge danger';
        benchOut.textContent = err.message;
      }
    };

    const peerSel = this._renderPeerSelector(() => this._renderTuning());
    if (peerSel) this.bodyEl.appendChild(peerSel);
    this.bodyEl.appendChild(internetRow);
    this.bodyEl.appendChild(grid);
    this.bodyEl.appendChild(toggles);
    this.bodyEl.appendChild(
      el('div', { class: 'field' },
        el('div', { class: 'row-between' },
          el('label', null, 'STUN Servers (one per line, used only when toggle above is ON)'),
          el('button', {
            class: 'btn btn-secondary btn-sm',
            onClick: () => {
              const list = stunArea.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
              this.updateTuning({ customStunUrls: list });
              this.onToast('STUN list saved', 'ok');
            },
          }, 'Save STUN')
        ),
        stunArea
      )
    );
    this.bodyEl.appendChild(
      el('div', { class: 'row-inline', style: { justifyContent: 'space-between', paddingTop: '4px', borderTop: '1px solid var(--border-subtle)' } },
        el('div', { class: 'row-inline' },
          el('span', { class: 'field-label' }, 'Throughput Benchmark (Memory only):'),
          el('button', { class: 'btn btn-secondary btn-sm', onClick: () => runBench(1) }, 'Run 1 MB'),
          el('button', { class: 'btn btn-secondary btn-sm', onClick: () => runBench(5) }, 'Run 5 MB'),
        ),
        benchOut
      )
    );
  }

  /* TAB 4: STORAGE & PWA */
  async _renderStorage() {
    clearEl(this.bodyEl);
    this.bodyEl.appendChild(el('span', { class: 'hint' }, 'Inspecting IndexedDB & Service Worker…'));

    const stats = await this.vault.getStats();
    let swInfo = { status: 'Not supported', scope: '—', cacheCount: 0, caches: [] };

    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) {
        swInfo.status = reg.active ? 'Active' : reg.installing ? 'Installing' : reg.waiting ? 'Waiting' : 'Registered';
        swInfo.scope = reg.scope;
      } else {
        swInfo.status = 'Not registered';
      }
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      for (const k of keys) {
        const c = await caches.open(k);
        const items = await c.keys();
        swInfo.caches.push({ name: k, entries: items.length });
      }
    }

    if (this.activeTab !== 'storage') return;
    clearEl(this.bodyEl);

    const quota = stats.estimate?.quota || 0;
    const usage = stats.estimate?.usage || 0;

    this.bodyEl.appendChild(
      el('div', { class: 'stat-strip' },
        el('div', { class: 'stat-cell' }, el('span', { class: 'stat-k' }, 'Vault Size'), el('span', { class: 'stat-v' }, formatBytes(stats.totalBytes))),
        el('div', { class: 'stat-cell' }, el('span', { class: 'stat-k' }, 'Files / Folders'), el('span', { class: 'stat-v' }, `${stats.fileCount} / ${stats.dirCount}`)),
        el('div', { class: 'stat-cell' }, el('span', { class: 'stat-k' }, 'Blobs / Chunks'), el('span', { class: 'stat-v' }, `${stats.blobRecords} / ${stats.chunkRecords}`)),
        el('div', { class: 'stat-cell' }, el('span', { class: 'stat-k' }, 'Browser Quota'), el('span', { class: 'stat-v' }, quota ? `${formatBytes(usage)} / ${formatBytes(quota)}` : 'Unknown')),
        el('div', { class: 'stat-cell' }, el('span', { class: 'stat-k' }, 'Service Worker'), el('span', { class: 'stat-v' }, swInfo.status)),
      )
    );

    if (swInfo.caches.length > 0) {
      this.bodyEl.appendChild(
        el('table', { class: 'dev-table' },
          el('thead', null, el('tr', null, el('th', null, 'Cache Storage Name'), el('th', null, 'Cached Assets'))),
          el('tbody', null, swInfo.caches.map((c) => el('tr', null, el('td', null, c.name), el('td', null, String(c.entries)))))
        )
      );
    }

    this.bodyEl.appendChild(
      el('div', { class: 'row-inline' },
        el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: async () => {
            const removed = await this.vault.purgeOrphans();
            this.onToast(`Purged ${removed} orphan records`, 'ok');
            this._renderStorage();
          },
        }, 'Purge Orphans'),
        el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: async () => {
            const reg = await navigator.serviceWorker?.getRegistration();
            if (reg) {
              await reg.update();
              this.onToast('Checked for SW update', 'info');
            }
            this._renderStorage();
          },
        }, 'Force SW Update'),
        el('button', {
          class: 'btn btn-danger-soft btn-sm',
          onClick: async () => {
            if ('caches' in window) {
              const keys = await caches.keys();
              await Promise.all(keys.map((k) => caches.delete(k)));
            }
            this.onToast('Cleared all offline caches', 'ok');
            this._renderStorage();
          },
        }, 'Clear Caches'),
        el('button', {
          class: 'btn btn-danger-soft btn-sm',
          onClick: async () => {
            if (!confirm('Delete ALL files inside your local Vault? This cannot be undone.')) return;
            await this.vault.clearAll();
            this.onVaultChanged();
            this.onToast('Vault emptied', 'ok');
            this._renderStorage();
          },
        }, 'Wipe Vault')
      )
    );
  }

  /* TAB 5: CAPABILITIES */
  _renderCapabilities() {
    clearEl(this.bodyEl);
    const rows = [
      ['Secure Context (HTTPS / localhost)', window.isSecureContext, 'Required for SW, FS Access, Camera & WebCrypto'],
      ['WebRTC DataChannel', typeof RTCPeerConnection !== 'undefined', 'Direct device-to-device transfer'],
      ['BroadcastChannel', typeof BroadcastChannel !== 'undefined', 'Instant same-device tab pairing'],
      ['File System Access API', typeof window.showDirectoryPicker === 'function', 'Fallback: <input webkitdirectory>'],
      ['IndexedDB Vault', typeof indexedDB !== 'undefined', 'Persistent cross-device file storage'],
      ['CompressionStream (deflate-raw)', typeof CompressionStream === 'function', 'Fallback: uncompressed FR0 tokens'],
      ['Web Crypto (SHA-256)', Boolean(window.crypto?.subtle), 'Fallback: pure-JS incremental SHA-256'],
      ['Service Worker / PWA', 'serviceWorker' in navigator, 'Offline app shell & share_target'],
      ['BarcodeDetector (QR Camera)', typeof window.BarcodeDetector !== 'undefined', 'Fallback: paste code / URL / .fero'],
      ['Web Share API (OS Sheet)', typeof navigator.share === 'function', 'Fallback: Copy Code / Download'],
      ['Storage Manager Estimate', Boolean(navigator.storage?.estimate), 'Quota inspection in Dev Mode'],
      ['Origin Private File System (OPFS)', Boolean(navigator.storage?.getDirectory), 'Available for advanced browser storage'],
    ];

    const tbl = el('table', { class: 'dev-table' },
      el('thead', null, el('tr', null, el('th', null, 'Browser API'), el('th', null, 'Status'), el('th', null, 'Notes / Fallback'))),
      el('tbody', null, rows.map(([name, ok, note]) => el('tr', null,
        el('td', { style: { fontFamily: 'var(--font-sans)', fontWeight: 550 } }, name),
        el('td', null, el('span', { class: `badge ${ok ? 'ok' : 'warn'}` }, ok ? 'Supported' : 'Fallback')),
        el('td', { style: { fontFamily: 'var(--font-sans)', color: 'var(--text-secondary)' } }, note)
      )))
    );
    this.bodyEl.appendChild(tbl);
  }

  async _exportDiagnostics() {
    const stats = await this.vault.getStats().catch(() => null);
    const sessions = this.peerManager.getAllSessions().map((s) => ({
      key: s.key,
      peerName: s.remoteInfo?.deviceName || s.peerName || 'Peer',
      stats: s.transport.getStatsSnapshot(),
    }));
    const report = {
      generatedAt: new Date().toISOString(),
      app: `Fero ${this.appVersion}`,
      userAgent: navigator.userAgent,
      secureContext: window.isSecureContext,
      capabilities: {
        webrtc: typeof RTCPeerConnection !== 'undefined',
        broadcastChannel: typeof BroadcastChannel !== 'undefined',
        fsAccess: typeof window.showDirectoryPicker === 'function',
        compressionStream: typeof CompressionStream === 'function',
        webCryptoSubtle: Boolean(window.crypto?.subtle),
        barcodeDetector: typeof window.BarcodeDetector !== 'undefined',
        serviceWorker: 'serviceWorker' in navigator,
      },
      peers: sessions,
      vault: stats,
      recentLogs: logger.snapshot().slice(-200),
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    downloadBlob(blob, `fero-diagnostics-${Date.now()}.json`);
    this.onToast('Diagnostics report exported', 'ok');
  }
}
