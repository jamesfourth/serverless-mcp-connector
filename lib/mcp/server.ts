import { randomBytes } from 'node:crypto';
import type { AgentAdapter } from '../agent/types.js';
import type { ConnectorConfig } from '../config.js';
import type { ExecutionRecord, StorageAdapter } from '../storage/types.js';
import {
  DEFAULT_PROTOCOL_VERSION,
  JSON_RPC_ERROR,
  SUPPORTED_PROTOCOL_VERSIONS,
  type JsonRpcErrorResponse,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpPromptDefinition,
  type McpResourceDefinition,
  type McpResourceTemplate,
  type McpToolCallResult,
  type McpToolContent,
  type McpToolDefinition,
} from './types.js';

const RUN_URI_PREFIX = 'mcp://connector/runs/';
const ARTIFACT_URI_PREFIX = 'mcp://connector/artifacts/';
const RUN_ID_PATTERN = /^[a-zA-Z0-9_-]{4,80}$/;

const TOOLS: McpToolDefinition[] = [
  {
    name: 'deliver_prompt',
    description:
      'Statelessly deliver a prompt to the configured downstream agent and return its response. Persists an execution log (and offloads large responses as an artifact) in Blob/R2 storage.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['prompt'],
      properties: {
        prompt: {
          type: 'string',
          minLength: 1,
          description: 'The prompt text to deliver to the downstream agent.',
        },
        systemPrompt: {
          type: 'string',
          description: 'Optional system prompt or instructions overriding the server default.',
        },
        model: {
          type: 'string',
          description: 'Optional model identifier override for the configured agent backend.',
        },
        temperature: {
          type: 'number',
          minimum: 0,
          maximum: 2,
          description: 'Optional sampling temperature (0 to 2).',
        },
        maxTokens: {
          type: 'integer',
          minimum: 1,
          description: 'Optional maximum output tokens.',
        },
        metadata: {
          type: 'object',
          additionalProperties: true,
          description: 'Optional caller metadata persisted alongside the execution log.',
        },
        persist: {
          type: 'boolean',
          default: true,
          description: 'Whether to persist the execution log to Blob/R2 storage (default: true).',
        },
        saveAsArtifact: {
          type: 'boolean',
          default: false,
          description:
            'Force storing the response as a separate Blob/R2 artifact even if below the size threshold.',
        },
      },
    },
    annotations: {
      title: 'Deliver Prompt to Agent',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'list_runs',
    description:
      'List recent persisted prompt/response execution logs stored in Blob/R2 with their MCP resource URIs.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 20,
          description: 'Maximum number of run logs to return (default: 20).',
        },
        cursor: {
          type: 'string',
          description: 'Optional pagination cursor from a previous list_runs call.',
        },
      },
    },
    annotations: {
      title: 'List Execution Runs',
      readOnlyHint: true,
      idempotentHint: true,
    },
  },
  {
    name: 'get_run',
    description:
      'Fetch a persisted prompt/response execution log by runId, optionally including the full offloaded artifact body.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runId'],
      properties: {
        runId: {
          type: 'string',
          description: 'Execution run identifier (e.g. run_20261205T213000Z_a1b2c3d4).',
        },
        includeArtifact: {
          type: 'boolean',
          default: true,
          description: 'Whether to also load the offloaded artifact body when present.',
        },
      },
    },
    annotations: {
      title: 'Get Execution Run',
      readOnlyHint: true,
      idempotentHint: true,
    },
  },
  {
    name: 'delete_run',
    description: 'Delete a persisted execution log and its offloaded artifact (if any) from storage.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runId'],
      properties: {
        runId: {
          type: 'string',
          description: 'Execution run identifier to remove.',
        },
      },
    },
    annotations: {
      title: 'Delete Execution Run',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    },
  },
];

const RESOURCE_TEMPLATES: McpResourceTemplate[] = [
  {
    uriTemplate: `${RUN_URI_PREFIX}{runId}`,
    name: 'Execution Run Log',
    description: 'JSON execution log recording prompt, latency, token usage, and response metadata.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: `${ARTIFACT_URI_PREFIX}{runId}`,
    name: 'Offloaded Response Artifact',
    description: 'Full Markdown/text agent response offloaded to Blob/R2 object storage.',
    mimeType: 'text/markdown',
  },
];

const PROMPTS: McpPromptDefinition[] = [
  {
    name: 'agent_handoff',
    description: 'Format a structured prompt handoff with objective, context, and expected output.',
    arguments: [
      { name: 'objective', description: 'Primary task for the downstream agent.', required: true },
      { name: 'context', description: 'Optional background context or constraints.', required: false },
      { name: 'format', description: 'Optional output format (e.g. JSON, bullet list).', required: false },
    ],
  },
];

function createRunId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:.]/g, '').slice(0, 15) + 'Z';
  const suffix = randomBytes(4).toString('hex');
  return `run_${stamp}_${suffix}`;
}

function runStorageKey(runId: string): string {
  return `runs/${runId}.json`;
}

function artifactStorageKey(runId: string): string {
  return `artifacts/${runId}.md`;
}

function validateRunId(runId: unknown): string {
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
    throw new RpcError(
      JSON_RPC_ERROR.INVALID_PARAMS,
      'Invalid "runId". Expected an alphanumeric/underscore/hyphen identifier.',
    );
  }
  return runId;
}

class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function jsonRpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

export interface StatelessMcpServerDeps {
  config: ConnectorConfig;
  agent: AgentAdapter;
  storage: StorageAdapter;
}

export class StatelessMcpServer {
  private readonly config: ConnectorConfig;
  private readonly agent: AgentAdapter;
  private readonly storage: StorageAdapter;

  constructor(deps: StatelessMcpServerDeps) {
    this.config = deps.config;
    this.agent = deps.agent;
    this.storage = deps.storage;
  }

  /**
   * Processes a single JSON-RPC 2.0 message.
   * Returns null for notifications (requests without an `id`).
   */
  async handleMessage(message: unknown): Promise<JsonRpcResponse | null> {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return jsonRpcError(null, JSON_RPC_ERROR.INVALID_REQUEST, 'Request must be a JSON-RPC 2.0 object.');
    }

    const req = message as Partial<JsonRpcRequest>;
    const hasId = Object.prototype.hasOwnProperty.call(req, 'id');
    const id: JsonRpcId = hasId ? (req.id ?? null) : null;

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string' || req.method.length === 0) {
      return hasId
        ? jsonRpcError(id, JSON_RPC_ERROR.INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request envelope.')
        : null;
    }

    // Notifications (no id) require no JSON-RPC response body.
    if (!hasId) {
      return null;
    }

    try {
      const result = await this.dispatch(req.method, req.params ?? {});
      return {
        jsonrpc: '2.0',
        id,
        result,
      };
    } catch (error) {
      if (error instanceof RpcError) {
        return jsonRpcError(id, error.code, error.message, error.data);
      }
      const messageText = error instanceof Error ? error.message : 'Internal server error';
      return jsonRpcError(id, JSON_RPC_ERROR.INTERNAL_ERROR, messageText);
    }
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.handleInitialize(params);
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: TOOLS };
      case 'tools/call':
        return this.handleToolCall(params);
      case 'resources/templates/list':
        return { resourceTemplates: RESOURCE_TEMPLATES };
      case 'resources/list':
        return this.handleResourcesList(params);
      case 'resources/read':
        return this.handleResourcesRead(params);
      case 'prompts/list':
        return { prompts: PROMPTS };
      case 'prompts/get':
        return this.handlePromptsGet(params);
      default:
        throw new RpcError(JSON_RPC_ERROR.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  private handleInitialize(params: Record<string, unknown>) {
    const requestedVersion =
      typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
    const protocolVersion =
      requestedVersion &&
      (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION;

    return {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
        prompts: { listChanged: false },
      },
      serverInfo: {
        name: this.config.serverName,
        version: this.config.serverVersion,
      },
      instructions:
        'Stateless MCP prompt-delivery connector. Use deliver_prompt to forward a prompt to the configured downstream agent and receive the response; persisted execution logs and large response artifacts are exposed via MCP resources.',
    };
  }

  private async handleToolCall(params: Record<string, unknown>): Promise<McpToolCallResult> {
    const name = params.name;
    const args =
      params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};

    if (typeof name !== 'string' || name.length === 0) {
      throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, 'Tool call requires a string "name".');
    }

    switch (name) {
      case 'deliver_prompt':
        return this.toolDeliverPrompt(args);
      case 'list_runs':
        return this.toolListRuns(args);
      case 'get_run':
        return this.toolGetRun(args);
      case 'delete_run':
        return this.toolDeleteRun(args);
      default:
        throw new RpcError(JSON_RPC_ERROR.METHOD_NOT_FOUND, `Unknown tool: ${name}`);
    }
  }

  private async toolDeliverPrompt(args: Record<string, unknown>): Promise<McpToolCallResult> {
    if (typeof args.prompt !== 'string' || args.prompt.trim().length === 0) {
      throw new RpcError(
        JSON_RPC_ERROR.INVALID_PARAMS,
        '"prompt" is required and must be a non-empty string.',
      );
    }

    const prompt = args.prompt;
    const systemPrompt =
      typeof args.systemPrompt === 'string' && args.systemPrompt.trim().length > 0
        ? args.systemPrompt
        : this.config.agent.defaultSystemPrompt;
    const model =
      typeof args.model === 'string' && args.model.trim().length > 0 ? args.model.trim() : undefined;

    let temperature: number | undefined;
    if (args.temperature !== undefined) {
      if (typeof args.temperature !== 'number' || Number.isNaN(args.temperature) || args.temperature < 0 || args.temperature > 2) {
        throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, '"temperature" must be a number between 0 and 2.');
      }
      temperature = args.temperature;
    }

    let maxTokens: number | undefined;
    if (args.maxTokens !== undefined) {
      if (typeof args.maxTokens !== 'number' || !Number.isInteger(args.maxTokens) || args.maxTokens < 1) {
        throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, '"maxTokens" must be a positive integer.');
      }
      maxTokens = args.maxTokens;
    }

    const metadata =
      args.metadata && typeof args.metadata === 'object' && !Array.isArray(args.metadata)
        ? (args.metadata as Record<string, unknown>)
        : undefined;
    const persist = typeof args.persist === 'boolean' ? args.persist : true;
    const saveAsArtifact = typeof args.saveAsArtifact === 'boolean' ? args.saveAsArtifact : false;

    const runId = createRunId();
    const startedAt = Date.now();

    let agentResult;
    try {
      agentResult = await this.agent.deliver({
        runId,
        prompt,
        systemPrompt,
        model,
        temperature,
        maxTokens,
        metadata,
      });
    } catch (error) {
      const errMessage = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Agent delivery failed (${this.agent.provider}): ${errMessage}`,
          },
        ],
        structuredContent: {
          runId,
          provider: this.agent.provider,
          error: errMessage,
        },
      };
    }

    const latencyMs = Date.now() - startedAt;
    const responseBytes = Buffer.byteLength(agentResult.text, 'utf8');
    const threshold = this.config.storage.artifactThresholdBytes;
    const shouldOffloadArtifact = persist && (saveAsArtifact || responseBytes > threshold);
    const runUri = `${RUN_URI_PREFIX}${runId}`;

    let artifactKey: string | undefined;
    let artifactUri: string | undefined;
    let storageWarning: string | undefined;
    let persisted = false;

    if (persist) {
      try {
        if (shouldOffloadArtifact) {
          artifactKey = artifactStorageKey(runId);
          artifactUri = `${ARTIFACT_URI_PREFIX}${runId}`;
          await this.storage.putText(artifactKey, agentResult.text, 'text/markdown; charset=utf-8');
        }

        const record: ExecutionRecord = {
          runId,
          createdAt: new Date().toISOString(),
          provider: agentResult.provider,
          model: agentResult.model,
          latencyMs,
          prompt,
          systemPrompt,
          metadata,
          responseBytes,
          responsePreview: agentResult.text.slice(0, 600),
          responseInline: shouldOffloadArtifact ? undefined : agentResult.text,
          artifactOffloaded: shouldOffloadArtifact,
          artifactKey,
          artifactUri,
          runUri,
          usage: agentResult.usage,
          finishReason: agentResult.finishReason,
        };

        await this.storage.putText(
          runStorageKey(runId),
          JSON.stringify(record, null, 2),
          'application/json; charset=utf-8',
        );
        persisted = true;
      } catch (error) {
        // Never lose the agent response if storage logging fails; surface warning clearly.
        storageWarning = error instanceof Error ? error.message : String(error);
      }
    }

    const content: McpToolContent[] = [
      {
        type: 'text',
        text: agentResult.text,
      },
    ];

    if (persisted) {
      content.push({
        type: 'resource_link',
        uri: runUri,
        name: `Run Log (${runId})`,
        description: `Execution metadata stored in ${this.storage.provider}`,
        mimeType: 'application/json',
      });
      if (artifactUri) {
        content.push({
          type: 'resource_link',
          uri: artifactUri,
          name: `Response Artifact (${runId})`,
          description: `Full ${responseBytes}-byte response stored in ${this.storage.provider}`,
          mimeType: 'text/markdown',
        });
      }
    }

    return {
      content,
      structuredContent: {
        runId,
        provider: agentResult.provider,
        model: agentResult.model,
        latencyMs,
        responseBytes,
        response: agentResult.text,
        usage: agentResult.usage ?? null,
        finishReason: agentResult.finishReason ?? null,
        storage: {
          provider: this.storage.provider,
          persisted,
          runUri: persisted ? runUri : null,
          artifactOffloaded: Boolean(artifactUri),
          artifactUri: artifactUri ?? null,
          warning: storageWarning ?? null,
        },
      },
    };
  }

  private async toolListRuns(args: Record<string, unknown>): Promise<McpToolCallResult> {
    const limit =
      typeof args.limit === 'number' && Number.isInteger(args.limit)
        ? Math.min(Math.max(args.limit, 1), 100)
        : 20;
    const cursor = typeof args.cursor === 'string' && args.cursor.length > 0 ? args.cursor : undefined;

    const listing = await this.storage.list('runs/', { limit, cursor });
    const runs = listing.items
      .filter((item) => item.key.endsWith('.json'))
      .map((item) => {
        const runId = item.key.replace(/^runs\//, '').replace(/\.json$/, '');
        return {
          runId,
          uri: `${RUN_URI_PREFIX}${runId}`,
          size: item.size,
          uploadedAt: item.uploadedAt,
        };
      });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              storageProvider: this.storage.provider,
              count: runs.length,
              hasMore: listing.hasMore,
              cursor: listing.cursor ?? null,
              runs,
            },
            null,
            2,
          ),
        },
      ],
      structuredContent: {
        storageProvider: this.storage.provider,
        count: runs.length,
        hasMore: listing.hasMore,
        cursor: listing.cursor ?? null,
        runs,
      },
    };
  }

  private async toolGetRun(args: Record<string, unknown>): Promise<McpToolCallResult> {
    const runId = validateRunId(args.runId);
    const includeArtifact = typeof args.includeArtifact === 'boolean' ? args.includeArtifact : true;

    const obj = await this.storage.getText(runStorageKey(runId));
    if (!obj) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Run not found: ${runId}` }],
      };
    }

    const record = JSON.parse(obj.body) as ExecutionRecord;
    let artifactText: string | undefined;

    if (includeArtifact && record.artifactOffloaded && record.artifactKey) {
      const artifactObj = await this.storage.getText(record.artifactKey);
      artifactText = artifactObj?.body;
    }

    const payload = {
      ...record,
      artifactContent: artifactText,
    };

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(payload, null, 2),
        },
      ],
      structuredContent: payload as unknown as Record<string, unknown>,
    };
  }

  private async toolDeleteRun(args: Record<string, unknown>): Promise<McpToolCallResult> {
    const runId = validateRunId(args.runId);
    const [deletedRun, deletedArtifact] = await Promise.all([
      this.storage.delete(runStorageKey(runId)),
      this.storage.delete(artifactStorageKey(runId)),
    ]);

    const result = {
      runId,
      deletedRun,
      deletedArtifact,
      storageProvider: this.storage.provider,
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
    };
  }

  private async handleResourcesList(params: Record<string, unknown>) {
    const cursor = typeof params.cursor === 'string' ? params.cursor : undefined;
    const listing = await this.storage.list('', { limit: 50, cursor });

    const resources: McpResourceDefinition[] = [];
    for (const item of listing.items) {
      if (item.key.startsWith('runs/') && item.key.endsWith('.json')) {
        const runId = item.key.slice('runs/'.length, -'.json'.length);
        resources.push({
          uri: `${RUN_URI_PREFIX}${runId}`,
          name: `Run ${runId}`,
          description: `Execution log (${item.size} bytes, ${item.uploadedAt})`,
          mimeType: 'application/json',
        });
      } else if (item.key.startsWith('artifacts/') && item.key.endsWith('.md')) {
        const runId = item.key.slice('artifacts/'.length, -'.md'.length);
        resources.push({
          uri: `${ARTIFACT_URI_PREFIX}${runId}`,
          name: `Artifact ${runId}`,
          description: `Offloaded agent response (${item.size} bytes, ${item.uploadedAt})`,
          mimeType: 'text/markdown',
        });
      }
    }

    return {
      resources,
      ...(listing.cursor ? { nextCursor: listing.cursor } : {}),
    };
  }

  private async handleResourcesRead(params: Record<string, unknown>) {
    const uri = params.uri;
    if (typeof uri !== 'string' || uri.length === 0) {
      throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, 'resources/read requires a string "uri".');
    }

    if (uri.startsWith(RUN_URI_PREFIX)) {
      const runId = validateRunId(uri.slice(RUN_URI_PREFIX.length));
      const obj = await this.storage.getText(runStorageKey(runId));
      if (!obj) {
        throw new RpcError(JSON_RPC_ERROR.RESOURCE_NOT_FOUND, `Resource not found: ${uri}`);
      }
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: obj.body,
          },
        ],
      };
    }

    if (uri.startsWith(ARTIFACT_URI_PREFIX)) {
      const runId = validateRunId(uri.slice(ARTIFACT_URI_PREFIX.length));
      const obj = await this.storage.getText(artifactStorageKey(runId));
      if (!obj) {
        throw new RpcError(JSON_RPC_ERROR.RESOURCE_NOT_FOUND, `Resource not found: ${uri}`);
      }
      return {
        contents: [
          {
            uri,
            mimeType: 'text/markdown',
            text: obj.body,
          },
        ],
      };
    }

    throw new RpcError(
      JSON_RPC_ERROR.INVALID_PARAMS,
      `Unsupported resource URI "${uri}". Expected ${RUN_URI_PREFIX}<runId> or ${ARTIFACT_URI_PREFIX}<runId>.`,
    );
  }

  private handlePromptsGet(params: Record<string, unknown>) {
    const name = params.name;
    const args =
      params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};

    if (name !== 'agent_handoff') {
      throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, `Unknown prompt: ${String(name)}`);
    }

    const objective = typeof args.objective === 'string' ? args.objective.trim() : '';
    if (!objective) {
      throw new RpcError(
        JSON_RPC_ERROR.INVALID_PARAMS,
        'Prompt "agent_handoff" requires a non-empty "objective" argument.',
      );
    }

    const context = typeof args.context === 'string' ? args.context.trim() : '';
    const format = typeof args.format === 'string' ? args.format.trim() : '';

    const parts = [`Objective:\n${objective}`];
    if (context) parts.push(`Context:\n${context}`);
    if (format) parts.push(`Expected Output Format:\n${format}`);

    return {
      description: 'Structured handoff prompt ready for deliver_prompt.',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: parts.join('\n\n'),
          },
        },
      ],
    };
  }
}
