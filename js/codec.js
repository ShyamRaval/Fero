/* Fero Signaling Codec — Compress/Decompress WebRTC Handshake Tokens */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToBase64Url(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(str) {
  let b64 = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function deflateRaw(bytes) {
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const res = new Response(cs.readable);
  return new Uint8Array(await res.arrayBuffer());
}

async function inflateRaw(bytes) {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const res = new Response(ds.readable);
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Strip only safe trailing whitespace / normalize line endings while keeping SDP 100% compliant.
 */
export function tidySdp(sdp) {
  return String(sdp || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\r\n') + '\r\n';
}

export async function encodeSignal(payload, useCompression = true) {
  const clean = {
    v: 1,
    t: payload.t, // 'offer' | 'answer'
    n: String(payload.n || 'Device').slice(0, 64),
    id: payload.id || '',
    sdp: tidySdp(payload.sdp),
  };
  const rawJson = JSON.stringify(clean);
  const rawBytes = textEncoder.encode(rawJson);

  let token;
  let method = 'raw';
  if (useCompression && typeof CompressionStream === 'function') {
    try {
      const deflated = await deflateRaw(rawBytes);
      if (deflated.length < rawBytes.length) {
        token = 'FR1.' + bytesToBase64Url(deflated);
        method = 'deflate-raw';
      } else {
        token = 'FR0.' + bytesToBase64Url(rawBytes);
      }
    } catch {
      token = 'FR0.' + bytesToBase64Url(rawBytes);
    }
  } else {
    token = 'FR0.' + bytesToBase64Url(rawBytes);
  }

  return {
    token,
    method,
    rawLength: rawBytes.length,
    encodedLength: token.length,
    ratio: rawBytes.length ? (token.length / rawBytes.length) : 1,
  };
}

export async function decodeSignal(input) {
  const trimmed = String(input || '').trim();
  if (!trimmed) throw new Error('Paste a pairing code or link first.');

  // Accept full URL containing #join=...
  let token = trimmed;
  if (trimmed.includes('#join=')) {
    const idx = trimmed.indexOf('#join=');
    token = trimmed.slice(idx + 6).split(/[&#\s]/)[0];
  } else if (trimmed.startsWith('{')) {
    // Allow raw JSON .fero file content
    const parsed = JSON.parse(trimmed);
    if (parsed.token) return decodeSignal(parsed.token);
    if (parsed.sdp && parsed.t) return { v: 1, t: parsed.t, n: parsed.n || 'Peer', id: parsed.id || '', sdp: tidySdp(parsed.sdp) };
    throw new Error('Unrecognized handshake JSON.');
  }

  token = decodeURIComponent(token.replace(/\s+/g, ''));

  let jsonBytes;
  if (token.startsWith('FR1.')) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('This browser cannot decompress FR1 codes. Disable compression in Developer Mode on the sender.');
    }
    jsonBytes = await inflateRaw(base64UrlToBytes(token.slice(4)));
  } else if (token.startsWith('FR0.')) {
    jsonBytes = base64UrlToBytes(token.slice(4));
  } else {
    throw new Error('Invalid pairing code format (expected FR1. or FR0. prefix).');
  }

  const parsed = JSON.parse(textDecoder.decode(jsonBytes));
  if (!parsed || !parsed.sdp || (parsed.t !== 'offer' && parsed.t !== 'answer')) {
    throw new Error('Corrupt pairing code payload.');
  }
  return {
    v: parsed.v || 1,
    t: parsed.t,
    n: String(parsed.n || 'Peer').slice(0, 64),
    id: String(parsed.id || ''),
    sdp: tidySdp(parsed.sdp),
  };
}

export function buildJoinUrl(token) {
  const base = window.location.href.split('#')[0].split('?')[0];
  return `${base}#join=${token}`;
}

export function parseCandidatesFromSdp(sdp) {
  const out = [];
  for (const line of String(sdp || '').split(/\r?\n/)) {
    if (!line.startsWith('a=candidate:')) continue;
    const parts = line.slice(12).trim().split(/\s+/);
    const typIdx = parts.indexOf('typ');
    out.push({
      foundation: parts[0] || '',
      component: parts[1] || '',
      protocol: (parts[2] || '').toUpperCase(),
      priority: parts[3] || '',
      address: parts[4] || '',
      port: parts[5] || '',
      type: typIdx >= 0 ? parts[typIdx + 1] : 'unknown',
    });
  }
  return out;
}
