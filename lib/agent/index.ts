import type { ConnectorConfig } from '../config.js';
import { AnthropicAgentAdapter } from './anthropic.js';
import { GeminiAgentAdapter } from './gemini.js';
import { MockAgentAdapter } from './mock.js';
import { OpenAIAgentAdapter } from './openai.js';
import { WebhookAgentAdapter } from './webhook.js';
import type { AgentAdapter } from './types.js';

export function createAgentAdapter(
  config: ConnectorConfig,
  options: { fetchImpl?: typeof fetch } = {},
): AgentAdapter {
  const { agent } = config;

  switch (agent.provider) {
    case 'mock':
      return new MockAgentAdapter({ model: agent.model });

    case 'openai': {
      if (!agent.apiKey) {
        throw new Error(
          'AGENT_PROVIDER=openai requires AGENT_API_KEY to be set as a separate environment variable (raw API key, without a "Bearer " prefix).',
        );
      }
      return new OpenAIAgentAdapter({
        apiKey: agent.apiKey,
        model: agent.model,
        baseUrl: agent.baseUrl,
        timeoutMs: agent.timeoutMs,
        fetchImpl: options.fetchImpl,
      });
    }

    case 'anthropic': {
      if (!agent.apiKey) {
        throw new Error(
          'AGENT_PROVIDER=anthropic requires AGENT_API_KEY to be set as a separate environment variable (raw API key, without a "Bearer " prefix).',
        );
      }
      return new AnthropicAgentAdapter({
        apiKey: agent.apiKey,
        model: agent.model,
        baseUrl: agent.baseUrl,
        timeoutMs: agent.timeoutMs,
        fetchImpl: options.fetchImpl,
      });
    }

    case 'gemini': {
      if (!agent.apiKey) {
        throw new Error(
          'AGENT_PROVIDER=gemini requires AGENT_API_KEY to be set as a separate environment variable (raw API key, without a "Bearer " prefix).',
        );
      }
      return new GeminiAgentAdapter({
        apiKey: agent.apiKey,
        model: agent.model,
        baseUrl: agent.baseUrl,
        timeoutMs: agent.timeoutMs,
        fetchImpl: options.fetchImpl,
      });
    }

    case 'webhook': {
      if (!agent.webhookUrl) {
        throw new Error(
          'AGENT_PROVIDER=webhook requires AGENT_WEBHOOK_URL to be set as a separate environment variable.',
        );
      }
      return new WebhookAgentAdapter({
        webhookUrl: agent.webhookUrl,
        apiKey: agent.apiKey,
        model: agent.model,
        timeoutMs: agent.timeoutMs,
        fetchImpl: options.fetchImpl,
      });
    }
  }
}

export type { AgentAdapter, AgentDeliveryRequest, AgentDeliveryResponse } from './types.js';
