/* Fero Zero-Dependency ZIP Writer (STORE method, UTF-8 filenames, CRC-32) */
import { crc32 } from './utils.js';

const encoder = new TextEncoder();

function toDosTimeDate(ms = Date.now()) {
  const d = new Date(ms);
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Build a standard .zip Blob from [{ path: string, blob?: Blob, isDir?: boolean, lastModified?: number }]
 * Uses STORE (uncompressed) for maximum speed, low CPU, and battery efficiency across phones and desktops.
 */
export async function buildZipBlob(entries, onProgress = null) {
  const parts = [];
  const centralParts = [];
  let offset = 0;
  let centralSize = 0;
  let totalDone = 0;

  for (let idx = 0; idx < entries.length; idx++) {
    const entry = entries[idx];
    let relPath = String(entry.path || 'file').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!relPath) continue;
    const isDir = Boolean(entry.isDir);
    if (isDir && !relPath.endsWith('/')) relPath += '/';

    const nameBytes = encoder.encode(relPath);
    const { dosTime, dosDate } = toDosTimeDate(entry.lastModified || Date.now());

    let dataBytes = null;
    let fileSize = 0;
    let fileCrc = 0;

    if (!isDir && entry.blob) {
      const ab = await entry.blob.arrayBuffer();
      dataBytes = new Uint8Array(ab);
      fileSize = dataBytes.length;
      fileCrc = crc32(dataBytes);
    }

    if (offset + 30 + nameBytes.length + fileSize > 0xffffffff) {
      throw new Error('Archive exceeds 4 GB ZIP32 limit. Export fewer files at once.');
    }

    // Local file header (30 bytes + filename)
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true); // local header signature
    lv.setUint16(4, 20, true);         // version needed (2.0)
    lv.setUint16(6, 0x0800, true);     // general purpose bit flag: UTF-8
    lv.setUint16(8, 0, true);          // compression method: STORE
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, fileCrc, true);
    lv.setUint32(18, fileSize, true);
    lv.setUint32(22, fileSize, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);         // extra len
    lh.set(nameBytes, 30);

    parts.push(lh);
    if (dataBytes && dataBytes.length > 0) parts.push(dataBytes);

    // Central directory header (46 bytes + filename)
    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true); // central dir sig
    cv.setUint16(4, 20, true);         // version made by
    cv.setUint16(6, 20, true);         // version needed
    cv.setUint16(8, 0x0800, true);     // UTF-8 flag
    cv.setUint16(10, 0, true);         // STORE
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, fileCrc, true);
    cv.setUint32(20, fileSize, true);
    cv.setUint32(24, fileSize, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);         // extra len
    cv.setUint16(32, 0, true);         // comment len
    cv.setUint16(34, 0, true);         // disk start
    cv.setUint16(36, 0, true);         // internal attrs
    cv.setUint32(38, isDir ? 0x10 : 0, true); // external attrs (dir flag)
    cv.setUint32(42, offset, true);    // relative offset of local header
    ch.set(nameBytes, 46);

    centralParts.push(ch);
    offset += lh.length + fileSize;
    centralSize += ch.length;
    totalDone++;
    if (onProgress) onProgress(totalDone, entries.length, relPath);
  }

  // End of central directory record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, centralParts.length, true);
  ev.setUint16(10, centralParts.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...parts, ...centralParts, eocd], { type: 'application/zip' });
}
