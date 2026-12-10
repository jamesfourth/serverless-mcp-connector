import type { AgentProviderName } from '../config.js';
import type { ExecutionUsage } from '../storage/types.js';

export interface AgentDeliveryRequest {
  runId: string;
  prompt: string;
  systemPrompt?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  metadata?: Record<string, unknown>;
}

export interface AgentDeliveryResponse {
  text: string;
  provider: AgentProviderName;
  model: string;
  usage?: ExecutionUsage;
  finishReason?: string;
  rawMetadata?: Record<string, unknown>;
}

export interface AgentAdapter {
  readonly provider: AgentProviderName;
  readonly defaultModel: string;
  deliver(request: AgentDeliveryRequest): Promise<AgentDeliveryResponse>;
}
