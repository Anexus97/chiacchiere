// ZIP minimale, senza compressione: foto e video sono già compressi e, in lettura,
// rifiutare i dati compressi esclude in partenza le "zip bomb".
const MAX_ENTRIES = 65000;
const MAX_BYTES = 4_000_000_000; // oltre servirebbe il formato ZIP64
const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function record(length, fields, name) {
  const bytes = new Uint8Array(length + (name?.length || 0));
  const view = new DataView(bytes.buffer);
  for (const [offset, value, size = 2] of fields) size === 4 ? view.setUint32(offset, value, true) : view.setUint16(offset, value, true);
  if (name) bytes.set(name, length);
  return bytes;
}

// entries: iterabile asincrono di { name, data }. Restituisce un Blob.
export async function createZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for await (const { name, data } of entries) {
    const nameBytes = new TextEncoder().encode(name);
    // versione, flag UTF-8, metodo 0, ora, data 1/1/1980, crc, dimensioni, lunghezza nome
    const common = (at) => [[at, 20], [at + 2, 0x0800], [at + 8, 0x21], [at + 10, crc, 4],
      [at + 14, data.length, 4], [at + 18, data.length, 4], [at + 22, nameBytes.length]];
    const crc = crc32(data);
    central.push(record(46, [[0, 0x02014b50, 4], [4, 20], ...common(6), [42, offset, 4]], nameBytes));
    parts.push(record(30, [[0, 0x04034b50, 4], ...common(4)], nameBytes), new Blob([data]));
    offset += 30 + nameBytes.length + data.length;
    if (offset > MAX_BYTES || central.length > MAX_ENTRIES) throw new Error('Troppi dati per un solo file: esporta le chat una alla volta.');
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = record(22, [[0, 0x06054b50, 4], [8, central.length], [10, central.length], [12, size, 4], [16, offset, 4]]);
  return new Blob([...parts, ...central, end], { type: 'application/zip' });
}

// Apre uno ZIP non fidato. I nomi interni servono solo come chiavi.
export async function openZip(blob) {
  const broken = () => new Error('Il file ZIP è danneggiato.');
  const read = async (start, length) => {
    if (start < 0 || start + length > blob.size) throw broken();
    return new Uint8Array(await blob.slice(start, start + length).arrayBuffer());
  };
  const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tail = await read(Math.max(0, blob.size - 65557), Math.min(blob.size, 65557));
  let at = tail.length - 22;
  while (at >= 0 && view(tail).getUint32(at, true) !== 0x06054b50) at--;
  if (at < 0) throw new Error('Il file non è uno ZIP valido.');
  const size = view(tail).getUint32(at + 12, true);
  if (size > 20_000_000) throw broken();
  const directory = await read(view(tail).getUint32(at + 16, true), size);
  const d = view(directory);
  const entries = new Map();
  for (let p = 0; p < directory.length;) {
    if (p + 46 > directory.length || d.getUint32(p, true) !== 0x02014b50) throw broken();
    const nameEnd = p + 46 + d.getUint16(p + 28, true);
    const next = nameEnd + d.getUint16(p + 30, true) + d.getUint16(p + 32, true);
    if (next > directory.length || entries.size >= MAX_ENTRIES) throw broken();
    entries.set(new TextDecoder().decode(directory.subarray(p + 46, nameEnd)), {
      plain: d.getUint16(p + 10, true) === 0 && !(d.getUint16(p + 8, true) & 1),
      crc: d.getUint32(p + 16, true), packed: d.getUint32(p + 20, true), size: d.getUint32(p + 24, true), offset: d.getUint32(p + 42, true),
    });
    p = next;
  }
  return {
    has: (name) => entries.has(name),
    async read(name, maxSize) {
      const entry = entries.get(name);
      if (!entry) return null;
      if (!entry.plain || entry.packed !== entry.size) throw new Error("Usa il file esportato dall'app così com'è, senza ricomprimerlo.");
      if (entry.size > maxSize) throw new Error('Il file contiene un elemento troppo grande.');
      const header = view(await read(entry.offset, 30));
      if (header.getUint32(0, true) !== 0x04034b50) throw broken();
      const data = await read(entry.offset + 30 + header.getUint16(26, true) + header.getUint16(28, true), entry.size);
      if (crc32(data) !== entry.crc) throw broken();
      return data;
    },
  };
}
