import { encodeRfc3986, signAwsV4 } from './sigv4.js';
import type { StorageAdapter, StorageListResult, StoredObject, StoredObjectMeta } from './types.js';

export interface R2StorageOptions {
  endpoint: string;
  bucketName: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  prefix?: string;
  fetchImpl?: typeof fetch;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return match ? decodeXmlEntities(match[1].trim()) : undefined;
}

function inferContentType(key: string): string {
  if (key.endsWith('.json')) return 'application/json; charset=utf-8';
  if (key.endsWith('.md')) return 'text/markdown; charset=utf-8';
  return 'text/plain; charset=utf-8';
}

export class R2StorageAdapter implements StorageAdapter {
  readonly provider = 'r2' as const;
  private readonly endpoint: string;
  private readonly bucketName: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly region: string;
  private readonly prefix: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: R2StorageOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/, '');
    this.bucketName = options.bucketName;
    this.accessKeyId = options.accessKeyId;
    this.secretAccessKey = options.secretAccessKey;
    this.region = options.region ?? 'auto';
    this.prefix = (options.prefix ?? '').replace(/^\/+|\/+$/g, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private fullKey(key: string): string {
    const cleanKey = key.replace(/^\/+/, '');
    if (!cleanKey || cleanKey.includes('..') || cleanKey.includes('\0')) {
      throw new Error(`Invalid storage key: "${key}"`);
    }
    return this.prefix ? `${this.prefix}/${cleanKey}` : cleanKey;
  }

  private stripPrefix(fullKey: string): string {
    if (!this.prefix) return fullKey;
    const withSlash = `${this.prefix}/`;
    return fullKey.startsWith(withSlash) ? fullKey.slice(withSlash.length) : fullKey;
  }

  private objectUrl(fullKey: string): string {
    const encodedKey = fullKey
      .split('/')
      .map((seg) => encodeRfc3986(seg))
      .join('/');
    return `${this.endpoint}/${encodeRfc3986(this.bucketName)}/${encodedKey}`;
  }

  private async signedFetch(
    method: string,
    url: string,
    options: { headers?: Record<string, string>; body?: string } = {},
  ): Promise<Response> {
    const signed = signAwsV4({
      method,
      url,
      headers: options.headers,
      body: options.body,
      credentials: {
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
        region: this.region,
        service: 's3',
      },
    });

    return this.fetchImpl(url, {
      method,
      headers: signed.headers,
      body: options.body,
    });
  }

  async putText(
    key: string,
    body: string,
    contentType = inferContentType(key),
  ): Promise<StoredObjectMeta> {
    const full = this.fullKey(key);
    const url = this.objectUrl(full);
    const response = await this.signedFetch('PUT', url, {
      headers: { 'content-type': contentType },
      body,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`R2 PUT failed (${response.status}): ${errorText || response.statusText}`);
    }

    return {
      key: key.replace(/^\/+/, ''),
      size: Buffer.byteLength(body, 'utf8'),
      contentType,
      uploadedAt: new Date().toISOString(),
    };
  }

  async getText(key: string): Promise<StoredObject | null> {
    const full = this.fullKey(key);
    const url = this.objectUrl(full);
    const response = await this.signedFetch('GET', url);

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`R2 GET failed (${response.status}): ${errorText || response.statusText}`);
    }

    const body = await response.text();
    const contentType = response.headers.get('content-type') ?? inferContentType(key);
    const lastModified = response.headers.get('last-modified');

    return {
      key: key.replace(/^\/+/, ''),
      body,
      size: Buffer.byteLength(body, 'utf8'),
      contentType,
      uploadedAt: lastModified ? new Date(lastModified).toISOString() : new Date().toISOString(),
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

    const url = new URL(`${this.endpoint}/${encodeRfc3986(this.bucketName)}`);
    url.searchParams.set('list-type', '2');
    url.searchParams.set('max-keys', String(limit));
    if (effectivePrefix) {
      url.searchParams.set('prefix', effectivePrefix);
    }
    if (options.cursor) {
      url.searchParams.set('continuation-token', options.cursor);
    }

    const response = await this.signedFetch('GET', url.toString());
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`R2 LIST failed (${response.status}): ${errorText || response.statusText}`);
    }

    const xml = await response.text();
    const items: StoredObjectMeta[] = [];
    const contentBlocks = xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? [];

    for (const block of contentBlocks) {
      const rawKey = extractXmlTag(block, 'Key');
      if (!rawKey) continue;
      const relKey = this.stripPrefix(rawKey);
      const sizeStr = extractXmlTag(block, 'Size') ?? '0';
      const lastModified = extractXmlTag(block, 'LastModified') ?? new Date().toISOString();

      items.push({
        key: relKey,
        size: Number.parseInt(sizeStr, 10) || 0,
        contentType: inferContentType(relKey),
        uploadedAt: lastModified,
      });
    }

    items.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));

    const isTruncated = extractXmlTag(xml, 'IsTruncated') === 'true';
    const nextToken = extractXmlTag(xml, 'NextContinuationToken');

    return {
      items,
      hasMore: isTruncated,
      cursor: isTruncated ? nextToken : undefined,
    };
  }

  async delete(key: string): Promise<boolean> {
    const full = this.fullKey(key);
    const url = this.objectUrl(full);
    const response = await this.signedFetch('DELETE', url);

    if (response.status === 404) {
      return false;
    }

    if (!response.ok && response.status !== 204) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`R2 DELETE failed (${response.status}): ${errorText || response.statusText}`);
    }

    return true;
  }
}
