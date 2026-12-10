import type { ConnectorConfig } from '../config.ts';
import { LocalStorageAdapter } from './local.ts';
import { R2StorageAdapter } from './r2.ts';
import { VercelBlobStorageAdapter } from './vercel-blob.ts';
import type { StorageAdapter } from './types.ts';

export function createStorageAdapter(
  config: ConnectorConfig,
  options: { fetchImpl?: typeof fetch } = {},
): StorageAdapter {
  const { storage } = config;

  switch (storage.resolvedProvider) {
    case 'vercel-blob': {
      if (!storage.vercelBlob.token) {
        throw new Error(
          'STORAGE_PROVIDER=vercel-blob requires BLOB_READ_WRITE_TOKEN to be set as a separate environment variable (added automatically when linking a Vercel Blob store).',
        );
      }
      return new VercelBlobStorageAdapter({
        token: storage.vercelBlob.token,
        apiUrl: storage.vercelBlob.apiUrl,
        prefix: storage.prefix,
        fetchImpl: options.fetchImpl,
      });
    }

    case 'r2': {
      const { endpoint, bucketName, accessKeyId, secretAccessKey, region } = storage.r2;
      if (!endpoint || !bucketName || !accessKeyId || !secretAccessKey) {
        throw new Error(
          'STORAGE_PROVIDER=r2 requires R2_ENDPOINT (or R2_ACCOUNT_ID), R2_BUCKET_NAME, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY to each be set as separate environment variables.',
        );
      }
      return new R2StorageAdapter({
        endpoint,
        bucketName,
        accessKeyId,
        secretAccessKey,
        region,
        prefix: storage.prefix,
        fetchImpl: options.fetchImpl,
      });
    }

    case 'local': {
      return new LocalStorageAdapter({
        dir: storage.local.dir,
        prefix: storage.prefix,
      });
    }
  }
}

export type {
  ExecutionRecord,
  ExecutionUsage,
  StorageAdapter,
  StorageListResult,
  StoredObject,
  StoredObjectMeta,
} from './types.ts';
