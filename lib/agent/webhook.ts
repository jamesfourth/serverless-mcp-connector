import type { AgentAdapter, AgentDeliveryRequest, AgentDeliveryResponse } from './types.js';

export interface WebhookAgentOptions {
  webhookUrl: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface WebhookAgentJsonResponse {
  response?: string;
  text?: string;
  output?: string;
  message?: string;
  model?: string;
  finishReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
}

/**
 * Custom HTTP webhook adapter: POSTs structured prompt JSON to an external agent endpoint
 * and extracts the agent's reply from JSON or plain text.
 */
export class WebhookAgentAdapter implements AgentAdapter {
  readonly provider = 'webhook' as const;
  readonly defaultModel: string;
  private readonly webhookUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: WebhookAgentOptions) {
    this.webhookUrl = options.webhookUrl;
    this.apiKey = options.apiKey;
    this.defaultModel = options.model ?? 'custom-webhook-agent';
    this.timeoutMs = options.timeoutMs ?? 45_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async deliver(request: AgentDeliveryRequest): Promise<AgentDeliveryResponse> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/plain',
      'x-mcp-run-id': request.runId,
    };
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }

    const response = await this.fetchImpl(this.webhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        runId: request.runId,
        prompt: request.prompt,
        systemPrompt: request.systemPrompt,
        model: request.model ?? this.defaultModel,
        temperature: request.temperature,
        maxTokens: request.maxTokens,
        metadata: request.metadata,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new Error(
        `Webhook agent error (${response.status}): ${errorBody.slice(0, 500) || response.statusText}`,
      );
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      const data = (await response.json()) as WebhookAgentJsonResponse;
      const text = data.response ?? data.text ?? data.output ?? data.message;
      if (typeof text !== 'string' || text.length === 0) {
        throw new Error(
          'Webhook agent JSON response must contain a non-empty string in "response", "text", "output", or "message".',
        );
      }
      return {
        text,
        provider: this.provider,
        model: data.model ?? request.model ?? this.defaultModel,
        finishReason: data.finishReason ?? 'stop',
        usage: data.usage,
      };
    }

    const plainText = await response.text();
    if (!plainText) {
      throw new Error('Webhook agent returned an empty response body.');
    }

    return {
      text: plainText,
      provider: this.provider,
      model: request.model ?? this.defaultModel,
      finishReason: 'stop',
    };
  }
}
