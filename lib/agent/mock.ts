import type { AgentAdapter, AgentDeliveryRequest, AgentDeliveryResponse } from './types.ts';

/**
 * Deterministic mock agent for zero-config local testing and CI verification.
 */
export class MockAgentAdapter implements AgentAdapter {
  readonly provider = 'mock' as const;
  readonly defaultModel: string;

  constructor(options: { model?: string } = {}) {
    this.defaultModel = options.model ?? 'mock-agent-v1';
  }

  async deliver(request: AgentDeliveryRequest): Promise<AgentDeliveryResponse> {
    const model = request.model ?? this.defaultModel;
    const promptWords = request.prompt.trim().split(/\s+/).filter(Boolean).length;

    const lines = [
      `[mock-agent:${model}] Prompt received and processed.`,
      '',
      `Run ID: ${request.runId}`,
      request.systemPrompt ? `System context: ${request.systemPrompt}` : undefined,
      `Prompt summary (${promptWords} words): ${request.prompt}`,
    ].filter((line): line is string => line !== undefined);

    const text = lines.join('\n');
    const outputTokens = Math.max(12, Math.ceil(text.length / 4));
    const inputTokens = Math.max(4, Math.ceil(request.prompt.length / 4));

    return {
      text,
      provider: this.provider,
      model,
      finishReason: 'stop',
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
      },
    };
  }
}
