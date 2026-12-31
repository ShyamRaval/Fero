/* Fero Zero-Dependency Encrypted Room Signaling (6-character codes like K7M-4P9)
 * Uses MQTT 3.1.1 over WSS (free public brokers) strictly for WebRTC handshakes.
 * - Topic is SHA-256 hashed so the broker never sees your readable room code.
 * - Every message is AES-256-GCM encrypted with a key derived from the code.
 * - Actual file bytes flow directly peer-to-peer over WebRTC DTLS (never via broker).
 */

const ROOM_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // omits confusing 0/O/1/I
const BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

const enc = new TextEncoder();
const dec = new TextDecoder();

export function generateRoomCode() {
  const bytes = new Uint8Array(6);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < 6; i++) bytes[i] = Math.floor(Math.random() * 256);
  let s = '';
  for (let i = 0; i < 6; i++) s += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  return `${s.slice(0, 3)}-${s.slice(3)}`;
}

export function normalizeRoomCode(raw) {
  const clean = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length < 4 || clean.length > 10) {
    throw new Error('Enter a valid short code (e.g. K7M-4P9).');
  }
  return clean;
}

export function formatRoomCode(raw) {
  const clean = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length === 6) return `${clean.slice(0, 3)}-${clean.slice(3)}`;
  return clean;
}

function bytesToHex(buf) {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export async function deriveRoomSecrets(rawCode) {
  const code = normalizeRoomCode(rawCode);
  const topicDigest = await crypto.subtle.digest('SHA-256', enc.encode(`fero-topic-v1:${code}`));
  const topic = `fero/v1/${bytesToHex(topicDigest).slice(0, 20)}`;
  const keyDigest = await crypto.subtle.digest('SHA-256', enc.encode(`fero-aes-v1:${code}`));
  const key = await crypto.subtle.importKey('raw', keyDigest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  return { code, formatted: formatRoomCode(code), topic, key };
}

export async function encryptJson(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj)));
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(ct), 12);
  return bytesToB64(out);
}

export async function decryptJson(key, b64) {
  const bytes = b64ToBytes(b64);
  if (bytes.length < 13) throw new Error('Invalid ciphertext');
  const iv = bytes.subarray(0, 12);
  const ct = bytes.subarray(12);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return JSON.parse(dec.decode(pt));
}

/* ===========================
   Minimal MQTT 3.1.1 Binary Codec (Zero Dependencies)
   =========================== */
function encodeVarLen(len) {
  const out = [];
  let x = len;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    out.push(digit);
  } while (x > 0);
  return out;
}

function encodeUtf8Str(str) {
  const b = enc.encode(str);
  const out = new Uint8Array(2 + b.length);
  out[0] = (b.length >>> 8) & 0xff;
  out[1] = b.length & 0xff;
  out.set(b, 2);
  return out;
}

function concatBytes(...arrs) {
  let total = 0;
  for (const a of arrs) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

export function buildMqttConnect(clientId) {
  const vh = concatBytes(
    encodeUtf8Str('MQTT'),
    new Uint8Array([0x04, 0x02, 0x00, 0x3c]) // level 4 (3.1.1), clean session, keepAlive=60s
  );
  const payload = encodeUtf8Str(clientId);
  const rem = encodeVarLen(vh.length + payload.length);
  return concatBytes(new Uint8Array([0x10, ...rem]), vh, payload);
}

export function buildMqttSubscribe(packetId, topic) {
  const vh = new Uint8Array([(packetId >>> 8) & 0xff, packetId & 0xff]);
  const payload = concatBytes(encodeUtf8Str(topic), new Uint8Array([0x00])); // QoS 0
  const rem = encodeVarLen(vh.length + payload.length);
  return concatBytes(new Uint8Array([0x82, ...rem]), vh, payload);
}

export function buildMqttPublish(topic, textPayload) {
  const t = encodeUtf8Str(topic);
  const p = enc.encode(textPayload);
  const rem = encodeVarLen(t.length + p.length);
  return concatBytes(new Uint8Array([0x30, ...rem]), t, p); // QoS 0
}

export function buildMqttPingReq() {
  return new Uint8Array([0xc0, 0x00]);
}

/** Extracts complete MQTT packets from a rolling Uint8Array buffer */
export function parseMqttPackets(buf) {
  const packets = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const header = buf[off];
    let mult = 1;
    let remLen = 0;
    let idx = off + 1;
    let done = false;
    while (idx < buf.length && idx < off + 5) {
      const byte = buf[idx++];
      remLen += (byte & 0x7f) * mult;
      if ((byte & 0x80) === 0) { done = true; break; }
      mult *= 128;
    }
    if (!done || idx + remLen > buf.length) break;
    const body = buf.subarray(idx, idx + remLen);
    const type = header >>> 4;
    if (type === 2) {
      packets.push({ type: 'CONNACK', rc: body[1] });
    } else if (type === 3) {
      const qos = (header >>> 1) & 0x03;
      const tlen = (body[0] << 8) | body[1];
      const topic = dec.decode(body.subarray(2, 2 + tlen));
      const pStart = 2 + tlen + (qos > 0 ? 2 : 0);
      packets.push({ type: 'PUBLISH', topic, payload: dec.decode(body.subarray(pStart)) });
    } else if (type === 9) {
      packets.push({ type: 'SUBACK' });
    } else if (type === 13) {
      packets.push({ type: 'PINGRESP' });
    }
    off = idx + remLen;
  }
  return { packets, rest: buf.subarray(off) };
}

/* ===========================
   Encrypted Room Signal Channel
   =========================== */
export class RoomSignalClient {
  constructor({ code, peerId, name, os, client, onMessage, onStatus }) {
    this.rawCode = code;
    this.peerId = peerId;
    this.name = name;
    this.os = os;
    this.client = client;
    this.onMessage = onMessage || (() => {});
    this.onStatus = onStatus || (() => {});
    this.secrets = null;
    this.ws = null;
    this.rxBuf = new Uint8Array(0);
    this.pingTimer = null;
    this.closed = false;
    this.ready = false;
  }

  async connect() {
    this.secrets = await deriveRoomSecrets(this.rawCode);
    let lastErr = null;
    for (const url of BROKERS) {
      if (this.closed) throw new Error('Closed');
      try {
        await this._connectBroker(url);
        this.ready = true;
        this.onStatus('ready', url);
        return this.secrets;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('Could not reach signaling relay. Check your internet connection.');
  }

  _connectBroker(url) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url, 'mqtt');
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.rxBuf = new Uint8Array(0);
      const timer = setTimeout(() => {
        if (!settled) { settled = true; try { ws.close(); } catch {} reject(new Error('Signaling timeout')); }
      }, 6000);

      ws.onopen = () => {
        const cid = `fero-${this.peerId.slice(-10)}-${Math.random().toString(36).slice(2, 6)}`;
        ws.send(buildMqttConnect(cid));
      };
      ws.onmessage = async (ev) => {
        const chunk = new Uint8Array(ev.data);
        this.rxBuf = concatBytes(this.rxBuf, chunk);
        const { packets, rest } = parseMqttPackets(this.rxBuf);
        this.rxBuf = rest;
        for (const pkt of packets) {
          if (pkt.type === 'CONNACK') {
            if (pkt.rc !== 0) {
              clearTimeout(timer);
              if (!settled) { settled = true; reject(new Error(`Broker rejected (${pkt.rc})`)); }
              ws.close();
              return;
            }
            ws.send(buildMqttSubscribe(1, this.secrets.topic));
            this.pingTimer = setInterval(() => {
              if (ws.readyState === WebSocket.OPEN) ws.send(buildMqttPingReq());
            }, 25000);
          } else if (pkt.type === 'SUBACK') {
            clearTimeout(timer);
            if (!settled) { settled = true; resolve(); }
          } else if (pkt.type === 'PUBLISH' && pkt.topic === this.secrets.topic) {
            try {
              const msg = await decryptJson(this.secrets.key, pkt.payload);
              if (msg && msg.from !== this.peerId) this.onMessage(msg);
            } catch { /* ignore non-matching ciphertext */ }
          }
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        if (!settled) { settled = true; reject(new Error('WebSocket error')); }
      };
      ws.onclose = () => {
        clearTimeout(timer);
        clearInterval(this.pingTimer);
        if (!settled) { settled = true; reject(new Error('Socket closed')); }
      };
    });
  }

  async send(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.secrets) return;
    const ct = await encryptJson(this.secrets.key, { ...obj, from: this.peerId, ts: Date.now() });
    this.ws.send(buildMqttPublish(this.secrets.topic, ct));
  }

  close() {
    this.closed = true;
    this.ready = false;
    clearInterval(this.pingTimer);
    try { this.ws?.close(); } catch { /* noop */ }
  }
}
