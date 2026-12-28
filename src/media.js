import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

// I file arrivano già cifrati dal browser: qui sono solo byte senza significato.
export const MEDIA_DIR = path.resolve(process.env.MEDIA_DIR || '/data/media');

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
