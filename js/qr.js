/* Fero Zero-Dependency QR Code Generator (ISO/IEC 18004, Byte Mode, EC Level L, v1–v40) */

// GF(256) with primitive polynomial 0x11d
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

function rsGeneratorPoly(deg) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < deg; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return res;
}

// Level L RS block specs for versions 1..40: [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data]
// Derived strictly from ISO/IEC 18004 Table 9.
const EC_L_SPECS = [
  null,
  [7, 1, 19, 0, 0],     // v1
  [10, 1, 34, 0, 0],    // v2
  [15, 1, 55, 0, 0],    // v3
  [20, 1, 80, 0, 0],    // v4
  [26, 1, 108, 0, 0],   // v5
  [18, 2, 68, 0, 0],    // v6
  [20, 2, 78, 0, 0],    // v7
  [24, 2, 97, 0, 0],    // v8
  [30, 2, 116, 0, 0],   // v9
  [18, 2, 68, 2, 69],   // v10
  [20, 4, 81, 0, 0],    // v11
  [24, 2, 92, 2, 93],   // v12
  [26, 4, 107, 0, 0],   // v13
  [30, 3, 115, 1, 116], // v14
  [22, 5, 87, 1, 88],   // v15
  [24, 5, 98, 1, 99],   // v16
  [28, 1, 107, 5, 108], // v17
  [30, 5, 120, 1, 121], // v18
  [28, 3, 113, 4, 114], // v19
  [28, 3, 107, 5, 108], // v20
  [28, 4, 116, 4, 117], // v21
  [28, 2, 111, 7, 112], // v22
  [30, 4, 121, 5, 122], // v23
  [30, 6, 117, 4, 118], // v24
  [26, 8, 106, 4, 107], // v25
  [28, 10, 114, 2, 115],// v26
  [30, 8, 122, 4, 123], // v27
  [30, 3, 117, 10, 118],// v28
  [30, 7, 116, 7, 117], // v29
  [30, 5, 115, 10, 116],// v30
  [30, 13, 115, 3, 116],// v31
  [30, 17, 115, 0, 0],  // v32
  [30, 17, 115, 1, 116],// v33
  [30, 13, 115, 6, 116],// v34
  [30, 12, 121, 7, 122],// v35
  [30, 6, 121, 14, 122],// v36
  [30, 17, 122, 4, 123],// v37
  [30, 4, 122, 18, 123],// v38
  [30, 20, 117, 4, 118],// v39
  [30, 19, 118, 6, 119],// v40
];

// Alignment pattern center coordinates per version (ISO/IEC 18004 Annex E)
const ALIGN_POS = [
  null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62],
  [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74], [6, 30, 54, 78], [6, 30, 56, 82], [6, 30, 58, 86], [6, 34, 62, 90],
  [6, 28, 50, 72, 94], [6, 26, 50, 74, 98], [6, 30, 54, 78, 102], [6, 28, 54, 80, 106], [6, 32, 58, 84, 110], [6, 30, 58, 86, 114], [6, 34, 62, 90, 118],
  [6, 26, 50, 74, 98, 122], [6, 30, 54, 78, 102, 126], [6, 26, 52, 78, 104, 130], [6, 30, 56, 82, 108, 134], [6, 34, 60, 86, 112, 138], [6, 30, 58, 86, 114, 142], [6, 34, 62, 90, 118, 146],
  [6, 30, 54, 78, 102, 126, 150], [6, 24, 50, 76, 102, 128, 154], [6, 28, 54, 80, 106, 132, 158], [6, 32, 58, 84, 110, 136, 162], [6, 26, 54, 82, 110, 138, 166], [6, 30, 58, 86, 114, 142, 170],
];

function dataCapacityBytes(version) {
  const [, g1b, g1d, g2b, g2d] = EC_L_SPECS[version];
  return g1b * g1d + g2b * g2d;
}

function chooseVersion(byteLen) {
  for (let v = 1; v <= 40; v++) {
    const capBits = dataCapacityBytes(v) * 8;
    const countBits = v <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= capBits) return v;
  }
  return -1;
}

function buildDataCodewords(bytes, version) {
  const totalDataBytes = dataCapacityBytes(version);
  const countBits = version <= 9 ? 8 : 16;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode indicator
  pushBits(bytes.length, countBits);
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

  const maxBits = totalDataBytes * 8;
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(totalDataBytes);
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    codewords[i >> 3] = b;
  }
  let idx = bits.length >> 3;
  let padToggle = 0;
  while (idx < totalDataBytes) {
    codewords[idx++] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
  }
  return codewords;
}

function interleaveBlocks(dataCw, version) {
  const [ecLen, g1b, g1d, g2b, g2d] = EC_L_SPECS[version];
  const dataBlocks = [];
  const ecBlocks = [];
  let off = 0;
  for (let i = 0; i < g1b; i++) {
    const blk = dataCw.subarray(off, off + g1d);
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEc(blk, ecLen));
    off += g1d;
  }
  for (let i = 0; i < g2b; i++) {
    const blk = dataCw.subarray(off, off + g2d);
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEc(blk, ecLen));
    off += g2d;
  }

  const out = [];
  const maxData = Math.max(g1d, g2d);
  for (let i = 0; i < maxData; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  for (let i = 0; i < ecLen; i++) {
    for (const blk of ecBlocks) {
      out.push(blk[i]);
    }
  }
  return new Uint8Array(out);
}

function bchFormatInfo(ecLevelBits, mask) {
  const data = (ecLevelBits << 3) | mask; // Level L = 0b01
  let d = data << 10;
  const poly = 0b10100110111;
  for (let i = 14; i >= 10; i--) {
    if ((d >>> i) & 1) d ^= poly << (i - 10);
  }
  return ((data << 10) | d) ^ 0b101010000010010;
}

function bchVersionInfo(version) {
  let d = version << 12;
  const poly = 0b1111100100101;
  for (let i = 17; i >= 12; i--) {
    if ((d >>> i) & 1) d ^= poly << (i - 12);
  }
  return (version << 12) | d;
}

function createMatrix(version) {
  const size = version * 4 + 17;
  // 0 = unset, 1 = light (data/fn), 2 = dark (data/fn) -> track function mask separately
  const mod = new Uint8Array(size * size);
  const fn = new Uint8Array(size * size);

  const setFn = (x, y, dark) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = y * size + x;
    fn[i] = 1;
    mod[i] = dark ? 1 : 0;
  };

  // Finder patterns + separators
  const drawFinder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const ax = Math.abs(dx);
        const ay = Math.abs(dy);
        const dist = Math.max(ax, ay);
        const dark = dist !== 2 && dist !== 4;
        setFn(cx + dx, cy + dy, dark);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(i, 6, i % 2 === 0);
    setFn(6, i, i % 2 === 0);
  }

  // Alignment patterns
  const pos = ALIGN_POS[version];
  for (const cy of pos) {
    for (const cx of pos) {
      if ((cx < 9 && cy < 9) || (cx >= size - 9 && cy < 9) || (cx < 9 && cy >= size - 9)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFn(cx + dx, cy + dy, dist !== 1);
        }
      }
    }
  }

  // Dark module
  setFn(8, 4 * version + 9, true);

  // Reserve format info strips
  for (let i = 0; i <= 8; i++) {
    if (!fn[8 * size + i]) setFn(i, 8, false);
    if (!fn[i * size + 8]) setFn(8, i, false);
  }
  for (let i = 0; i < 8; i++) {
    setFn(size - 1 - i, 8, false);
  }
  for (let i = 0; i < 7; i++) {
    setFn(8, size - 1 - i, false);
  }

  // Version info for v >= 7
  if (version >= 7) {
    const vBits = bchVersionInfo(version);
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vBits >>> i) & 1);
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  return { size, mod, fn };
}

function drawFormatInfo(mod, size, mask) {
  const bits = bchFormatInfo(0b01, mask); // EC level L = 01
  const bit = (i) => ((bits >>> i) & 1);

  for (let i = 0; i <= 5; i++) mod[8 * size + i] = bit(14 - i);
  mod[8 * size + 7] = bit(8);
  mod[8 * size + 8] = bit(7);
  mod[7 * size + 8] = bit(6);
  for (let i = 0; i <= 5; i++) mod[(5 - i) * size + 8] = bit(5 - i);

  for (let i = 0; i <= 6; i++) mod[(size - 1 - i) * size + 8] = bit(14 - i);
  for (let i = 0; i <= 7; i++) mod[8 * size + (size - 8 + i)] = bit(7 - i);
}

function maskCond(mask, x, y) {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
    case 5: return ((x * y) % 2 + (x * y) % 3) === 0;
    case 6: return (((x * y) % 2 + (x * y) % 3) % 2) === 0;
    case 7: return (((x + y) % 2 + (x * y) % 3) % 2) === 0;
    default: return false;
  }
}

function placeData(mod, fn, size, stream) {
  let bitIdx = 0;
  const totalBits = stream.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let i = 0; i < size; i++) {
      const y = upward ? size - 1 - i : i;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const idx = y * size + x;
        if (fn[idx]) continue;
        let dark = 0;
        if (bitIdx < totalBits) {
          dark = (stream[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        mod[idx] = dark;
      }
    }
    upward = !upward;
  }
}

function penaltyScore(mod, size) {
  let score = 0;
  // Rule 1: runs of 5+
  for (let y = 0; y < size; y++) {
    let runColor = mod[y * size];
    let runLen = 1;
    for (let x = 1; x < size; x++) {
      const c = mod[y * size + x];
      if (c === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = c;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let x = 0; x < size; x++) {
    let runColor = mod[x];
    let runLen = 1;
    for (let y = 1; y < size; y++) {
      const c = mod[y * size + x];
      if (c === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = c;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  // Rule 2: 2x2 blocks
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = mod[y * size + x];
      if (
        c === mod[y * size + x + 1] &&
        c === mod[(y + 1) * size + x] &&
        c === mod[(y + 1) * size + x + 1]
      ) {
        score += 3;
      }
    }
  }
  // Rule 4: dark/light balance
  let dark = 0;
  for (let i = 0; i < mod.length; i++) if (mod[i]) dark++;
  const pct = (dark * 100) / mod.length;
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

export function generateQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text));
  const version = chooseVersion(bytes.length);
  if (version < 0) return null; // Too large (> 2953 bytes)

  const dataCw = buildDataCodewords(bytes, version);
  const finalStream = interleaveBlocks(dataCw, version);
  const { size, mod: baseMod, fn } = createMatrix(version);
  placeData(baseMod, fn, size, finalStream);

  // Evaluate masks (for huge versions > 25, test fast subset to stay instant on mobile)
  const masksToTry = version <= 22 ? [0, 1, 2, 3, 4, 5, 6, 7] : [0, 2, 4, 6];
  let bestScore = Infinity;
  let bestMod = null;
  let bestMask = 0;

  for (const m of masksToTry) {
    const cand = baseMod.slice();
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        if (!fn[i] && maskCond(m, x, y)) cand[i] ^= 1;
      }
    }
    drawFormatInfo(cand, size, m);
    const sc = penaltyScore(cand, size);
    if (sc < bestScore) {
      bestScore = sc;
      bestMod = cand;
      bestMask = m;
    }
  }

  return { size, modules: bestMod, version, mask: bestMask, byteLength: bytes.length };
}

export function createQrSvgElement(text, margin = 2) {
  const qr = generateQrMatrix(text);
  if (!qr) return null;
  const total = qr.size + margin * 2;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${total} ${total}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `QR Code (v${qr.version}, ${qr.byteLength} bytes)`);

  const bg = document.createElementNS(ns, 'rect');
  bg.setAttribute('width', String(total));
  bg.setAttribute('height', String(total));
  bg.setAttribute('fill', '#ffffff');
  svg.appendChild(bg);

  // Merge adjacent dark modules horizontally into compact SVG path
  let d = '';
  for (let y = 0; y < qr.size; y++) {
    let x = 0;
    while (x < qr.size) {
      if (qr.modules[y * qr.size + x]) {
        const start = x;
        while (x < qr.size && qr.modules[y * qr.size + x]) x++;
        d += `M${start + margin},${y + margin}h${x - start}v1h-${x - start}z`;
      } else {
        x++;
      }
    }
  }
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', '#11161d');
  svg.appendChild(path);

  return { svg, version: qr.version, size: qr.size, byteLength: qr.byteLength };
}
