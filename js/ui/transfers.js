/* Fero Transfers Slide-over Drawer */
import { el, clearEl, formatBytes, formatSpeed, formatDuration } from '../utils.js';
import { icon } from './icons.js';

export function renderTransfersList(container, transfers, handlers) {
  clearEl(container);
  if (!transfers || transfers.length === 0) {
    container.appendChild(
      el('div', { class: 'empty-state', style: { minHeight: '220px' } },
        el('div', { class: 'empty-icon-wrap' }, icon('swap', 22)),
        el('h3', null, 'No transfers yet'),
        el('p', null, 'Send files to a connected peer or pull files from their shelf to track speed, progress, and checksum verification here.')
      )
    );
    return;
  }

  const list = el('div', { class: 'transfer-list' });
  for (const t of transfers) {
    const pct = t.size > 0 ? Math.min(100, Math.round((t.transferred / t.size) * 100)) : (t.status === 'done' ? 100 : 0);
    const fillCls =
      t.status === 'done' ? 'done' :
      t.status === 'failed' || t.status === 'canceled' ? 'error' :
      t.status === 'paused' ? 'paused' : '';

    const statusBadge =
      t.status === 'done'
        ? el('span', { class: 'badge ok' }, t.verified ? icon('shield', 11) : icon('check', 11), t.verified ? 'SHA-256 Verified' : 'Done')
        : t.status === 'active' ? el('span', { class: 'badge accent' }, `${pct}%`)
        : t.status === 'paused' ? el('span', { class: 'badge warn' }, 'Paused')
        : t.status === 'queued' ? el('span', { class: 'badge' }, 'Waiting')
        : el('span', { class: 'badge danger' }, t.status === 'canceled' ? 'Canceled' : 'Failed');

    const card = el('div', { class: 'transfer-card' },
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
        el('span', null, `${formatBytes(t.transferred)} / ${formatBytes(t.size)} · ${t.chunksDone}/${t.chunksTotal} chunks`),
        el('span', null,
          t.status === 'active' && t.speedBps > 0
            ? `${formatSpeed(t.speedBps)} · ETA ${formatDuration(t.etaSec)}`
            : t.error ? t.error : ''
        )
      ),
      el('div', { class: 'transfer-actions' },
        t.status === 'active' ? el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: () => handlers.onPause(t.peerKey, t.id),
        }, icon('pause', 12), 'Pause') : null,
        t.status === 'paused' ? el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: () => handlers.onResume(t.peerKey, t.id),
        }, icon('play', 12), 'Resume') : null,
        (t.status === 'active' || t.status === 'paused' || t.status === 'queued') ? el('button', {
          class: 'btn btn-danger-soft btn-sm',
          onClick: () => handlers.onCancel(t.peerKey, t.id),
        }, icon('x', 12), 'Cancel') : null,
        (t.status === 'done' && t.dir === 'down' && !t.saveAsDownload && t._vaultPath) ? el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: () => handlers.onLocate(t._vaultPath),
        }, icon('folder', 12), 'Show in Vault') : null
      )
    );
    list.appendChild(card);
  }
  container.appendChild(list);
}
