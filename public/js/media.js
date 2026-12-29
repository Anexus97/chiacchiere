// Il tipo si ricava dal contenuto: nome e tipo dichiarati da chi invia non sono affidabili.
// Solo tra documenti con la stessa struttura (per esempio Word ed Excel) decide l'estensione.
export const detectType = (bytes, name = '') => mediaType(bytes) || documentType(bytes, name);
function mediaType(bytes) {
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
const OFFICE = 'application/vnd.openxmlformats-officedocument.';
const OPEN = 'application/vnd.oasis.opendocument.';
const DOCUMENTS = [ // inizio del file, tipi possibili per estensione
  ['%PDF-', { pdf: 'application/pdf' }],
  ['{\\rtf', { rtf: 'application/rtf' }],
  ['PK\x03\x04', { docx: `${OFFICE}wordprocessingml.document`, xlsx: `${OFFICE}spreadsheetml.sheet`,
    pptx: `${OFFICE}presentationml.presentation`, odt: `${OPEN}text`, ods: `${OPEN}spreadsheet`, odp: `${OPEN}presentation` }],
  ['\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1', { doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint' }],
];
const TEXTS = { txt: 'text/plain', csv: 'text/csv' };
const extensionOf = (name) => /\.([^.]+)$/.exec(name)?.[1].toLowerCase() ?? '';
function documentType(bytes, name) {
  const extension = extensionOf(name);
  const start = String.fromCharCode(...bytes.subarray(0, 8));
  const [, types] = DOCUMENTS.find(([signature]) => start.startsWith(signature)) || [];
  if (types) return Object.values(types).length === 1 ? Object.values(types)[0] : types[extension] ?? null;
  // Un testo non contiene byte nulli, a meno che non sia in UTF-16 e lo dichiari all'inizio.
  const isText = bytes.length && (/^(\xff\xfe|\xfe\xff)/.test(start) || !bytes.subarray(0, 4096).includes(0));
  return isText ? TEXTS[extension] ?? null : null;
}
export const EXTENSIONS = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4',
  'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/wav': 'wav',
  ...Object.fromEntries([...DOCUMENTS.map(([, types]) => types), TEXTS].flatMap(Object.entries).map(([extension, type]) => [type, extension])),
};
export const UNSUPPORTED = 'formato non supportato. Puoi inviare foto (JPEG, PNG, GIF, WebP), video (MP4, WebM), audio (MP3, M4A, OGG, WAV) e documenti (PDF, Word, Excel, PowerPoint, OpenDocument, RTF, TXT, CSV).';
// Accorcia un nome troppo lungo senza perdere l'estensione.
export const shortName = (name) => (name.length <= 200 ? name : `${name.slice(0, 180)}.${extensionOf(name).slice(0, 10)}`);
// Nome per il salvataggio: l'estensione segue il contenuto reale, non quella scelta da chi ha inviato.
export function downloadName(name, type) {
  const base = name.replace(/\.[^.]*$/, '').replace(/[^\p{L}\p{N} ._()-]/gu, '_').replace(/^\.+/, '').trim() || 'file';
  return `${base}.${EXTENSIONS[type] ?? 'bin'}`;
}
export const mediaLabel = (type = '') => ({ image: 'Foto', video: 'Video', audio: 'Audio' })[type.split('/')[0]] || 'Documento';
export const isDocument = (type) => mediaLabel(type) === 'Documento';
// Una riga per elenco delle chat, citazioni e notifiche: di un documento senza didascalia interessa il nome.
export const mediaCaption = (media, text) => text || (isDocument(media.type) ? downloadName(media.name, media.type) : '');
