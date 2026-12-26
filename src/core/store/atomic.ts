// Replace a file so readers see the old content or the new, never a mix.
import { closeSync, fsyncSync, openSync, renameSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

/**
 * Writes a file atomically: to a temporary file first, then renamed over it.
 * @param path The file to replace.
 * @param text Its new content.
 */
export function writeFileAtomic(path: string, text: string): void {
  // A unique name per writer, so two writers never rename each other's file.
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(temporary, 'w');
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}
