// ZIP minimale, senza compressione: foto e video sono già compressi e, in lettura,
// rifiutare i dati compressi esclude in partenza le "zip bomb".
import { crc32 } from 'node:zlib';

const UTF8 = 0x0800;
const MAX_ENTRIES = 65000;
export const MAX_ZIP_BYTES = 4_000_000_000; // oltre servirebbe il formato ZIP64
export class ZipError extends Error {}

// entries: iterabile asincrono di { name, data }. Produce i pezzi del file ZIP.
export async function* createZip(entries) {
  const central = [];
  let offset = 0;
  for await (const { name, data } of entries) {
    const nameBytes = Buffer.from(name);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(UTF8, 2);
    common.writeUInt16LE(0x21, 8); // data fissa: 1 gennaio 1980
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(nameBytes.length, 22);
    const position = Buffer.alloc(14);
    position.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00', 'latin1'), common, position, nameBytes]));
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, nameBytes]);
    offset += local.length + data.length;
    if (offset > MAX_ZIP_BYTES || central.length > MAX_ENTRIES) throw new ZipError('Esportazione troppo grande.');
    yield local;
    yield data;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  yield directory;
  yield end;
}

// Apre uno ZIP non fidato. I nomi interni servono solo come chiavi, mai come percorsi su disco.
export async function openZip(file) {
  const { size } = await file.stat();
  const read = async (position, length) => {
    if (position < 0 || length < 0 || position + length > size) throw new ZipError('ZIP danneggiato.');
    const buffer = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const { bytesRead } = await file.read(buffer, done, length - done, position + done);
      if (!bytesRead) throw new ZipError('ZIP danneggiato.');
      done += bytesRead;
    }
    return buffer;
  };
  const tailLength = Math.min(size, 65557);
  const tail = await read(size - tailLength, tailLength);
  const at = tail.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (at < 0 || at + 22 > tail.length) throw new ZipError('Il file non è uno ZIP valido.');
  const directorySize = tail.readUInt32LE(at + 12);
  if (directorySize > 20_000_000) throw new ZipError('ZIP non valido.');
  const directory = await read(tail.readUInt32LE(at + 16), directorySize);

  const entries = new Map();
  for (let p = 0; p < directory.length;) {
    if (p + 46 > directory.length || directory.readUInt32LE(p) !== 0x02014b50) throw new ZipError('ZIP danneggiato.');
    const nameLength = directory.readUInt16LE(p + 28);
    const next = p + 46 + nameLength + directory.readUInt16LE(p + 30) + directory.readUInt16LE(p + 32);
    if (next > directory.length) throw new ZipError('ZIP danneggiato.');
    entries.set(directory.toString('utf8', p + 46, p + 46 + nameLength), {
      plain: directory.readUInt16LE(p + 10) === 0 && !(directory.readUInt16LE(p + 8) & 1),
      crc: directory.readUInt32LE(p + 16),
      packed: directory.readUInt32LE(p + 20),
      size: directory.readUInt32LE(p + 24),
      offset: directory.readUInt32LE(p + 42),
    });
    if (entries.size > MAX_ENTRIES) throw new ZipError('ZIP con troppi file.');
    p = next;
  }
  return {
    sizeOf: (name) => entries.get(name)?.size,
    async read(name, maxSize) {
      const entry = entries.get(name);
      if (!entry) return null;
      if (!entry.plain || entry.packed !== entry.size) {
        throw new ZipError("Usa il file esportato dall'app così com'è, senza ricomprimerlo.");
      }
      if (entry.size > maxSize) throw new ZipError('Il file contiene un elemento troppo grande.');
      const header = await read(entry.offset, 30);
      if (header.readUInt32LE(0) !== 0x04034b50) throw new ZipError('ZIP danneggiato.');
      const data = await read(entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28), entry.size);
      if (crc32(data) !== entry.crc) throw new ZipError('ZIP danneggiato.');
      return data;
    },
  };
}
