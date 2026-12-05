import type { ResolvedStorageProvider } from '../config.ts';

export interface StoredObjectMeta {
  key: string;
  size: number;
  contentType: string;
  uploadedAt: string;
  url?: string;
}

export interface StoredObject extends StoredObjectMeta {
  body: string;
}

export interface StorageListResult {
  items: StoredObjectMeta[];
  cursor?: string;
  hasMore: boolean;
}

export interface StorageAdapter {
  readonly provider: ResolvedStorageProvider;
  putText(key: string, body: string, contentType?: string): Promise<StoredObjectMeta>;
  getText(key: string): Promise<StoredObject | null>;
  list(prefix?: string, options?: { limit?: number; cursor?: string }): Promise<StorageListResult>;
  delete(key: string): Promise<boolean>;
}

export interface ExecutionUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface ExecutionRecord {
  runId: string;
  createdAt: string;
  provider: string;
  model: string;
  latencyMs: number;
  prompt: string;
  systemPrompt?: string;
  metadata?: Record<string, unknown>;
  responseBytes: number;
  responsePreview: string;
  responseInline?: string;
  artifactOffloaded: boolean;
  artifactKey?: string;
  artifactUri?: string;
  runUri: string;
  usage?: ExecutionUsage;
  finishReason?: string;
}
