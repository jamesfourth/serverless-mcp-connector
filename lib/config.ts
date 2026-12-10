export type AgentProviderName = 'mock' | 'openai' | 'anthropic' | 'gemini' | 'webhook';
export type StorageProviderName = 'auto' | 'vercel-blob' | 'r2' | 'local';
export type ResolvedStorageProvider = 'vercel-blob' | 'r2' | 'local';

export interface ConnectorConfig {
  serverName: string;
  serverVersion: string;
  isProduction: boolean;
  auth: {
    apiKey: string | undefined;
    allowPublic: boolean;
    corsOrigin: string;
  };
  agent: {
    provider: AgentProviderName;
    model: string | undefined;
    apiKey: string | undefined;
    baseUrl: string | undefined;
    webhookUrl: string | undefined;
    defaultSystemPrompt: string | undefined;
    timeoutMs: number;
  };
  storage: {
    configuredProvider: StorageProviderName;
    resolvedProvider: ResolvedStorageProvider;
    prefix: string;
    artifactThresholdBytes: number;
    vercelBlob: {
      token: string | undefined;
      apiUrl: string;
    };
    r2: {
      endpoint: string | undefined;
      accessKeyId: string | undefined;
      secretAccessKey: string | undefined;
      bucketName: string | undefined;
      region: string;
    };
    local: {
      dir: string;
    };
  };
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return fallback;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function trimOptional(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseAgentProvider(value: string | undefined): AgentProviderName {
  const normalized = (value ?? 'mock').trim().toLowerCase();
  if (
    normalized === 'mock' ||
    normalized === 'openai' ||
    normalized === 'anthropic' ||
    normalized === 'gemini' ||
    normalized === 'webhook'
  ) {
    return normalized;
  }
  throw new Error(
    `Unsupported AGENT_PROVIDER "${value}". Expected one of: mock, openai, anthropic, gemini, webhook.`,
  );
}

function parseStorageProvider(value: string | undefined): StorageProviderName {
  const normalized = (value ?? 'auto').trim().toLowerCase();
  if (
    normalized === 'auto' ||
    normalized === 'vercel-blob' ||
    normalized === 'r2' ||
    normalized === 'local'
  ) {
    return normalized;
  }
  throw new Error(
    `Unsupported STORAGE_PROVIDER "${value}". Expected one of: auto, vercel-blob, r2, local.`,
  );
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): ConnectorConfig {
  const isProduction =
    env.VERCEL_ENV === 'production' ||
    (env.NODE_ENV === 'production' && env.VERCEL_ENV !== 'development');

  const apiKey = trimOptional(env.MCP_API_KEY);
  const allowPublic = parseBool(env.MCP_ALLOW_PUBLIC, !isProduction && !apiKey);

  const blobToken = trimOptional(env.BLOB_READ_WRITE_TOKEN);
  const r2AccountId = trimOptional(env.R2_ACCOUNT_ID);
  const r2Endpoint =
    trimOptional(env.R2_ENDPOINT) ??
    (r2AccountId ? `https://${r2AccountId}.r2.cloudflarestorage.com` : undefined);
  const r2AccessKeyId = trimOptional(env.R2_ACCESS_KEY_ID);
  const r2SecretAccessKey = trimOptional(env.R2_SECRET_ACCESS_KEY);
  const r2BucketName = trimOptional(env.R2_BUCKET_NAME);
  const hasR2Config = Boolean(r2Endpoint && r2AccessKeyId && r2SecretAccessKey && r2BucketName);

  const configuredProvider = parseStorageProvider(env.STORAGE_PROVIDER);
  let resolvedProvider: ResolvedStorageProvider;
  if (configuredProvider === 'auto') {
    if (blobToken) {
      resolvedProvider = 'vercel-blob';
    } else if (hasR2Config) {
      resolvedProvider = 'r2';
    } else {
      resolvedProvider = 'local';
    }
  } else {
    resolvedProvider = configuredProvider;
  }

  const defaultLocalDir = env.VERCEL ? '/tmp/mcp-connector-storage' : '.data/storage';
  const rawPrefix = trimOptional(env.STORAGE_PREFIX) ?? 'mcp-connector';
  const cleanPrefix = rawPrefix.replace(/^\/+|\/+$/g, '');

  return {
    serverName: trimOptional(env.MCP_SERVER_NAME) ?? 'serverless-mcp-connector',
    serverVersion: '1.0.0', // x-release-please-version
    isProduction,
    auth: {
      apiKey,
      allowPublic,
      corsOrigin: trimOptional(env.MCP_CORS_ORIGIN) ?? '*',
    },
    agent: {
      provider: parseAgentProvider(env.AGENT_PROVIDER),
      model: trimOptional(env.AGENT_MODEL),
      apiKey: trimOptional(env.AGENT_API_KEY),
      baseUrl: trimOptional(env.AGENT_BASE_URL),
      webhookUrl: trimOptional(env.AGENT_WEBHOOK_URL),
      defaultSystemPrompt: trimOptional(env.AGENT_SYSTEM_PROMPT),
      timeoutMs: parsePositiveInt(env.AGENT_TIMEOUT_MS, 45_000),
    },
    storage: {
      configuredProvider,
      resolvedProvider,
      prefix: cleanPrefix,
      artifactThresholdBytes: parsePositiveInt(env.ARTIFACT_INLINE_THRESHOLD_BYTES, 16_384),
      vercelBlob: {
        token: blobToken,
        apiUrl: (trimOptional(env.BLOB_API_URL) ?? 'https://blob.vercel-storage.com').replace(
          /\/+$/,
          '',
        ),
      },
      r2: {
        endpoint: r2Endpoint?.replace(/\/+$/, ''),
        accessKeyId: r2AccessKeyId,
        secretAccessKey: r2SecretAccessKey,
        bucketName: r2BucketName,
        region: trimOptional(env.R2_REGION) ?? 'auto',
      },
      local: {
        dir: trimOptional(env.LOCAL_STORAGE_DIR) ?? defaultLocalDir,
      },
    },
  };
}
