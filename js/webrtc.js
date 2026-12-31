/* Fero Zero-Server Short-Code WebRTC P2P Internet Transport
 * Completely off by default, session-only, uses free public STUN.
 * Compresses SDP credentials + ICE candidates into compact ~180-320 char codes (F1./A1.).
 */

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const CHUNK_SIZE = 64 * 1024;
const BUFFER_HIGH = 256 * 1024;

function bytesToB64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64UrlToBytes(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function compressText(text) {
  const raw = new TextEncoder().encode(text);
  if (typeof CompressionStream === 'function') {
    const cs = new CompressionStream('deflate-raw');
    const w = cs.writable.getWriter();
    w.write(raw);
    w.close();
    const buf = await new Response(cs.readable).arrayBuffer();
    return { mode: 'z', data: new Uint8Array(buf) };
  }
  return { mode: 'r', data: raw };
}

async function decompressText(mode, bytes) {
  if (mode === 'z') {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('This browser cannot decompress short codes. Update your browser.');
    }
    const ds = new DecompressionStream('deflate-raw');
    const w = ds.writable.getWriter();
    w.write(bytes);
    w.close();
    return new Response(ds.readable).text();
  }
  return new TextDecoder().decode(bytes);
}

/** Extract minimal DTLS + ICE fields from a full WebRTC SDP */
function compactSdp(sdp, kind, meta = {}) {
  const lines = String(sdp || '').split(/\r?\n/);
  let ufrag = '';
  let pwd = '';
  let fp = '';
  let setup = kind === 'offer' ? 'actpass' : 'active';
  const cands = [];
  for (const l of lines) {
    if (l.startsWith('a=ice-ufrag:')) ufrag = l.slice(12).trim();
    else if (l.startsWith('a=ice-pwd:')) pwd = l.slice(10).trim();
    else if (l.startsWith('a=fingerprint:')) fp = l.slice(14).trim().replace(/^sha-256\s+/i, '');
    else if (l.startsWith('a=setup:')) setup = l.slice(8).trim();
    else if (l.startsWith('a=candidate:')) {
      // e.g. candidate:1 1 udp 2122260223 192.168.1.5 54321 typ host ...
      const parts = l.slice(12).trim().split(/\s+/);
      if (parts.length >= 8 && parts[2].toLowerCase() === 'udp') {
        const typ = parts[7];
        // Skip duplicate/unhelpful local IPv6 link-local when we have better candidates
        if (parts[4].startsWith('fe80:')) continue;
        cands.push([parts[0], parts[3], parts[4], Number(parts[5]), typ]);
      }
    }
  }
  // Prefer srflx (public reflexive) first, then host, max 4 candidates to keep codes short
  cands.sort((a, b) => (a[4] === 'srflx' ? 0 : 1) - (b[4] === 'srflx' ? 0 : 1));
  const picked = cands.slice(0, 4);
  if (!ufrag || !pwd || !fp) {
    throw new Error('Could not extract WebRTC connection credentials.');
  }
  return [
    kind === 'offer' ? 'o' : 'a',
    ufrag,
    pwd,
    fp,
    setup,
    picked,
    meta.name || 'Peer',
    meta.os || 'Device',
  ];
}

function expandSdp(arr) {
  const [k, ufrag, pwd, fp, setup, cands] = arr;
  const type = k === 'o' ? 'offer' : 'answer';
  const sdpLines = [
    'v=0',
    'o=- 1 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'a=extmap-allow-mixed',
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${ufrag}`,
    `a=ice-pwd:${pwd}`,
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${fp}`,
    `a=setup:${setup}`,
    'a=mid:0',
    'a=sctp-port:5000',
    'a=max-message-size:262144',
  ];
  for (const c of cands || []) {
    const [foundation, priority, ip, port, typ] = c;
    sdpLines.push(
      `a=candidate:${foundation} 1 udp ${priority} ${ip} ${port} typ ${typ} generation 0`
    );
  }
  return {
    type,
    sdp: sdpLines.join('\r\n') + '\r\n',
    meta: { name: arr[6] || 'Peer', os: arr[7] || 'Device' },
  };
}

export async function encodeSignal(sdp, kind, meta = {}) {
  const compact = compactSdp(sdp, kind, meta);
  const { mode, data } = await compressText(JSON.stringify(compact));
  const prefix = kind === 'offer' ? 'F1' : 'A1';
  return `${prefix}${mode}.${bytesToB64Url(data)}`;
}

export async function decodeSignal(rawCode) {
  const clean = String(rawCode || '').trim().replace(/\s+/g, '');
  const m = clean.match(/^([FA]1)([zr])\.([A-Za-z0-9\-_]+)$/);
  if (!m) throw new Error('Invalid code format. Paste the full F1... or A1... code.');
  const text = await decompressText(m[2], b64UrlToBytes(m[3]));
  const arr = JSON.parse(text);
  return expandSdp(arr);
}

function waitForIceComplete(pc, timeoutMs = 4500) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const timer = setTimeout(resolve, timeoutMs);
    const onState = () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onState);
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', onState);
  });
}

export class WebRtcSession {
  constructor({ id, name, os, onState, onFile, onProgress, onPong }) {
    this.id = id;
    this.name = name || 'Remote Peer';
    this.os = os || 'Device';
    this.onState = onState || (() => {});
    this.onFile = onFile || (() => {});
    this.onProgress = onProgress || (() => {});
    this.onPong = onPong || (() => {});
    this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.dc = null;
    this.state = 'new';
    this.connectedAt = null;
    this.latencyMs = null;
    this._pingSentAt = 0;
    this._rxMeta = null;
    this._rxChunks = [];
    this._rxBytes = 0;
    this._rxStart = 0;
    this._peerMeta = { name: 'Remote Peer', os: 'Device', client: 'Web' };
    this.scopeId = '';

    this.pc.onconnectionstatechange = () => {
      this.state = this.pc.connectionState;
      if (this.state === 'connected' && !this.connectedAt) {
        this.connectedAt = Date.now();
      }
      this.onState(this.state, this);
    };
    this.pc.ondatachannel = (ev) => this._attachChannel(ev.channel);
  }

  _attachChannel(ch) {
    this.dc = ch;
    ch.binaryType = 'arraybuffer';
    ch.bufferedAmountLowThreshold = 65536;
    ch.onopen = () => {
      this.state = 'connected';
      this.connectedAt = Date.now();
      ch.send(JSON.stringify({ t: 'hello', name: this.name, os: this.os }));
      this.onState('connected', this);
    };
    ch.onclose = () => {
      this.state = 'closed';
      this.onState('closed', this);
    };
    ch.onmessage = (ev) => this._handleMessage(ev.data);
  }

  _handleMessage(data) {
    if (typeof data === 'string') {
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (msg.t === 'hello') {
        this._peerMeta = { name: msg.name || 'Remote Peer', os: msg.os || 'Device', client: msg.client || 'Web' };
        this.onState(this.state, this);
      } else if (msg.t === 'ping') {
        this.dc?.send(JSON.stringify({ t: 'pong', ts: msg.ts }));
      } else if (msg.t === 'pong') {
        this.latencyMs = Math.max(1, Date.now() - (msg.ts || this._pingSentAt));
        this.onPong(this.latencyMs, this);
      } else if (msg.t === 'file-start') {
        this._rxMeta = msg;
        this._rxChunks = [];
        this._rxBytes = 0;
        this._rxStart = Date.now();
        this.onProgress({
          id: msg.id, dir: 'down', peerName: this._peerMeta.name,
          name: msg.name, size: msg.size, transferred: 0,
          status: 'active', speedBps: 0, createdAt: Date.now(),
        });
      } else if (msg.t === 'file-end' && this._rxMeta) {
        const meta = this._rxMeta;
        const blob = new Blob(this._rxChunks, { type: meta.mime || 'application/octet-stream' });
        const elapsed = Math.max(0.05, (Date.now() - this._rxStart) / 1000);
        this.onProgress({
          id: meta.id, dir: 'down', peerName: this._peerMeta.name,
          name: meta.name, size: meta.size, transferred: this._rxBytes,
          status: 'done', speedBps: this._rxBytes / elapsed, createdAt: Date.now(),
        });
        this.onFile(blob, meta, this);
        this._rxMeta = null;
        this._rxChunks = [];
        this._rxBytes = 0;
      }
      return;
    }

    if (this._rxMeta && data instanceof ArrayBuffer) {
      this._rxChunks.push(data);
      this._rxBytes += data.byteLength;
      const elapsed = Math.max(0.05, (Date.now() - this._rxStart) / 1000);
      this.onProgress({
        id: this._rxMeta.id, dir: 'down', peerName: this._peerMeta.name,
        name: this._rxMeta.name, size: this._rxMeta.size, transferred: this._rxBytes,
        status: 'active', speedBps: this._rxBytes / elapsed, createdAt: this._rxStart,
      });
    }
  }

  async createOfferRaw() {
    const ch = this.pc.createDataChannel('fero', { ordered: true });
    this._attachChannel(ch);
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    await waitForIceComplete(this.pc);
    return this.pc.localDescription.sdp;
  }

  async acceptOfferAndCreateAnswerRaw(sdp) {
    await this.pc.setRemoteDescription({ type: 'offer', sdp });
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    await waitForIceComplete(this.pc);
    return this.pc.localDescription.sdp;
  }

  async acceptAnswerRaw(sdp) {
    await this.pc.setRemoteDescription({ type: 'answer', sdp });
  }

  async createOfferCode() {
    const sdp = await this.createOfferRaw();
    return encodeSignal(sdp, 'offer', { name: this.name, os: this.os });
  }

  async acceptOfferAndCreateAnswer(offerCode) {
    const parsed = await decodeSignal(offerCode);
    if (parsed.type !== 'offer') throw new Error('Expected an offer code starting with F1.');
    this._peerMeta = parsed.meta;
    const sdp = await this.acceptOfferAndCreateAnswerRaw(parsed.sdp);
    return encodeSignal(sdp, 'answer', { name: this.name, os: this.os });
  }

  async acceptAnswer(answerCode) {
    const parsed = await decodeSignal(answerCode);
    if (parsed.type !== 'answer') throw new Error('Expected an answer code starting with A1.');
    this._peerMeta = parsed.meta;
    await this.acceptAnswerRaw(parsed.sdp);
  }

  ping() {
    if (this.dc?.readyState === 'open') {
      this._pingSentAt = Date.now();
      this.dc.send(JSON.stringify({ t: 'ping', ts: this._pingSentAt }));
    }
  }

  async sendFile(file, scopeId = '') {
    if (!this.dc || this.dc.readyState !== 'open') {
      throw new Error('Internet peer is not connected yet.');
    }
    const id = `rtc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const started = Date.now();
    this.dc.send(JSON.stringify({
      t: 'file-start', id, name: file.name, size: file.size,
      mime: file.type || 'application/octet-stream',
      scopeId: scopeId || this.scopeId || '',
    }));
    this.onProgress({
      id, dir: 'up', peerName: this._peerMeta.name,
      name: file.name, size: file.size, transferred: 0,
      status: 'active', speedBps: 0, createdAt: started,
    });

    let offset = 0;
    while (offset < file.size) {
      while (this.dc.bufferedAmount > BUFFER_HIGH) {
        await new Promise((r) => {
          const onLow = () => { this.dc.removeEventListener('bufferedamountlow', onLow); r(); };
          this.dc.addEventListener('bufferedamountlow', onLow);
          setTimeout(r, 80);
        });
      }
      const slice = file.slice(offset, offset + CHUNK_SIZE);
      const buf = await slice.arrayBuffer();
      this.dc.send(buf);
      offset += buf.byteLength;
      const elapsed = Math.max(0.05, (Date.now() - started) / 1000);
      this.onProgress({
        id, dir: 'up', peerName: this._peerMeta.name,
        name: file.name, size: file.size, transferred: offset,
        status: 'active', speedBps: offset / elapsed, createdAt: started,
      });
    }
    this.dc.send(JSON.stringify({ t: 'file-end', id }));
    const elapsed = Math.max(0.05, (Date.now() - started) / 1000);
    this.onProgress({
      id, dir: 'up', peerName: this._peerMeta.name,
      name: file.name, size: file.size, transferred: offset,
      status: 'done', speedBps: offset / elapsed, createdAt: started,
    });
  }

  close() {
    try { this.dc?.close(); } catch { /* noop */ }
    try { this.pc?.close(); } catch { /* noop */ }
    this.state = 'closed';
  }
}
