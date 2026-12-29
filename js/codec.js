/* Fero Signaling Codec — Ultra-Compact DataChannel Tokens (FR2) + Deflate SDP Fallback (FR1/FR0) */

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

function colonHexToB64Url(hex) {
  const clean = hex.replace(/:/g, '').trim();
  if (clean.length % 2 !== 0) return null;
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    const v = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(v)) return null;
    bytes[i] = v;
  }
  return bytesToBase64Url(bytes);
}

function b64UrlToColonHex(b64) {
  const bytes = base64UrlToBytes(b64);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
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

const SETUP_TO_SHORT = { actpass: 'a', active: 'c', passive: 'p' };
const SHORT_TO_SETUP = { a: 'actpass', c: 'active', p: 'passive' };
const TYPE_TO_SHORT = { host: 'h', srflx: 's', prflx: 'p', relay: 'r' };
const SHORT_TO_TYPE = { h: 'host', s: 'srflx', p: 'prflx', r: 'relay' };

function packCompactSdp(type, name, id, rawSdp) {
  const lines = tidySdp(rawSdp).split('\r\n').filter(Boolean);
  let mCount = 0;
  let ufrag = '';
  let pwd = '';
  let fp = '';
  let setup = '';
  let mid = '0';
  let sctpPort = 5000;
  let maxMsg = 262144;
  const cands = [];

  for (const line of lines) {
    if (line.startsWith('m=')) {
      mCount++;
      if (!line.startsWith('m=application ')) return null;
    } else if (line.startsWith('a=ice-ufrag:')) {
      ufrag = line.slice(12).trim();
    } else if (line.startsWith('a=ice-pwd:')) {
      pwd = line.slice(10).trim();
    } else if (line.startsWith('a=fingerprint:sha-256 ')) {
      fp = colonHexToB64Url(line.slice(22).trim()) || '';
    } else if (line.startsWith('a=setup:')) {
      setup = SETUP_TO_SHORT[line.slice(8).trim()] || '';
    } else if (line.startsWith('a=mid:')) {
      mid = line.slice(6).trim();
    } else if (line.startsWith('a=sctp-port:')) {
      sctpPort = Number(line.slice(12).trim()) || 5000;
    } else if (line.startsWith('a=max-message-size:')) {
      maxMsg = Number(line.slice(19).trim()) || 262144;
    } else if (line.startsWith('a=candidate:')) {
      const p = line.slice(12).trim().split(/\s+/);
      if (p.length < 8) continue;
      const foundation = p[0];
      const component = p[1];
      if (component !== '1') continue; // DataChannel uses single component (rtcp-mux not applicable)
      const proto = p[2].toLowerCase() === 'tcp' ? 't' : 'u';
      const prio = Number(p[3]) || 2113937151;
      const addr = p[4];
      const port = Number(p[5]);
      const typIdx = p.indexOf('typ');
      const typ = typIdx >= 0 ? (TYPE_TO_SHORT[p[typIdx + 1]] || 'h') : 'h';
      // Compact candidate tuple: [addr, port, proto, typ, prio, foundation, extraObj?]
      const extra = {};
      const raddrIdx = p.indexOf('raddr');
      const rportIdx = p.indexOf('rport');
      const tcpIdx = p.indexOf('tcptype');
      if (raddrIdx >= 0 && p[raddrIdx + 1]) extra.ra = p[raddrIdx + 1];
      if (rportIdx >= 0 && p[rportIdx + 1]) extra.rp = Number(p[rportIdx + 1]);
      if (tcpIdx >= 0 && p[tcpIdx + 1]) extra.tc = p[tcpIdx + 1];
      const tuple = Object.keys(extra).length
        ? [addr, port, proto, typ, prio, foundation, extra]
        : [addr, port, proto, typ, prio, foundation];
      cands.push(tuple);
    }
  }

  if (mCount !== 1 || !ufrag || !pwd || !fp || !setup || cands.length === 0) {
    return null;
  }

  const obj = {
    t: type === 'answer' ? 'a' : 'o',
    n: String(name || 'Device').slice(0, 48),
    id: String(id || '').slice(0, 24),
    u: ufrag,
    p: pwd,
    f: fp,
    s: setup,
    c: cands,
  };
  if (mid !== '0') obj.mid = mid;
  if (sctpPort !== 5000) obj.pt = sctpPort;
  if (maxMsg !== 262144) obj.m = maxMsg;
  return obj;
}

function unpackCompactSdp(obj) {
  const setup = SHORT_TO_SETUP[obj.s];
  if (!obj.u || !obj.p || !obj.f || !setup || !Array.isArray(obj.c)) {
    throw new Error('Corrupt compact pairing token.');
  }
  const mid = obj.mid || '0';
  const sctpPort = obj.pt || 5000;
  const maxMsg = obj.m || 262144;
  const fpHex = b64UrlToColonHex(obj.f);

  const lines = [
    'v=0',
    'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    `a=group:BUNDLE ${mid}`,
    'a=extmap-allow-mixed',
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${obj.u}`,
    `a=ice-pwd:${obj.p}`,
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${fpHex}`,
    `a=setup:${setup}`,
    `a=mid:${mid}`,
    `a=sctp-port:${sctpPort}`,
    `a=max-message-size:${maxMsg}`,
  ];

  for (const tup of obj.c) {
    const [addr, port, protoS, typS, prio, foundation, extra] = tup;
    const proto = protoS === 't' ? 'tcp' : 'udp';
    const typ = SHORT_TO_TYPE[typS] || 'host';
    let line = `a=candidate:${foundation || '1'} 1 ${proto} ${prio || 2113937151} ${addr} ${port} typ ${typ}`;
    if (extra?.ra) line += ` raddr ${extra.ra}`;
    if (extra?.rp !== undefined) line += ` rport ${extra.rp}`;
    if (extra?.tc) line += ` tcptype ${extra.tc}`;
    line += ' generation 0 network-cost 50';
    lines.push(line);
  }

  return {
    v: 2,
    t: obj.t === 'a' ? 'answer' : 'offer',
    n: String(obj.n || 'Peer').slice(0, 48),
    id: String(obj.id || ''),
    sdp: lines.join('\r\n') + '\r\n',
  };
}

export async function encodeSignal(payload, useCompression = true) {
  const cleanSdp = tidySdp(payload.sdp);
  const rawFullBytes = textEncoder.encode(JSON.stringify({
    v: 1,
    t: payload.t,
    n: String(payload.n || 'Device').slice(0, 64),
    id: payload.id || '',
    sdp: cleanSdp,
  }));

  // 1. Prefer ultra-compact FR2. token for minimal, super-scannable LAN QR codes
  let bestToken = null;
  let bestMethod = 'raw';

  if (useCompression) {
    const compact = packCompactSdp(payload.t, payload.n, payload.id, cleanSdp);
    if (compact) {
      const compactBytes = textEncoder.encode(JSON.stringify(compact));
      const fr2 = 'FR2.' + bytesToBase64Url(compactBytes);
      bestToken = fr2;
      bestMethod = 'compact-v2';

      if (typeof CompressionStream === 'function') {
        try {
          const def = await deflateRaw(compactBytes);
          const fr3 = 'FR3.' + bytesToBase64Url(def);
          if (fr3.length < bestToken.length) {
            bestToken = fr3;
            bestMethod = 'compact-deflate';
          }
        } catch { /* keep FR2 */ }
      }
    }
  }

  // 2. Fallback / compare with full deflated SDP (FR1.) or raw SDP (FR0.)
  if (!bestToken) {
    if (useCompression && typeof CompressionStream === 'function') {
      try {
        const deflated = await deflateRaw(rawFullBytes);
        if (deflated.length < rawFullBytes.length) {
          bestToken = 'FR1.' + bytesToBase64Url(deflated);
          bestMethod = 'deflate-raw';
        }
      } catch { /* fall through */ }
    }
    if (!bestToken) {
      bestToken = 'FR0.' + bytesToBase64Url(rawFullBytes);
      bestMethod = 'raw';
    }
  }

  return {
    token: bestToken,
    method: bestMethod,
    rawLength: rawFullBytes.length,
    encodedLength: bestToken.length,
    ratio: rawFullBytes.length ? (bestToken.length / rawFullBytes.length) : 1,
  };
}

export async function decodeSignal(input) {
  const trimmed = String(input || '').trim();
  if (!trimmed) throw new Error('Paste an invite or reply code first.');

  // Accept full URL containing #join=...
  let token = trimmed;
  if (trimmed.includes('#join=')) {
    const idx = trimmed.indexOf('#join=');
    token = trimmed.slice(idx + 6).split(/[&#\s]/)[0];
  } else if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed);
    if (parsed.token) return decodeSignal(parsed.token);
    if (parsed.sdp && parsed.t) return { v: 1, t: parsed.t, n: parsed.n || 'Peer', id: parsed.id || '', sdp: tidySdp(parsed.sdp) };
    throw new Error('Unrecognized pairing file.');
  }

  token = decodeURIComponent(token.replace(/\s+/g, ''));

  if (token.startsWith('FR2.')) {
    const compact = JSON.parse(textDecoder.decode(base64UrlToBytes(token.slice(4))));
    return unpackCompactSdp(compact);
  }
  if (token.startsWith('FR3.')) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('This browser cannot decompress FR3 codes. Disable compression in Developer Mode on the sender.');
    }
    const compact = JSON.parse(textDecoder.decode(await inflateRaw(base64UrlToBytes(token.slice(4)))));
    return unpackCompactSdp(compact);
  }

  let jsonBytes;
  if (token.startsWith('FR1.')) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('This browser cannot decompress FR1 codes. Disable compression in Developer Mode on the sender.');
    }
    jsonBytes = await inflateRaw(base64UrlToBytes(token.slice(4)));
  } else if (token.startsWith('FR0.')) {
    jsonBytes = base64UrlToBytes(token.slice(4));
  } else {
    throw new Error('Unrecognized pairing code. Ask the other device to share its Fero code or link again.');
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
