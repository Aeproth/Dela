import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface MediaStorage {
  put(buffer: Buffer, extension: string): Promise<string>;
  get(storageKey: string): Promise<Buffer | null>;
  delete(storageKey: string): Promise<void>;
}

const SAFE_KEY_REGEX = /^[a-f0-9-]+\.(png|jpg|webp)$/;

export class LocalMediaStorage implements MediaStorage {
  constructor(private readonly baseDir: string) {}

  private resolveSafePath(storageKey: string): string {
    if (!SAFE_KEY_REGEX.test(storageKey)) {
      throw new Error('Invalid storage key');
    }
    const resolved = path.resolve(this.baseDir, storageKey);
    const baseResolved = path.resolve(this.baseDir);
    if (!resolved.startsWith(baseResolved + path.sep)) {
      throw new Error('Path traversal rejected');
    }
    return resolved;
  }

  public async put(buffer: Buffer, extension: string): Promise<string> {
    await fs.mkdir(this.baseDir, { recursive: true });
    const storageKey = `${crypto.randomUUID()}.${extension}`;
    const targetPath = this.resolveSafePath(storageKey);
    await fs.writeFile(targetPath, buffer);
    return storageKey;
  }

  public async get(storageKey: string): Promise<Buffer | null> {
    try {
      const targetPath = this.resolveSafePath(storageKey);
      return await fs.readFile(targetPath);
    } catch {
      return null;
    }
  }

  public async delete(storageKey: string): Promise<void> {
    try {
      const targetPath = this.resolveSafePath(storageKey);
      await fs.unlink(targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return;
      }
      throw err;
    }
  }
}
