import type { AgentAdapter, AgentDeliveryRequest, AgentDeliveryResponse } from './types.js';

export interface AnthropicAgentOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface AnthropicMessageResponse {
  model?: string;
  stop_reason?: string;
  content?: Array<{ type: string; text?: string }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
}

export class AnthropicAgentAdapter implements AgentAdapter {
  readonly provider = 'anthropic' as const;
  readonly defaultModel: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AnthropicAgentOptions) {
    this.apiKey = options.apiKey;
    this.defaultModel = options.model ?? 'claude-3-5-sonnet-latest';
    this.baseUrl = (options.baseUrl ?? 'https://api.anthropic.com/v1').replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 45_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async deliver(request: AgentDeliveryRequest): Promise<AgentDeliveryResponse> {
    const model = request.model ?? this.defaultModel;
    const payload: Record<string, unknown> = {
      model,
      max_tokens: request.maxTokens ?? 4096,
      messages: [{ role: 'user', content: request.prompt }],
    };
    if (request.systemPrompt) payload.system = request.systemPrompt;
    if (request.temperature !== undefined) payload.temperature = request.temperature;

    const response = await this.fetchImpl(`${this.baseUrl}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new Error(
        `Anthropic agent error (${response.status}): ${errorBody.slice(0, 500) || response.statusText}`,
      );
    }

    const data = (await response.json()) as AnthropicMessageResponse;
    const text = (data.content ?? [])
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');

    if (!text) {
      throw new Error('Anthropic agent returned an empty response.');
    }

    const inputTokens = data.usage?.input_tokens;
    const outputTokens = data.usage?.output_tokens;

    return {
      text,
      provider: this.provider,
      model: data.model ?? model,
      finishReason: data.stop_reason,
      usage: data.usage
        ? {
            inputTokens,
            outputTokens,
            totalTokens:
              inputTokens !== undefined && outputTokens !== undefined
                ? inputTokens + outputTokens
                : undefined,
          }
        : undefined,
    };
  }
}
