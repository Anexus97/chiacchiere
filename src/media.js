import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const MEDIA_DIR = path.resolve(process.env.MEDIA_DIR || '/data/media');

// Il tipo si ricava dal contenuto: nome ed estensione dichiarati non sono affidabili.
export function detectType(buf) {
  if (buf.length < 12) return null;
  const ascii = (from, to) => buf.toString('latin1', from, to);
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
  if (ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (ascii(0, 3) === 'ID3' || (buf[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(buf[1]))) return 'audio/mpeg';
  if (buf.readUInt32BE(0) === 0x1a45dfa3) return 'video/webm';
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (brand.startsWith('M4A')) return 'audio/mp4';
    if (/^(hei|hev|mif1|msf1|avi)/.test(brand)) return null; // HEIC/AVIF: non visibili ovunque
    return 'video/mp4';
  }
  return null;
}

export async function saveMedia(buf) {
  const key = crypto.randomUUID();
  try {
    await fs.writeFile(path.join(MEDIA_DIR, key), buf, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    await deleteMedia([key]); // disco pieno: non lascia file parziali
    throw err;
  }
  return key;
}

export async function deleteMedia(keys) {
  for (const key of keys) {
    await fs.rm(path.join(MEDIA_DIR, key), { force: true })
      .catch((err) => console.error('File non eliminato', key, err.message));
  }
}
