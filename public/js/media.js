// Il tipo si ricava dal contenuto: nome e tipo dichiarati da chi invia non sono affidabili.
export function detectType(bytes) {
  if (bytes.length < 12) return null;
  const ascii = (from, to) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
  if (ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (ascii(0, 3) === 'ID3' || (bytes[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(bytes[1]))) return 'audio/mpeg';
  if (ascii(0, 4) === '\x1a\x45\xdf\xa3') return 'video/webm';
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (brand.startsWith('M4A')) return 'audio/mp4';
    if (/^(hei|hev|mif1|msf1|avi)/.test(brand)) return null; // HEIC/AVIF: non visibili ovunque
    return 'video/mp4';
  }
  return null;
}
export const EXTENSIONS = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4',
  'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/wav': 'wav',
};
// Nome per il salvataggio: l'estensione segue il contenuto reale, non quella scelta da chi ha inviato.
export function downloadName(name, type) {
  const base = name.replace(/\.[^.]*$/, '').replace(/[^\p{L}\p{N} ._()-]/gu, '_').replace(/^\.+/, '').trim() || 'file';
  return `${base}.${EXTENSIONS[type]}`;
}
export const mediaLabel = (type = '') => ({ image: 'Foto', video: 'Video', audio: 'Audio' })[type.split('/')[0]] || 'File';
