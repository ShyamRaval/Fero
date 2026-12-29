/* Fero Quick Look File Preview Modal (Safe Rendering + Hex Peek + SHA-256) */
import {
  el, clearEl, formatBytes, formatDate, fileKind, isTextLike, extOf,
  sha256Hex, copyText, hexDump, parseCsvPreview, downloadBlob,
} from '../utils.js';
import { icon } from './icons.js';

export async function openPreviewModal({
  entry,
  origin, // 'local' | 'remote'
  getBlob, // () => Promise<Blob>
  getRemoteSlice, // optional () => Promise<{ stat, truncated, bytes }>
  canSend,
  devMode,
  onSendOrPull,
  onToast,
}) {
  let objectUrl = null;
  const close = () => {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
    backdrop.remove();
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (ev) => {
    if (ev.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKey);

  const stage = el('div', { class: 'preview-stage' },
    el('p', { class: 'hint', style: { padding: '20px' } }, 'Loading preview…')
  );
  const hashVal = el('span', { class: 'meta-val mono' }, entry.sha256 ? `${entry.sha256.slice(0, 16)}…` : 'Not computed');
  const metaTruncNote = el('span', { class: 'badge warn hidden' }, 'Preview slice');

  let loadedBlob = null;
  let loadedBytes = null;
  let computedHash = entry.sha256 || null;

  const verifyBtn = el('button', {
    class: 'btn btn-secondary btn-sm',
    onClick: async () => {
      try {
        verifyBtn.disabled = true;
        verifyBtn.textContent = 'Hashing…';
        let blob = loadedBlob;
        if (!blob && getBlob) blob = await getBlob();
        if (!blob) throw new Error('Pull file to Vault first to hash full content.');
        computedHash = await sha256Hex(blob);
        hashVal.textContent = computedHash;
        hashVal.title = computedHash;
        onToast('SHA-256 computed', 'ok');
      } catch (err) {
        onToast(err.message || 'Hash failed', 'error');
      } finally {
        verifyBtn.disabled = false;
        verifyBtn.textContent = 'Compute SHA-256';
      }
    },
  }, 'Compute SHA-256');

  const copyHashBtn = el('button', {
    class: 'btn btn-ghost btn-sm',
    onClick: async () => {
      if (!computedHash) return;
      await copyText(computedHash);
      onToast('SHA-256 copied', 'ok');
    },
  }, icon('copy', 13), 'Copy');

  const metaGrid = el('div', { class: 'meta-grid' },
    el('div', { class: 'meta-item' }, el('span', { class: 'meta-key' }, 'Size'), el('span', { class: 'meta-val num' }, `${formatBytes(entry.size)} (${entry.size.toLocaleString()} B)`)),
    el('div', { class: 'meta-item' }, el('span', { class: 'meta-key' }, 'MIME Type'), el('span', { class: 'meta-val mono' }, entry.mime || 'application/octet-stream')),
    el('div', { class: 'meta-item' }, el('span', { class: 'meta-key' }, 'Modified'), el('span', { class: 'meta-val' }, entry.lastModified ? formatDate(entry.lastModified) : '—')),
    el('div', { class: 'meta-item' }, el('span', { class: 'meta-key' }, 'Location'), el('span', { class: 'meta-val mono', title: entry.path }, `${origin === 'remote' ? 'Peer:' : 'Local:'}${entry.path}`)),
    el('div', { class: 'meta-item', style: { gridColumn: '1 / -1' } },
      el('span', { class: 'meta-key' }, 'SHA-256 Checksum'),
      el('div', { class: 'row-inline', style: { justifyContent: 'space-between' } },
        hashVal,
        el('div', { class: 'row-inline' }, copyHashBtn, origin === 'local' ? verifyBtn : null)
      )
    )
  );

  const hexToggleBtn = el('button', {
    class: 'btn btn-ghost btn-sm',
    onClick: () => {
      if (!loadedBytes) return;
      showHex = !showHex;
      renderStage();
      hexToggleBtn.textContent = showHex ? 'Standard View' : 'Hex Peek';
    },
  }, 'Hex Peek');

  const backdrop = el('div', {
    class: 'modal-backdrop',
    onClick: (ev) => { if (ev.target === backdrop) close(); },
  },
    el('div', { class: 'modal-dialog wide', role: 'dialog', 'aria-modal': 'true', 'aria-label': `Preview ${entry.name}` },
      el('div', { class: 'modal-header' },
        el('div', { class: 'row-inline', style: { minWidth: 0 } },
          el('h2', { class: 'modal-title' }, entry.name),
          metaTruncNote,
        ),
        el('button', { class: 'btn-icon', 'aria-label': 'Close preview', onClick: close }, icon('x', 18))
      ),
      el('div', { class: 'modal-body' },
        stage,
        metaGrid,
      ),
      el('div', { class: 'modal-footer', style: { justifyContent: 'space-between', flexWrap: 'wrap' } },
        el('div', { class: 'row-inline' },
          devMode ? hexToggleBtn : null,
        ),
        el('div', { class: 'row-inline' },
          canSend ? el('button', {
            class: 'btn btn-secondary btn-sm',
            onClick: () => { onSendOrPull(entry); close(); },
          }, icon(origin === 'local' ? 'send' : 'pull', 14), origin === 'local' ? 'Send to Peer' : 'Pull to Vault') : null,
          origin === 'local' ? el('button', {
            class: 'btn btn-primary btn-sm',
            onClick: async () => {
              const b = loadedBlob || (await getBlob());
              if (b) downloadBlob(b, entry.name);
            },
          }, icon('download', 14), 'Download') : null,
          el('button', { class: 'btn btn-ghost btn-sm', onClick: close }, 'Close')
        )
      )
    )
  );
  document.body.appendChild(backdrop);

  let showHex = false;
  let truncated = false;
  const kind = fileKind(entry.name, entry.mime, false);
  const ext = extOf(entry.name);

  function renderStage() {
    clearEl(stage);
    if (!loadedBytes && !loadedBlob) {
      stage.appendChild(el('p', { class: 'hint', style: { padding: '20px' } }, 'No preview data available.'));
      return;
    }

    if (showHex && loadedBytes) {
      stage.appendChild(el('pre', { class: 'preview-code' }, hexDump(loadedBytes, 2048)));
      return;
    }

    // Safe SVG rendering via Blob URL <img> only (never injected into DOM)
    if (kind === 'image' && (loadedBlob || loadedBytes)) {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      const b = loadedBlob || new Blob([loadedBytes], { type: entry.mime || 'image/png' });
      objectUrl = URL.createObjectURL(b);
      stage.appendChild(el('img', { src: objectUrl, alt: entry.name }));
      return;
    }

    if (kind === 'audio' && loadedBlob) {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = URL.createObjectURL(loadedBlob);
      stage.appendChild(el('audio', { src: objectUrl, controls: true, style: { margin: '28px 18px' } }));
      return;
    }

    if (kind === 'video' && loadedBlob) {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = URL.createObjectURL(loadedBlob);
      stage.appendChild(el('video', { src: objectUrl, controls: true, playsinline: true }));
      return;
    }

    if (ext === 'pdf' && loadedBlob && !truncated) {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = URL.createObjectURL(loadedBlob);
      stage.appendChild(el('iframe', { src: objectUrl, title: entry.name }));
      return;
    }

    if (ext === 'csv' && loadedBytes) {
      const txt = new TextDecoder('utf-8', { fatal: false }).decode(loadedBytes.subarray(0, 128 * 1024));
      const rows = parseCsvPreview(txt);
      if (rows.length > 0) {
        const tbl = el('table', { class: 'preview-csv' });
        const thead = el('thead', null, el('tr', null, rows[0].map((c) => el('th', null, c))));
        const tbody = el('tbody', null, rows.slice(1).map((r) => el('tr', null, r.map((c) => el('td', null, c)))));
        tbl.appendChild(thead);
        tbl.appendChild(tbody);
        stage.appendChild(el('div', { class: 'preview-csv-wrap' }, tbl));
        return;
      }
    }

    if (isTextLike(entry.name, entry.mime) && loadedBytes) {
      const txt = new TextDecoder('utf-8', { fatal: false }).decode(loadedBytes.subarray(0, 256 * 1024));
      let display = txt;
      if (ext === 'json' && !truncated) {
        try { display = JSON.stringify(JSON.parse(txt), null, 2); } catch { /* keep raw */ }
      }
      stage.appendChild(el('pre', { class: 'preview-code' }, display));
      return;
    }

    // Binary fallback
    if (loadedBytes && devMode) {
      stage.appendChild(el('pre', { class: 'preview-code' }, hexDump(loadedBytes, 512)));
    } else {
      stage.appendChild(
        el('div', { class: 'empty-state', style: { minHeight: '160px' } },
          el('div', { class: 'empty-icon-wrap' }, icon('file', 22)),
          el('p', null, truncated ? 'Pull this file to Vault to view or download the full file.' : 'No inline preview for this file type.')
        )
      );
    }
  }

  try {
    if (origin === 'local' && getBlob) {
      loadedBlob = await getBlob();
      if (loadedBlob) {
        const maxSlice = Math.min(loadedBlob.size, 512 * 1024);
        loadedBytes = new Uint8Array(await loadedBlob.slice(0, maxSlice).arrayBuffer());
        truncated = loadedBlob.size > maxSlice && isTextLike(entry.name, entry.mime);
      }
    } else if (origin === 'remote' && getRemoteSlice) {
      const maxSlice = kind === 'image' ? 2 * 1024 * 1024 : 512 * 1024;
      const res = await getRemoteSlice(maxSlice);
      loadedBytes = res.bytes;
      truncated = res.truncated;
      if (!truncated && (kind === 'image' || kind === 'audio' || kind === 'video' || ext === 'pdf')) {
        loadedBlob = new Blob([loadedBytes], { type: entry.mime || 'application/octet-stream' });
      }
      if (res.stat?.sha256) {
        computedHash = res.stat.sha256;
        hashVal.textContent = computedHash;
      }
    }
    if (truncated) metaTruncNote.classList.remove('hidden');
    renderStage();
  } catch (err) {
    clearEl(stage);
    stage.appendChild(
      el('div', { class: 'empty-state', style: { minHeight: '160px' } },
        el('p', null, err?.message || 'Failed to load preview.')
      )
    );
  }
}
