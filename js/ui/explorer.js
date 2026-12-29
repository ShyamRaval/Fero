/* Fero File Explorer Pane Component (Shared by Local & Remote Panes) */
import {
  el, clearEl, formatBytes, formatDate, fileKind, splitPath,
} from '../utils.js';
import { icon, iconForKind } from './icons.js';

function sortEntries(entries, sortBy = 'name', sortDir = 'asc') {
  const mul = sortDir === 'desc' ? -1 : 1;
  return entries.slice().sort((a, b) => {
    // Folders always first
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (sortBy === 'size') return ((a.size || 0) - (b.size || 0)) * mul || a.name.localeCompare(b.name);
    if (sortBy === 'date') return ((a.lastModified || 0) - (b.lastModified || 0)) * mul || a.name.localeCompare(b.name);
    if (sortBy === 'type') {
      const ka = fileKind(a.name, a.mime, a.isDir);
      const kb = fileKind(b.name, b.mime, b.isDir);
      return ka.localeCompare(kb) * mul || a.name.localeCompare(b.name);
    }
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) * mul;
  });
}

export function renderExplorerBody(container, opts) {
  clearEl(container);
  const {
    paneType, // 'local' | 'remote'
    entries,
    loading,
    error,
    search,
    sortBy,
    sortDir,
    viewMode, // 'list' | 'grid'
    selected, // Set<string>
    canSend,
    canModify,
    isDisconnected,
    emptyState, // optional custom DOM node
    onOpen,
    onToggleSelect,
    onToggleSelectAll,
    onPrimaryTransfer, // send (local->remote) or pull (remote->local)
    onDownload,
    onRename,
    onDelete,
    onDragStartEntry,
  } = opts;

  if (isDisconnected && emptyState) {
    container.appendChild(emptyState);
    return;
  }

  if (loading) {
    container.appendChild(
      el('div', { class: 'empty-state' },
        el('div', { class: 'empty-icon-wrap' }, icon('refresh', 22)),
        el('p', null, 'Loading folder contents…')
      )
    );
    return;
  }

  if (error) {
    container.appendChild(
      el('div', { class: 'empty-state' },
        el('div', { class: 'empty-icon-wrap' }, icon('info', 22)),
        el('h3', null, 'Unable to read folder'),
        el('p', null, error)
      )
    );
    return;
  }

  const query = String(search || '').trim().toLowerCase();
  const filtered = query
    ? entries.filter((e) => e.name.toLowerCase().includes(query))
    : entries;
  const sorted = sortEntries(filtered, sortBy, sortDir);

  if (sorted.length === 0) {
    if (!query && emptyState) {
      container.appendChild(emptyState);
    } else {
      container.appendChild(
        el('div', { class: 'empty-state' },
          el('div', { class: 'empty-icon-wrap' }, icon(query ? 'search' : 'folder', 22)),
          el('h3', null, query ? 'No matching files' : 'This folder is empty'),
          el('p', null, query ? `Nothing matched "${search}".` : (
            paneType === 'local'
              ? 'Drop files or folders here, or use Add Files above.'
              : 'Drop files onto this pane to send them to the connected device.'
          ))
        )
      );
    }
    return;
  }

  const allSelected = sorted.length > 0 && sorted.every((e) => selected.has(e.path));

  if (viewMode === 'grid') {
    const grid = el('div', { class: 'file-grid', role: 'list' });
    for (const entry of sorted) {
      const kind = fileKind(entry.name, entry.mime, entry.isDir);
      const isSel = selected.has(entry.path);
      const card = el('div', {
        class: `grid-card${isSel ? ' selected' : ''}`,
        role: 'listitem',
        tabindex: '0',
        draggable: paneType === 'local' ? 'true' : 'false',
        title: entry.name,
        onClick: (ev) => {
          if (ev.target.closest('button') || ev.target.closest('input')) return;
          if (ev.metaKey || ev.ctrlKey) {
            onToggleSelect(entry.path);
          } else {
            onOpen(entry);
          }
        },
        onKeydown: (ev) => {
          if (ev.key === 'Enter') onOpen(entry);
        },
        onDragstart: (ev) => {
          if (paneType === 'local' && onDragStartEntry) onDragStartEntry(ev, entry);
        },
      },
        el('input', {
          type: 'checkbox',
          class: 'row-check grid-card-check',
          checked: isSel,
          'aria-label': `Select ${entry.name}`,
          onChange: () => onToggleSelect(entry.path),
        }),
        canSend && !entry.isDir ? el('button', {
          class: 'btn-icon grid-card-send',
          title: paneType === 'local' ? 'Send to peer' : 'Save to Vault',
          'aria-label': paneType === 'local' ? `Send ${entry.name}` : `Pull ${entry.name}`,
          onClick: () => onPrimaryTransfer(entry),
        }, icon(paneType === 'local' ? 'send' : 'pull', 14)) : null,
        el('div', { class: `file-icon kind-${kind}` }, icon(iconForKind(kind), 22)),
        el('div', { class: 'grid-card-name' }, entry.name),
        el('div', { class: 'grid-card-meta' }, entry.isDir ? 'Folder' : formatBytes(entry.size)),
      );
      grid.appendChild(card);
    }
    container.appendChild(grid);
    return;
  }

  // Crisp Table List View
  const table = el('table', { class: 'file-table', role: 'grid' });
  const thead = el('thead', null,
    el('tr', null,
      el('th', { class: 'col-check' },
        el('input', {
          type: 'checkbox',
          class: 'row-check',
          checked: allSelected,
          'aria-label': 'Select all items',
          onChange: () => onToggleSelectAll(sorted.map((e) => e.path), !allSelected),
        })
      ),
      el('th', { class: 'col-name' }, 'Name'),
      el('th', { class: 'col-size' }, 'Size'),
      el('th', { class: 'col-date' }, 'Modified'),
      el('th', { class: 'col-acts' }, '')
    )
  );
  const tbody = el('tbody');

  for (const entry of sorted) {
    const kind = fileKind(entry.name, entry.mime, entry.isDir);
    const isSel = selected.has(entry.path);
    const tr = el('tr', {
      class: `file-row${isSel ? ' selected' : ''}`,
      draggable: paneType === 'local' ? 'true' : 'false',
      onClick: (ev) => {
        if (ev.target.closest('button') || ev.target.closest('input')) return;
        if (ev.metaKey || ev.ctrlKey) {
          onToggleSelect(entry.path);
        } else {
          onOpen(entry);
        }
      },
      onDragstart: (ev) => {
        if (paneType === 'local' && onDragStartEntry) onDragStartEntry(ev, entry);
      },
    },
      el('td', { class: 'col-check' },
        el('input', {
          type: 'checkbox',
          class: 'row-check',
          checked: isSel,
          'aria-label': `Select ${entry.name}`,
          onChange: () => onToggleSelect(entry.path),
        })
      ),
      el('td', { class: 'col-name' },
        el('div', { class: 'file-name-cell' },
          el('div', { class: `file-icon kind-${kind}` }, icon(iconForKind(kind), 15)),
          el('span', { class: 'file-name-text', title: entry.name }, entry.name)
        )
      ),
      el('td', { class: 'col-size' }, entry.isDir ? '—' : formatBytes(entry.size)),
      el('td', { class: 'col-date' }, entry.lastModified ? formatDate(entry.lastModified) : '—'),
      el('td', { class: 'col-acts', style: { textAlign: 'right' } },
        el('div', { class: 'row-actions' },
          canSend ? el('button', {
            class: 'btn-icon',
            title: paneType === 'local' ? 'Send to peer' : 'Pull to Vault',
            'aria-label': paneType === 'local' ? `Send ${entry.name}` : `Pull ${entry.name}`,
            onClick: () => onPrimaryTransfer(entry),
          }, icon(paneType === 'local' ? 'send' : 'pull', 14)) : null,
          el('button', {
            class: 'btn-icon',
            title: entry.isDir ? 'Download as ZIP' : 'Download',
            'aria-label': `Download ${entry.name}`,
            onClick: () => onDownload(entry),
          }, icon('download', 14)),
          canModify ? el('button', {
            class: 'btn-icon',
            title: 'Rename',
            'aria-label': `Rename ${entry.name}`,
            onClick: () => onRename(entry),
          }, icon('edit', 13)) : null,
          canModify ? el('button', {
            class: 'btn-icon danger',
            title: 'Delete',
            'aria-label': `Delete ${entry.name}`,
            onClick: () => onDelete(entry),
          }, icon('trash', 13)) : null,
        )
      )
    );
    tbody.appendChild(tr);
  }

  table.appendChild(thead);
  table.appendChild(tbody);
  container.appendChild(table);
}

export function renderBreadcrumbs(container, rootLabel, currentPath, onNavigate) {
  clearEl(container);
  const parts = splitPath(currentPath);
  const rootBtn = el('button', {
    class: `crumb-btn${parts.length === 0 ? ' current' : ''}`,
    onClick: () => onNavigate('/'),
  }, rootLabel);
  container.appendChild(rootBtn);

  let acc = '';
  parts.forEach((seg, idx) => {
    acc += '/' + seg;
    const target = acc;
    container.appendChild(el('span', { class: 'crumb-sep', 'aria-hidden': 'true' }, '/'));
    container.appendChild(
      el('button', {
        class: `crumb-btn${idx === parts.length - 1 ? ' current' : ''}`,
        onClick: () => onNavigate(target),
      }, seg)
    );
  });
}
