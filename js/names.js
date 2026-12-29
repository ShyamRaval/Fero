/* Fero Unique Human-Readable Device Identity Generator */

const ADJECTIVES = [
  'Amber', 'Arctic', 'Azure', 'Birch', 'Bright', 'Cedar',
  'Clear', 'Cobalt', 'Copper', 'Coral', 'Crisp', 'Dawn',
  'Delta', 'Dune', 'Echo', 'Ember', 'Fern', 'Flint',
  'Frost', 'Harbor', 'Hazel', 'Ivory', 'Jade', 'Linen',
  'Maple', 'Misty', 'Moss', 'Nordic', 'Opal', 'Pine',
  'Quiet', 'Ridge', 'River', 'Sage', 'Silver', 'Slate',
  'Solar', 'Spruce', 'Stone', 'Swift', 'Tidal', 'Timber',
];

const NOUNS = [
  'Badger', 'Beacon', 'Brook', 'Canyon', 'Cloud', 'Comet',
  'Crane', 'Creek', 'Drift', 'Falcon', 'Field', 'Finch',
  'Fjord', 'Forest', 'Fox', 'Grove', 'Gull', 'Haven',
  'Hawk', 'Heron', 'Isle', 'Jay', 'Kestrel', 'Lark',
  'Loom', 'Meadow', 'Otter', 'Owl', 'Peak', 'Pebble',
  'Plover', 'Quail', 'Reed', 'Robin', 'Seal', 'Shore',
  'Sparrow', 'Swift', 'Tern', 'Trail', 'Wren', 'Zenith',
];

// Sleek monochrome graphite palette matching black & white theme
const AVATAR_SHADES = ['#18181b', '#27272a', '#3f3f46', '#111111', '#262626', '#333333', '#1f1f1f', '#404040'];

const TAG_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // omits confusing 0/O/1/I

function hashStr(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export function generateDeviceName(seed = null) {
  let bytes = new Uint8Array(4);
  if (seed) {
    const h = hashStr(String(seed));
    bytes[0] = (h >>> 24) & 0xff;
    bytes[1] = (h >>> 16) & 0xff;
    bytes[2] = (h >>> 8) & 0xff;
    bytes[3] = h & 0xff;
  } else if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 4; i++) bytes[i] = Math.floor(Math.random() * 256);
  }

  const adj = ADJECTIVES[bytes[0] % ADJECTIVES.length];
  const noun = NOUNS[bytes[1] % NOUNS.length];
  const t1 = TAG_CHARS[bytes[2] % TAG_CHARS.length];
  const t2 = TAG_CHARS[bytes[3] % TAG_CHARS.length];
  return `${adj} ${noun} · ${t1}${t2}`;
}

export function deviceColor(seed) {
  return AVATAR_SHADES[hashStr(String(seed || 'fero')) % AVATAR_SHADES.length];
}

export function deviceInitials(name) {
  const clean = String(name || 'FR').replace(/[·\-_]/g, ' ').trim();
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase() || 'FR';
}
