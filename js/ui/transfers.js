/* Fero Transfers Drawer — Streaming HTTP Progress + SHA-256 Verification */
import { el, clearEl, formatBytes, formatSpeed, formatDuration } from '../utils.js';
import { icon } from './icons.js';

export function renderTransfersList(container, transfers, handlers = {}) {
  clearEl(container);
  if (!transfers || transfers.length === 0) {
    container.appendChild(
      el('div', { class: 'radar-empty', style: { minHeight: '220px' } },
        icon('swap', 24),
        el('strong', { style: { color: 'var(--text-primary)' } }, 'No transfers yet'),
        el('span', { class: 'hint' }, 'Files you send or receive over Wi-Fi appear here with live speed and checksums.')
      )
    );
    return;
  }

  const list = el('div', { class: 'transfer-list' });
  for (const t of transfers) {
    const size = Number(t.size) || 0;
    const xfer = Number(t.transferred) || 0;
    const pct = size > 0 ? Math.min(100, Math.round((xfer / size) * 100)) : (t.status === 'done' ? 100 : 0);
    const fillCls = t.status === 'done' ? 'done' : (t.status === 'failed' ? 'error' : '');
    const etaSec = t.status === 'active' && t.speedBps > 0 && size > xfer ? (size - xfer) / t.speedBps : null;

    const statusBadge =
      t.status === 'done'
        ? el('span', { class: 'badge ok' }, t.sha256 ? icon('shield', 11) : icon('check', 11), t.sha256 ? 'Verified' : 'Done')
        : t.status === 'active' ? el('span', { class: 'badge' }, `${pct}%`)
        : el('span', { class: 'badge danger' }, 'Failed');

    list.appendChild(
      el('div', { class: 'transfer-card' },
        el('div', { class: 'transfer-top' },
          el('span', { class: 'transfer-dir' }, t.dir === 'up' ? '↑' : '↓'),
          el('span', { class: 'transfer-name', title: t.name }, t.name),
          t.peerName ? el('span', { class: 'transfer-peer-badge', title: t.peerName }, t.peerName) : null,
          statusBadge
        ),
        el('div', { class: 'progress-track' },
          el('div', { class: `progress-fill ${fillCls}`, style: { width: `${pct}%` } })
        ),
        el('div', { class: 'transfer-meta' },
          el('span', null, `${formatBytes(xfer)}${size ? ` / ${formatBytes(size)}` : ''}`),
          el('span', null,
            t.status === 'active' && t.speedBps > 0
              ? `${formatSpeed(t.speedBps)}${etaSec !== null ? ` · ETA ${formatDuration(etaSec)}` : ''}`
              : t.status === 'done' && t.speedBps > 0
                ? formatSpeed(t.speedBps)
                : (t.error || '')
          )
        ),
        (t.status === 'done' && t.dir === 'down' && handlers.onOpenFolder) ? el('div', { class: 'transfer-actions' },
          el('button', {
            class: 'btn btn-ghost btn-sm',
            onClick: () => handlers.onOpenFolder(t),
          }, icon('folder', 12), 'Open folder')
        ) : null
      )
    );
  }
  container.appendChild(list);
}
