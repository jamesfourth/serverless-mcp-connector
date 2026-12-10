import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { StorageAdapter, StorageListResult, StoredObject, StoredObjectMeta } from './types.js';

function normalizeKey(prefix: string, key: string): string {
  const cleanKey = key.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleanKey || cleanKey.includes('..') || cleanKey.includes('\0')) {
    throw new Error(`Invalid storage key: "${key}"`);
  }
  return prefix ? `${prefix}/${cleanKey}` : cleanKey;
}

function stripPrefix(prefix: string, fullKey: string): string {
  if (!prefix) return fullKey;
  const withSlash = `${prefix}/`;
  return fullKey.startsWith(withSlash) ? fullKey.slice(withSlash.length) : fullKey;
}

function inferContentType(key: string): string {
  if (key.endsWith('.json')) return 'application/json; charset=utf-8';
  if (key.endsWith('.md')) return 'text/markdown; charset=utf-8';
  return 'text/plain; charset=utf-8';
}

export class LocalStorageAdapter implements StorageAdapter {
  readonly provider = 'local' as const;
  private readonly baseDir: string;
  private readonly prefix: string;

  constructor(options: { dir: string; prefix?: string }) {
    this.baseDir = path.resolve(options.dir);
    this.prefix = (options.prefix ?? '').replace(/^\/+|\/+$/g, '');
  }

  private resolveSafePath(relativeKey: string): string {
    const fullKey = normalizeKey(this.prefix, relativeKey);
    const resolved = path.resolve(this.baseDir, fullKey);
    if (!resolved.startsWith(this.baseDir + path.sep) && resolved !== this.baseDir) {
      throw new Error(`Storage path escaped base directory: "${relativeKey}"`);
    }
    return resolved;
  }

  async putText(
    key: string,
    body: string,
    contentType = inferContentType(key),
  ): Promise<StoredObjectMeta> {
    const filePath = this.resolveSafePath(key);
    await mkdir(path.dirname(filePath), { recursive: true });
    const bytes = Buffer.from(body, 'utf8');
    await writeFile(filePath, bytes);

    return {
      key: key.replace(/^\/+/, ''),
      size: bytes.byteLength,
      contentType,
      uploadedAt: new Date().toISOString(),
    };
  }

  async getText(key: string): Promise<StoredObject | null> {
    const filePath = this.resolveSafePath(key);
    try {
      const [content, info] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)]);
      return {
        key: key.replace(/^\/+/, ''),
        body: content,
        size: info.size,
        contentType: inferContentType(key),
        uploadedAt: info.mtime.toISOString(),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  async list(
    prefix = '',
    options: { limit?: number; cursor?: string } = {},
  ): Promise<StorageListResult> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const offset = options.cursor ? Math.max(Number.parseInt(options.cursor, 10) || 0, 0) : 0;
    const rootDir = this.prefix ? path.join(this.baseDir, this.prefix) : this.baseDir;
    const cleanFilter = prefix.replace(/^\/+/, '');

    const allItems: StoredObjectMeta[] = [];

    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
        throw error;
      }

      for (const entry of entries) {
        const entryPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(entryPath);
        } else if (entry.isFile()) {
          const relFromBase = path.relative(this.baseDir, entryPath).split(path.sep).join('/');
          const relKey = stripPrefix(this.prefix, relFromBase);
          if (!cleanFilter || relKey.startsWith(cleanFilter)) {
            const info = await stat(entryPath);
            allItems.push({
              key: relKey,
              size: info.size,
              contentType: inferContentType(relKey),
              uploadedAt: info.mtime.toISOString(),
            });
          }
        }
      }
    };

    await walk(rootDir);

    allItems.sort((a, b) => {
      const timeCmp = b.uploadedAt.localeCompare(a.uploadedAt);
      return timeCmp !== 0 ? timeCmp : b.key.localeCompare(a.key);
    });

    const slice = allItems.slice(offset, offset + limit);
    const nextOffset = offset + slice.length;
    const hasMore = nextOffset < allItems.length;

    return {
      items: slice,
      hasMore,
      cursor: hasMore ? String(nextOffset) : undefined,
    };
  }

  async delete(key: string): Promise<boolean> {
    const filePath = this.resolveSafePath(key);
    try {
      await rm(filePath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }
}
