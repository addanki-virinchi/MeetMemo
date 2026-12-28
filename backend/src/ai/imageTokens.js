// About how many tokens a picture costs as input: one per 28 x 28 px patch, at most MAX_TOKENS.
// The API reports a request's input as one number, so this is how the cost counter (ai/spend.js)
// splits "pictures" from the rest of a question. Reads the size from the file's own header; a
// picture whose size can't be read counts as FALLBACK.
export const MAX_TOKENS = 4784;
export const FALLBACK = 1600;

export function imageSize(b64) {
  const b = Buffer.from(String(b64 || '').slice(0, 400_000), 'base64');
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; // PNG
  if (b.length > 10 && b.toString('latin1', 0, 3) === 'GIF') return { w: b.readUInt16LE(6), h: b.readUInt16LE(8) };
  if (b.length > 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const kind = b.toString('latin1', 12, 16);
    if (kind === 'VP8X') return { w: b.readUIntLE(24, 3) + 1, h: b.readUIntLE(27, 3) + 1 };
    if (kind === 'VP8 ') return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') { const v = b.readUInt32LE(21); return { w: (v & 0x3fff) + 1, h: ((v >>> 14) & 0x3fff) + 1 }; }
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) { // JPEG: walk the segments to the frame header
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i += 1; continue; }
      const m = b[i + 1];
      if (m === 0xff) { i += 1; continue; }
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
      if (m === 0x01 || (m >= 0xd0 && m <= 0xd9)) { i += 2; continue; }
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}

export function imageTokens(b64) {
  const s = imageSize(b64);
  if (!s?.w || !s?.h) return FALLBACK;
  return Math.min(MAX_TOKENS, Math.ceil(s.w / 28) * Math.ceil(s.h / 28));
}
