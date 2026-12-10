import { createAgentAdapter } from '../agent/index.js';
import type { AgentAdapter } from '../agent/types.js';
import { authenticateRequest, buildCorsHeaders } from '../auth.js';
import { loadConfig, type ConnectorConfig } from '../config.js';
import { createStorageAdapter } from '../storage/index.js';
import type { StorageAdapter } from '../storage/types.js';
import { StatelessMcpServer } from './server.js';
import { DEFAULT_PROTOCOL_VERSION, JSON_RPC_ERROR, type JsonRpcResponse } from './types.js';

export interface McpHttpHandlerOptions {
  config?: ConnectorConfig;
  agent?: AgentAdapter;
  storage?: StorageAdapter;
  env?: Record<string, string | undefined>;
}

function wantsEventStream(request: Request): boolean {
  const url = new URL(request.url);
  if (url.searchParams.get('stream') === '1' || url.searchParams.get('stream') === 'true') {
    return true;
  }
  const accept = (request.headers.get('accept') ?? '').toLowerCase();
  return accept.includes('text/event-stream') && !accept.includes('application/json');
}

function formatSsePayload(payload: JsonRpcResponse | JsonRpcResponse[]): string {
  const messages = Array.isArray(payload) ? payload : [payload];
  return messages.map((msg) => `event: message\ndata: ${JSON.stringify(msg)}\n\n`).join('');
}

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'mcp-protocol-version': DEFAULT_PROTOCOL_VERSION,
      ...extraHeaders,
    },
  });
}

/**
 * Stateless MCP Streamable HTTP endpoint handler (Web Standard Fetch API).
 * Compatible with Vercel Serverless Functions, Vercel Edge Functions, and Node 22 HTTP bridges.
 */
export async function handleMcpRequest(
  request: Request,
  options: McpHttpHandlerOptions = {},
): Promise<Response> {
  let config: ConnectorConfig;
  try {
    config = options.config ?? loadConfig(options.env);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid server configuration';
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: JSON_RPC_ERROR.INTERNAL_ERROR, message },
      }),
      {
        status: 500,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      },
    );
  }

  const corsHeaders = buildCorsHeaders(request, config);
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (method === 'GET') {
    // Per MCP Streamable HTTP spec, stateless servers without server-initiated SSE streams return 405.
    return jsonResponse(
      {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: JSON_RPC_ERROR.INVALID_REQUEST,
          message:
            'This is a stateless MCP Streamable HTTP endpoint. Send JSON-RPC 2.0 requests via HTTP POST.',
        },
      },
      405,
      {
        ...corsHeaders,
        Allow: 'POST, DELETE, OPTIONS',
      },
    );
  }

  if (method === 'DELETE') {
    const auth = authenticateRequest(request, config);
    if (!auth.authorized) {
      return jsonResponse(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: JSON_RPC_ERROR.INVALID_REQUEST, message: auth.error ?? 'Unauthorized' },
        },
        auth.status ?? 401,
        {
          ...corsHeaders,
          ...(auth.status === 401 ? { 'WWW-Authenticate': 'Bearer realm="mcp"' } : {}),
        },
      );
    }
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (method !== 'POST') {
    return jsonResponse(
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: JSON_RPC_ERROR.INVALID_REQUEST, message: `Method ${method} not allowed.` },
      },
      405,
      {
        ...corsHeaders,
        Allow: 'POST, DELETE, OPTIONS',
      },
    );
  }

  const auth = authenticateRequest(request, config);
  if (!auth.authorized) {
    return jsonResponse(
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: JSON_RPC_ERROR.INVALID_REQUEST, message: auth.error ?? 'Unauthorized' },
      },
      auth.status ?? 401,
      {
        ...corsHeaders,
        ...(auth.status === 401 ? { 'WWW-Authenticate': 'Bearer realm="mcp"' } : {}),
      },
    );
  }

  let parsedBody: unknown;
  try {
    const raw = await request.text();
    parsedBody = JSON.parse(raw);
  } catch {
    return jsonResponse(
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: JSON_RPC_ERROR.PARSE_ERROR, message: 'Malformed JSON body.' },
      },
      400,
      corsHeaders,
    );
  }

  let server: StatelessMcpServer;
  try {
    const agent = options.agent ?? createAgentAdapter(config);
    const storage = options.storage ?? createStorageAdapter(config);
    server = new StatelessMcpServer({ config, agent, storage });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Adapter initialization failed.';
    return jsonResponse(
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: JSON_RPC_ERROR.INTERNAL_ERROR, message },
      },
      500,
      corsHeaders,
    );
  }

  const useSse = wantsEventStream(request);

  if (Array.isArray(parsedBody)) {
    if (parsedBody.length === 0) {
      return jsonResponse(
        {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: JSON_RPC_ERROR.INVALID_REQUEST,
            message: 'JSON-RPC batch array must not be empty.',
          },
        },
        400,
        corsHeaders,
      );
    }

    const responses = (await Promise.all(parsedBody.map((msg) => server.handleMessage(msg)))).filter(
      (res): res is JsonRpcResponse => res !== null,
    );

    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: corsHeaders });
    }

    if (useSse) {
      return new Response(formatSsePayload(responses), {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'mcp-protocol-version': DEFAULT_PROTOCOL_VERSION,
          ...corsHeaders,
        },
      });
    }

    return jsonResponse(responses, 200, corsHeaders);
  }

  const response = await server.handleMessage(parsedBody);
  if (response === null) {
    // Notification acknowledged with 202 Accepted per MCP Streamable HTTP spec.
    return new Response(null, { status: 202, headers: corsHeaders });
  }

  if (useSse) {
    return new Response(formatSsePayload(response), {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        'mcp-protocol-version': DEFAULT_PROTOCOL_VERSION,
        ...corsHeaders,
      },
    });
  }

  return jsonResponse(response, 200, corsHeaders);
}

/**
 * Health and capability introspection handler for /api/health (never exposes secrets).
 */
export async function handleHealthRequest(
  request: Request,
  options: { config?: ConnectorConfig; env?: Record<string, string | undefined> } = {},
): Promise<Response> {
  let config: ConnectorConfig;
  try {
    config = options.config ?? loadConfig(options.env);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid server configuration';
    return new Response(
      JSON.stringify({ status: 'error', error: message }, null, 2),
      {
        status: 500,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      },
    );
  }

  const corsHeaders = buildCorsHeaders(request, config);

  if (request.method.toUpperCase() === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const authMode = config.auth.apiKey
    ? config.auth.allowPublic
      ? 'bearer-optional'
      : 'bearer-required'
    : config.auth.allowPublic
      ? 'public-dev'
      : 'unconfigured-closed';

  return new Response(
    JSON.stringify(
      {
        status: authMode === 'unconfigured-closed' ? 'degraded' : 'ok',
        service: config.serverName,
        version: config.serverVersion,
        protocol: 'mcp-streamable-http',
        protocolVersion: DEFAULT_PROTOCOL_VERSION,
        stateless: true,
        endpoints: {
          mcp: '/api/mcp',
          health: '/api/health',
        },
        auth: {
          mode: authMode,
          apiKeyConfigured: Boolean(config.auth.apiKey),
          allowPublic: config.auth.allowPublic,
        },
        agent: {
          provider: config.agent.provider,
          model: config.agent.model ?? 'provider-default',
        },
        storage: {
          configuredProvider: config.storage.configuredProvider,
          resolvedProvider: config.storage.resolvedProvider,
          prefix: config.storage.prefix,
          artifactThresholdBytes: config.storage.artifactThresholdBytes,
        },
        timestamp: new Date().toISOString(),
      },
      null,
      2,
    ),
    {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...corsHeaders,
      },
    },
  );
}
