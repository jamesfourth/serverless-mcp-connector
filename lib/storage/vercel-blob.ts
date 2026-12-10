import type { StorageAdapter, StorageListResult, StoredObject, StoredObjectMeta } from './types.js';

export interface VercelBlobStorageOptions {
  token: string;
  apiUrl?: string;
  prefix?: string;
  fetchImpl?: typeof fetch;
}

interface VercelBlobListResponse {
  blobs: Array<{
    url: string;
    downloadUrl?: string;
    pathname: string;
    size: number;
    uploadedAt: string;
  }>;
  cursor?: string;
  hasMore: boolean;
}

interface VercelBlobPutResponse {
  url: string;
  downloadUrl?: string;
  pathname: string;
  contentType?: string;
}

const VERCEL_BLOB_API_VERSION = '7';

function inferContentType(key: string): string {
  if (key.endsWith('.json')) return 'application/json; charset=utf-8';
  if (key.endsWith('.md')) return 'text/markdown; charset=utf-8';
  return 'text/plain; charset=utf-8';
}

/**
 * Zero-dependency Vercel Blob REST API adapter.
 * Uses deterministic pathnames (addRandomSuffix=0, allowOverwrite=1) so keys
 * map cleanly to MCP resource URIs without needing an extra index database.
 */
export class VercelBlobStorageAdapter implements StorageAdapter {
  readonly provider = 'vercel-blob' as const;
  private readonly token: string;
  private readonly apiUrl: string;
  private readonly prefix: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: VercelBlobStorageOptions) {
    this.token = options.token;
    this.apiUrl = (options.apiUrl ?? 'https://blob.vercel-storage.com').replace(/\/+$/, '');
    this.prefix = (options.prefix ?? '').replace(/^\/+|\/+$/g, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private fullPathname(key: string): string {
    const cleanKey = key.replace(/^\/+/, '');
    if (!cleanKey || cleanKey.includes('..') || cleanKey.includes('\0')) {
      throw new Error(`Invalid storage key: "${key}"`);
    }
    return this.prefix ? `${this.prefix}/${cleanKey}` : cleanKey;
  }

  private stripPrefix(pathname: string): string {
    if (!this.prefix) return pathname;
    const withSlash = `${this.prefix}/`;
    return pathname.startsWith(withSlash) ? pathname.slice(withSlash.length) : pathname;
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      authorization: `Bearer ${this.token}`,
      'x-api-version': VERCEL_BLOB_API_VERSION,
      ...extra,
    };
  }

  private async findBlobByExactPathname(
    pathname: string,
  ): Promise<VercelBlobListResponse['blobs'][number] | null> {
    const url = new URL(this.apiUrl);
    url.searchParams.set('prefix', pathname);
    url.searchParams.set('limit', '10');

    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(
        `Vercel Blob lookup failed (${response.status}): ${errorText || response.statusText}`,
      );
    }

    const data = (await response.json()) as VercelBlobListResponse;
    return data.blobs.find((blob) => blob.pathname === pathname) ?? null;
  }

  async putText(
    key: string,
    body: string,
    contentType = inferContentType(key),
  ): Promise<StoredObjectMeta> {
    const pathname = this.fullPathname(key);
    const encodedPath = pathname
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');

    const response = await this.fetchImpl(`${this.apiUrl}/${encodedPath}`, {
      method: 'PUT',
      headers: this.authHeaders({
        'content-type': contentType,
        'x-content-type': contentType,
        'x-add-random-suffix': '0',
        'x-allow-overwrite': '1',
      }),
      body,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(
        `Vercel Blob PUT failed (${response.status}): ${errorText || response.statusText}`,
      );
    }

    const result = (await response.json()) as VercelBlobPutResponse;

    return {
      key: key.replace(/^\/+/, ''),
      size: Buffer.byteLength(body, 'utf8'),
      contentType: result.contentType ?? contentType,
      uploadedAt: new Date().toISOString(),
      url: result.url,
    };
  }

  async getText(key: string): Promise<StoredObject | null> {
    const pathname = this.fullPathname(key);
    const blob = await this.findBlobByExactPathname(pathname);
    if (!blob) {
      return null;
    }

    const fetchUrl = blob.downloadUrl ?? blob.url;
    const response = await this.fetchImpl(fetchUrl, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${this.token}`,
      },
    });

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(
        `Vercel Blob download failed (${response.status}): ${errorText || response.statusText}`,
      );
    }

    const body = await response.text();
    return {
      key: key.replace(/^\/+/, ''),
      body,
      size: blob.size ?? Buffer.byteLength(body, 'utf8'),
      contentType: response.headers.get('content-type') ?? inferContentType(key),
      uploadedAt: blob.uploadedAt ?? new Date().toISOString(),
      url: blob.url,
    };
  }

  async list(
    prefix = '',
    options: { limit?: number; cursor?: string } = {},
  ): Promise<StorageListResult> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 1000);
    const cleanFilter = prefix.replace(/^\/+/, '');
    const effectivePrefix = this.prefix
      ? cleanFilter
        ? `${this.prefix}/${cleanFilter}`
        : `${this.prefix}/`
      : cleanFilter;

    const url = new URL(this.apiUrl);
    url.searchParams.set('limit', String(limit));
    if (effectivePrefix) {
      url.searchParams.set('prefix', effectivePrefix);
    }
    if (options.cursor) {
      url.searchParams.set('cursor', options.cursor);
    }

    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(
        `Vercel Blob LIST failed (${response.status}): ${errorText || response.statusText}`,
      );
    }

    const data = (await response.json()) as VercelBlobListResponse;
    const items: StoredObjectMeta[] = data.blobs.map((blob) => {
      const relKey = this.stripPrefix(blob.pathname);
      return {
        key: relKey,
        size: blob.size,
        contentType: inferContentType(relKey),
        uploadedAt: blob.uploadedAt,
        url: blob.url,
      };
    });

    items.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));

    return {
      items,
      cursor: data.cursor,
      hasMore: Boolean(data.hasMore),
    };
  }

  async delete(key: string): Promise<boolean> {
    const pathname = this.fullPathname(key);
    const blob = await this.findBlobByExactPathname(pathname);
    if (!blob) {
      return false;
    }

    const response = await this.fetchImpl(`${this.apiUrl}/delete`, {
      method: 'POST',
      headers: this.authHeaders({
        'content-type': 'application/json',
      }),
      body: JSON.stringify({ urls: [blob.url] }),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(
        `Vercel Blob DELETE failed (${response.status}): ${errorText || response.statusText}`,
      );
    }

    return true;
  }
}
