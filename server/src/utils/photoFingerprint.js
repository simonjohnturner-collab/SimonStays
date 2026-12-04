// "Is this the same picture?" for cleaners' report photos, beyond identical bytes.
// The same photo picked twice, resized, re-saved by the phone or restored from the
// on-phone draft has different bytes but the same fingerprint, and so does a
// second shot of the same view taken straight after the first.
//
// The fingerprint: a 64-bit difference hash (9x8 greyscale: is each pixel brighter
// than the one to its right) plus an 8x8 colour thumbnail. Two photos match only
// when BOTH are close: the hash catches the same picture whatever the compression,
// and the thumbnail stops two different plain walls (whose hashes can look alike,
// since vignetting gives every flat photo the same pattern) from matching unless
// they really look the same.
const HASH_MAX = 6;   // of 64 bits
const THUMB_MAX = 8;  // mean difference per colour channel, of 255 (a white and a pale-blue wall differ by more)

async function fingerprint(buffer) {
  try {
    const sharp = require('sharp');
    const base = () => sharp(buffer, { failOn: 'none' }).rotate();
    const g = await base().resize(9, 8, { fit: 'fill' }).greyscale().raw().toBuffer();
    let bits = '';
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += g[y * 9 + x] > g[y * 9 + x + 1] ? '1' : '0';
    const hash = BigInt('0b' + bits).toString(16).padStart(16, '0');
    const t = await base().resize(8, 8, { fit: 'fill' }).removeAlpha().toColourspace('srgb').raw().toBuffer();
    return `${hash}:${t.toString('hex')}`;
  } catch (e) { return null; }
}

function same(a, b) {
  if (!a || !b) return false;
  const [ha, ta] = a.split(':'), [hb, tb] = b.split(':');
  if (!ha || !hb || !ta || !tb || ta.length !== tb.length) return false;
  let x = BigInt('0x' + ha) ^ BigInt('0x' + hb), d = 0;
  while (x) { d += Number(x & 1n); x >>= 1n; }
  if (d > HASH_MAX) return false;
  const A = Buffer.from(ta, 'hex'), B = Buffer.from(tb, 'hex');
  let sum = 0;
  for (let i = 0; i < A.length; i++) sum += Math.abs(A[i] - B[i]);
  return sum / A.length <= THUMB_MAX;
}

// The id of a photo among `rows` ({ id, fingerprint }) that looks the same as `fp`.
const matchIn = (fp, rows) => { const r = fp && (rows || []).find((p) => same(fp, p.fingerprint)); return r ? r.id : null; };

module.exports = { fingerprint, same, matchIn };
