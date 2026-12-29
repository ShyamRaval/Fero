/* Fero v2.0.0 Native Developer Mode Console (hidden behind 7-tap unlock in Settings -> About) */
import { el, clearEl, formatTimeMs, copyText, downloadBlob } from '../utils.js';
import { logger } from '../logger.js';
import { icon } from './icons.js';

export class DevToolsPanel {
  constructor(mountEl, { appVersion = '2.0.0', getSnapshot, onScanNow, onClose, onLock, onToast }) {
    this.mountEl = mountEl;
    this.appVersion = appVersion;
    this.getSnapshot = getSnapshot;
    this.onScanNow = onScanNow;
    this.onClose = onClose;
    this.onLock = onLock;
    this.onToast = onToast;
    this.activeTab = 'logs';
    this.isOpen = false;
    this._built = false;
    this._unsub = null;
  }

  open() {
    this.isOpen = true;
    this.mountEl.classList.remove('hidden');
    if (!this._built) this._build();
    this._renderTab();
  }

  close() {
    this.isOpen = false;
    this.mountEl.classList.add('hidden');
  }

  _build() {
    this._built = true;
    clearEl(this.mountEl);
    this.tabBtns = {};
    const makeTab = (id, label) => {
      const btn = el('button', {
        class: `devtools-tab${this.activeTab === id ? ' active' : ''}`,
        onClick: () => {
          this.activeTab = id;
          Object.entries(this.tabBtns).forEach(([k, b]) => b.classList.toggle('active', k === id));
          this._renderTab();
        },
      }, label);
      this.tabBtns[id] = btn;
      return btn;
    };

    this.bodyEl = el('div', { class: 'devtools-body' });
    this.mountEl.appendChild(
      el('div', { class: 'devtools-header' },
        el('div', { class: 'devtools-tabs' },
          makeTab('logs', 'Logs'),
          makeTab('lan', 'LAN Engine'),
          makeTab('caps', 'Runtime')
        ),
        el('div', { class: 'row-inline' },
          el('button', {
            class: 'btn btn-ghost btn-sm',
            onClick: () => this._exportReport(),
          }, icon('download', 13), 'Report'),
          el('button', {
            class: 'btn btn-ghost btn-sm',
            onClick: () => this.onLock?.(),
          }, 'Hide'),
          el('button', {
            class: 'btn-icon',
            'aria-label': 'Close Developer Mode',
            onClick: () => this.onClose?.(),
          }, icon('x', 15))
        )
      )
    );
    this.mountEl.appendChild(this.bodyEl);

    this._unsub = logger.subscribe(() => {
      if (this.isOpen && this.activeTab === 'logs') this._renderLogs();
    });
  }

  _renderTab() {
    if (this.activeTab === 'logs') this._renderLogs();
    else if (this.activeTab === 'lan') this._renderLan();
    else this._renderRuntime();
  }

  _renderLogs() {
    clearEl(this.bodyEl);
    const stream = el('div', { class: 'log-stream', role: 'log' });
    for (const e of logger.snapshot().slice(-200)) {
      stream.appendChild(
        el('div', { class: `log-row lvl-${e.level}` },
          el('span', { class: 'log-ts' }, formatTimeMs(e.ts)),
          el('span', { class: 'log-lvl' }, e.level),
          el('span', { class: 'log-cat' }, e.category),
          el('span', { class: 'log-msg' }, e.message)
        )
      );
    }
    this.bodyEl.appendChild(
      el('div', { class: 'log-controls' },
        el('span', { class: 'hint' }, `Fero v${this.appVersion} diagnostic log`),
        el('div', { class: 'row-inline' },
          el('button', {
            class: 'btn btn-ghost btn-sm',
            onClick: async () => { await copyText(logger.toJsonl()); this.onToast?.('Logs copied', 'ok'); },
          }, 'Copy JSONL'),
          el('button', { class: 'btn btn-ghost btn-sm', onClick: () => logger.clear() }, 'Clear')
        )
      )
    );
    this.bodyEl.appendChild(stream);
    stream.scrollTop = stream.scrollHeight;
  }

  _renderLan() {
    clearEl(this.bodyEl);
    const snap = this.getSnapshot?.() || {};
    const cell = (k, v) => el('div', { class: 'stat-cell' }, el('span', { class: 'stat-k' }, k), el('span', { class: 'stat-v' }, String(v ?? '—')));
    this.bodyEl.appendChild(
      el('div', { class: 'stat-strip' },
        cell('LAN IP', snap.lanInfo?.ip),
        cell('HTTP Port', snap.lanInfo?.port),
        cell('mDNS Peers', snap.mdnsCount),
        cell('Subnet Scan Peers', snap.scanCount),
        cell('Connected Native', snap.connectedCount),
        cell('Browser Guests', snap.guestCount)
      )
    );
    this.bodyEl.appendChild(
      el('div', { class: 'row-inline' },
        el('button', { class: 'btn btn-secondary btn-sm', onClick: () => this.onScanNow?.() }, 'Run /24 Subnet Sweep'),
        snap.lanInfo?.lanUrl ? el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: async () => { await copyText(snap.lanInfo.lanUrl); this.onToast?.('Copied LAN URL', 'ok'); },
        }, 'Copy LAN URL') : null
      )
    );
  }

  _renderRuntime() {
    clearEl(this.bodyEl);
    const rows = [
      ['Tauri Global API (`__TAURI__`)', Boolean(window.__TAURI__?.core?.invoke)],
      ['Tauri Event Bus (`listen`)', Boolean(window.__TAURI__?.event?.listen)],
      ['Clipboard API', Boolean(navigator.clipboard?.writeText)],
      ['EventSource (SSE)', typeof EventSource !== 'undefined'],
      ['XMLHttpRequest Upload Progress', typeof XMLHttpRequest !== 'undefined'],
    ];
    this.bodyEl.appendChild(
      el('table', { class: 'dev-table' },
        el('thead', null, el('tr', null, el('th', null, 'Capability'), el('th', null, 'Status'))),
        el('tbody', null, rows.map(([k, ok]) => el('tr', null,
          el('td', { style: { fontFamily: 'var(--font-sans)' } }, k),
          el('td', null, el('span', { class: `badge ${ok ? 'ok' : 'warn'}` }, ok ? 'Ready' : 'Fallback'))
        )))
      )
    );
  }

  _exportReport() {
    const report = {
      generatedAt: new Date().toISOString(),
      app: `Fero ${this.appVersion}`,
      userAgent: navigator.userAgent,
      snapshot: this.getSnapshot?.() || {},
      logs: logger.snapshot().slice(-200),
    };
    downloadBlob(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }), `fero-diag-${Date.now()}.json`);
    this.onToast?.('Report exported', 'ok');
  }
}
