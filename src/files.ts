import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

/** Files the activity readers open are small; anything bigger is not what they expect. */
export const MAX_SMALL_FILE = 1024 * 1024;

/**
 * Opens a file for reading without ever blocking on it: `O_NONBLOCK`, so a
 * FIFO or a device found where a JSON file should be does not hang the
 * caller (and with it every later refresh), then refuses anything that is
 * not a regular file.
 */
async function openRegular(path: string) {
  const fh = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`${path}: not a regular file`);
    return { fh, size: st.size };
  } catch (e) {
    await fh.close();
    throw e;
  }
}

/** A whole small regular file as UTF-8; throws when it is bigger than `maxBytes`. */
export async function readSmallFile(path: string, maxBytes = MAX_SMALL_FILE): Promise<string> {
  const { fh, size } = await openRegular(path);
  try {
    if (size > maxBytes) throw new Error(`${path}: larger than ${maxBytes} bytes`);
    const buf = Buffer.alloc(size);
    const { bytesRead } = await fh.read(buf, 0, size, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

/**
 * The last `bytes` of a regular file, whole lines only. One byte before the
 * cut is read too: when it is a newline, the first line in the window is
 * complete and kept; otherwise that half line is dropped. Only the bytes
 * actually read are decoded (the file may shrink meanwhile).
 */
export async function readTail(path: string, bytes: number): Promise<string> {
  return (await readTailInfo(path, bytes)).text;
}

/** `readTail`, also telling whether the tail is the whole file (`whole`): then nothing came before its first line. */
export async function readTailInfo(path: string, bytes: number): Promise<{ text: string; whole: boolean }> {
  const { fh, size } = await openRegular(path);
  try {
    const start = Math.max(0, size - bytes - 1);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    return start === 0 ? { text, whole: true } : { text: text.slice(text.indexOf('\n') + 1), whole: false };
  } finally {
    await fh.close();
  }
}

/** True when an fs error means the path is not there (a missing parent included). */
export function isMissing(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}
