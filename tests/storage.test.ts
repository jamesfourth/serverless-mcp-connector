import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../lib/config.ts';
import { createStorageAdapter } from '../lib/storage/index.ts';
import { LocalStorageAdapter } from '../lib/storage/local.ts';
import { R2StorageAdapter } from '../lib/storage/r2.ts';
import { signAwsV4 } from '../lib/storage/sigv4.ts';
import { VercelBlobStorageAdapter } from '../lib/storage/vercel-blob.ts';

test('loadConfig and createStorageAdapter resolve vercel-blob -> r2 -> local and validate credentials', () => {
  const blobCfg = loadConfig({
    BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_test',
    R2_ACCOUNT_ID: 'acct123',
    R2_ACCESS_KEY_ID: 'ak',
    R2_SECRET_ACCESS_KEY: 'sk',
    R2_BUCKET_NAME: 'bucket',
  });
  assert.equal(blobCfg.storage.resolvedProvider, 'vercel-blob');
  assert.equal(createStorageAdapter(blobCfg).provider, 'vercel-blob');

  const r2Cfg = loadConfig({
    R2_ACCOUNT_ID: 'acct123',
    R2_ACCESS_KEY_ID: 'ak',
    R2_SECRET_ACCESS_KEY: 'sk',
    R2_BUCKET_NAME: 'bucket',
  });
  assert.equal(r2Cfg.storage.resolvedProvider, 'r2');
  assert.equal(r2Cfg.storage.r2.endpoint, 'https://acct123.r2.cloudflarestorage.com');
  assert.equal(createStorageAdapter(r2Cfg).provider, 'r2');

  const localCfg = loadConfig({});
  assert.equal(localCfg.storage.resolvedProvider, 'local');
  assert.equal(createStorageAdapter(localCfg).provider, 'local');

  assert.throws(
    () => createStorageAdapter(loadConfig({ STORAGE_PROVIDER: 'vercel-blob' })),
    /requires BLOB_READ_WRITE_TOKEN/,
  );
  assert.throws(
    () => createStorageAdapter(loadConfig({ STORAGE_PROVIDER: 'r2' })),
    /requires R2_ENDPOINT/,
  );
  assert.throws(
    () => loadConfig({ STORAGE_PROVIDER: 's3-invalid' }),
    /Unsupported STORAGE_PROVIDER/,
  );
});

test('LocalStorageAdapter supports put/get/list/pagination/delete and blocks path traversal', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'mcp-storage-test-'));
  try {
    const storage = new LocalStorageAdapter({ dir: tempDir, prefix: 'connector' });

    const putMeta = await storage.putText('runs/run_1.json', JSON.stringify({ ok: true }));
    assert.equal(putMeta.key, 'runs/run_1.json');
    assert.ok(putMeta.size > 0);

    await storage.putText('runs/run_2.json', JSON.stringify({ ok: 2 }));
    await storage.putText('artifacts/run_1.md', '# Hello artifact');

    const fetched = await storage.getText('runs/run_1.json');
    assert.ok(fetched);
    assert.deepEqual(JSON.parse(fetched.body), { ok: true });

    const page1 = await storage.list('runs/', { limit: 1 });
    assert.equal(page1.items.length, 1);
    assert.equal(page1.hasMore, true);
    assert.ok(page1.cursor);

    const page2 = await storage.list('runs/', { limit: 1, cursor: page1.cursor });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.hasMore, false);

    const deleted = await storage.delete('runs/run_1.json');
    assert.equal(deleted, true);
    assert.equal(await storage.getText('runs/run_1.json'), null);
    assert.equal(await storage.delete('runs/run_1.json'), false);

    await assert.rejects(() => storage.getText('../escape.txt'), /Invalid storage key/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('signAwsV4 generates valid deterministic AWS Signature Version 4 headers', () => {
  const signed = signAwsV4({
    method: 'PUT',
    url: 'https://acct.r2.cloudflarestorage.com/my-bucket/mcp-connector/runs/run_1.json',
    headers: { 'content-type': 'application/json' },
    body: '{"hello":"world"}',
    credentials: {
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'auto',
      service: 's3',
    },
    now: new Date('2026-12-05T12:00:00.000Z'),
  });

  assert.equal(signed.amzDate, '20261205T120000Z');
  assert.match(
    signed.headers.authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20261205\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
  );
  assert.equal(signed.headers['x-amz-date'], '20261205T120000Z');
  assert.equal(signed.headers['x-amz-content-sha256'].length, 64);
});

test('R2StorageAdapter executes signed PUT, GET, LIST V2 XML, DELETE, and propagates HTTP errors', async () => {
  const calls: Array<{ method: string; url: string; auth: string | null }> = [];
  const store = new Map<string, string>();

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    calls.push({ method, url, auth: headers.get('authorization') });

    const parsed = new URL(url);
    if (method === 'PUT') {
      const key = parsed.pathname.replace(/^\/my-bucket\//, '');
      store.set(key, String(init?.body ?? ''));
      return new Response(null, { status: 200 });
    }

    if (method === 'GET' && parsed.searchParams.get('list-type') === '2') {
      const prefix = parsed.searchParams.get('prefix') ?? '';
      const contents = Array.from(store.entries())
        .filter(([key]) => key.startsWith(prefix))
        .map(
          ([key, body]) =>
            `<Contents><Key>${key}</Key><LastModified>2026-12-05T12:00:00.000Z</LastModified><Size>${Buffer.byteLength(body)}</Size></Contents>`,
        )
        .join('');
      const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`;
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
    }

    if (method === 'GET') {
      const key = parsed.pathname.replace(/^\/my-bucket\//, '');
      const val = store.get(key);
      if (val === undefined) return new Response('NotFound', { status: 404 });
      return new Response(val, { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (method === 'DELETE') {
      const key = parsed.pathname.replace(/^\/my-bucket\//, '');
      store.delete(key);
      return new Response(null, { status: 204 });
    }

    return new Response('Bad Request', { status: 400 });
  };

  const r2 = new R2StorageAdapter({
    endpoint: 'https://acct.r2.cloudflarestorage.com',
    bucketName: 'my-bucket',
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: 'secret',
    prefix: 'mcp-connector',
    fetchImpl: mockFetch,
  });

  await r2.putText('runs/run_r2.json', '{"r2":true}');
  const obj = await r2.getText('runs/run_r2.json');
  assert.ok(obj);
  assert.equal(obj.body, '{"r2":true}');

  const listed = await r2.list('runs/');
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].key, 'runs/run_r2.json');

  assert.equal(await r2.delete('runs/run_r2.json'), true);
  assert.equal(await r2.getText('runs/run_r2.json'), null);
  assert.ok(calls.every((call) => call.auth?.startsWith('AWS4-HMAC-SHA256 ')));

  const failingR2 = new R2StorageAdapter({
    endpoint: 'https://acct.r2.cloudflarestorage.com',
    bucketName: 'my-bucket',
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: 'secret',
    fetchImpl: async () => new Response('AccessDenied', { status: 403 }),
  });
  await assert.rejects(() => failingR2.putText('runs/fail.json', '{}'), /R2 PUT failed \(403\)/);
  await assert.rejects(() => failingR2.getText('runs/fail.json'), /R2 GET failed \(403\)/);
  await assert.rejects(() => failingR2.list('runs/'), /R2 LIST failed \(403\)/);
  await assert.rejects(() => failingR2.delete('runs/fail.json'), /R2 DELETE failed \(403\)/);
});

test('VercelBlobStorageAdapter executes PUT, LIST, GET, DELETE, and propagates HTTP errors', async () => {
  const blobs = new Map<string, { url: string; pathname: string; body: string }>();

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), 'Bearer blob-token-xyz');

    const parsed = new URL(url);

    if (method === 'PUT') {
      const pathname = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
      const blobUrl = `https://public.blob.vercel-storage.com/${pathname}`;
      blobs.set(pathname, { url: blobUrl, pathname, body: String(init?.body ?? '') });
      return new Response(JSON.stringify({ url: blobUrl, pathname }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (method === 'POST' && parsed.pathname === '/delete') {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { urls: string[] };
      for (const [key, value] of blobs.entries()) {
        if (payload.urls.includes(value.url)) blobs.delete(key);
      }
      return new Response(null, { status: 200 });
    }

    if (method === 'GET' && parsed.origin === 'https://public.blob.vercel-storage.com') {
      const pathname = parsed.pathname.replace(/^\/+/, '');
      const entry = blobs.get(pathname);
      if (!entry) return new Response('Not found', { status: 404 });
      return new Response(entry.body, { status: 200 });
    }

    if (method === 'GET') {
      const prefix = parsed.searchParams.get('prefix') ?? '';
      const matched = Array.from(blobs.values())
        .filter((b) => b.pathname.startsWith(prefix))
        .map((b) => ({
          url: b.url,
          pathname: b.pathname,
          size: Buffer.byteLength(b.body),
          uploadedAt: '2026-12-05T12:00:00.000Z',
        }));
      return new Response(JSON.stringify({ blobs: matched, hasMore: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response('Unsupported', { status: 400 });
  };

  const blobAdapter = new VercelBlobStorageAdapter({
    token: 'blob-token-xyz',
    prefix: 'mcp-connector',
    fetchImpl: mockFetch,
  });

  const meta = await blobAdapter.putText('artifacts/run_b1.md', '# Blob artifact');
  assert.match(meta.url ?? '', /mcp-connector\/artifacts\/run_b1\.md/);

  const got = await blobAdapter.getText('artifacts/run_b1.md');
  assert.equal(got?.body, '# Blob artifact');

  const listed = await blobAdapter.list('artifacts/');
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].key, 'artifacts/run_b1.md');

  assert.equal(await blobAdapter.delete('artifacts/run_b1.md'), true);
  assert.equal(await blobAdapter.delete('artifacts/run_b1.md'), false);
  assert.equal(await blobAdapter.getText('artifacts/run_b1.md'), null);

  const failingBlob = new VercelBlobStorageAdapter({
    token: 'blob-token-xyz',
    fetchImpl: async () => new Response('Forbidden', { status: 403 }),
  });
  await assert.rejects(() => failingBlob.putText('runs/x.json', '{}'), /Vercel Blob PUT failed/);
  await assert.rejects(() => failingBlob.list('runs/'), /Vercel Blob LIST failed/);
});
