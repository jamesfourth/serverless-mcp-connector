import { createHash, timingSafeEqual } from 'node:crypto';
import type { ConnectorConfig } from './config.ts';

export interface AuthResult {
  authorized: boolean;
  mode: 'bearer' | 'public';
  status?: number;
  error?: string;
}

/**
 * Constant-time string comparison using SHA-256 digests to avoid leaking key length.
 */
export function safeEqualSecret(candidate: string, expected: string): boolean {
  const a = createHash('sha256').update(candidate, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export function extractApiKey(headers: Headers): string | undefined {
  const authHeader = headers.get('authorization');
  if (authHeader) {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match && match[1].trim().length > 0) {
      return match[1].trim();
    }
  }

  const apiKeyHeader = headers.get('x-api-key');
  if (apiKeyHeader && apiKeyHeader.trim().length > 0) {
    return apiKeyHeader.trim();
  }

  return undefined;
}

export function authenticateRequest(request: Request, config: ConnectorConfig): AuthResult {
  const expectedKey = config.auth.apiKey;

  if (!expectedKey) {
    if (config.auth.allowPublic) {
      return { authorized: true, mode: 'public' };
    }
    return {
      authorized: false,
      mode: 'bearer',
      status: 503,
      error:
        'Server authentication is not configured. Set MCP_API_KEY or explicitly enable MCP_ALLOW_PUBLIC=true for local development.',
    };
  }

  const provided = extractApiKey(request.headers);
  if (!provided) {
    if (config.auth.allowPublic) {
      return { authorized: true, mode: 'public' };
    }
    return {
      authorized: false,
      mode: 'bearer',
      status: 401,
      error: 'Missing Bearer token. Provide Authorization: Bearer <MCP_API_KEY> or x-api-key header.',
    };
  }

  if (!safeEqualSecret(provided, expectedKey)) {
    return {
      authorized: false,
      mode: 'bearer',
      status: 401,
      error: 'Invalid API key.',
    };
  }

  return { authorized: true, mode: 'bearer' };
}

export function buildCorsHeaders(request: Request, config: ConnectorConfig): Record<string, string> {
  const configured = config.auth.corsOrigin;
  let allowOrigin = '*';

  if (configured !== '*') {
    const requestOrigin = request.headers.get('origin');
    const allowedList = configured
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);

    if (requestOrigin && allowedList.includes(requestOrigin)) {
      allowOrigin = requestOrigin;
    } else if (allowedList.length > 0) {
      allowOrigin = allowedList[0];
    }
  }

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Accept, Authorization, X-API-Key, Mcp-Session-Id, MCP-Protocol-Version',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id, MCP-Protocol-Version',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
