import assert from 'node:assert/strict';
import test from 'node:test';
import { AnthropicAgentAdapter } from '../lib/agent/anthropic.js';
import { GeminiAgentAdapter } from '../lib/agent/gemini.js';
import { createAgentAdapter } from '../lib/agent/index.js';
import { MockAgentAdapter } from '../lib/agent/mock.js';
import { OpenAIAgentAdapter } from '../lib/agent/openai.js';
import { WebhookAgentAdapter } from '../lib/agent/webhook.js';
import { loadConfig } from '../lib/config.js';

test('createAgentAdapter constructs every provider and validates required credentials', () => {
  assert.equal(createAgentAdapter(loadConfig({ AGENT_PROVIDER: 'mock' })).provider, 'mock');
  assert.equal(
    createAgentAdapter(loadConfig({ AGENT_PROVIDER: 'openai', AGENT_API_KEY: 'sk-1' })).provider,
    'openai',
  );
  assert.equal(
    createAgentAdapter(loadConfig({ AGENT_PROVIDER: 'anthropic', AGENT_API_KEY: 'sk-a' })).provider,
    'anthropic',
  );
  assert.equal(
    createAgentAdapter(loadConfig({ AGENT_PROVIDER: 'gemini', AGENT_API_KEY: 'AIza' })).provider,
    'gemini',
  );
  assert.equal(
    createAgentAdapter(
      loadConfig({ AGENT_PROVIDER: 'webhook', AGENT_WEBHOOK_URL: 'https://agent.example/hook' }),
    ).provider,
    'webhook',
  );

  assert.throws(
    () => createAgentAdapter(loadConfig({ AGENT_PROVIDER: 'openai' })),
    /requires AGENT_API_KEY/,
  );
  assert.throws(
    () => createAgentAdapter(loadConfig({ AGENT_PROVIDER: 'anthropic' })),
    /requires AGENT_API_KEY/,
  );
  assert.throws(
    () => createAgentAdapter(loadConfig({ AGENT_PROVIDER: 'gemini' })),
    /requires AGENT_API_KEY/,
  );
  assert.throws(
    () => createAgentAdapter(loadConfig({ AGENT_PROVIDER: 'webhook' })),
    /requires AGENT_WEBHOOK_URL/,
  );
  assert.throws(() => loadConfig({ AGENT_PROVIDER: 'invalid-provider' }), /Unsupported AGENT_PROVIDER/);
});

test('MockAgentAdapter returns deterministic formatted reply with usage', async () => {
  const adapter = new MockAgentAdapter({ model: 'mock-pro' });
  const res = await adapter.deliver({
    runId: 'run_mock_1',
    prompt: 'Summarize the deployment pipeline',
    systemPrompt: 'Be concise',
  });
  assert.equal(res.provider, 'mock');
  assert.equal(res.model, 'mock-pro');
  assert.match(res.text, /Run ID: run_mock_1/);
  assert.match(res.text, /Be concise/);
  assert.ok((res.usage?.totalTokens ?? 0) > 0);
});

test('OpenAIAgentAdapter posts chat completion, supports part arrays, and surfaces errors', async () => {
  const adapter = new OpenAIAgentAdapter({
    apiKey: 'sk-test',
    baseUrl: 'https://api.example.com/v1',
    fetchImpl: async (input, init) => {
      assert.equal(String(input), 'https://api.example.com/v1/chat/completions');
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('authorization'), 'Bearer sk-test');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, 'gpt-4o-mini');
      assert.equal(body.temperature, 0.2);
      assert.equal(body.max_tokens, 256);

      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [{ finish_reason: 'stop', message: { content: 'OpenAI reply' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const res = await adapter.deliver({
    runId: 'run_oa_1',
    prompt: 'Hello',
    systemPrompt: 'System',
    temperature: 0.2,
    maxTokens: 256,
  });
  assert.equal(res.text, 'OpenAI reply');
  assert.deepEqual(res.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });

  const arrayPartsOpenAI = new OpenAIAgentAdapter({
    apiKey: 'sk-test',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: [
                  { type: 'text', text: 'Part one' },
                  { type: 'text', text: 'Part two' },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  const partsRes = await arrayPartsOpenAI.deliver({ runId: 'run_oa_parts', prompt: 'Hello' });
  assert.equal(partsRes.text, 'Part one\nPart two');

  const emptyOpenAI = new OpenAIAgentAdapter({
    apiKey: 'sk-test',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: '' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  await assert.rejects(
    () => emptyOpenAI.deliver({ runId: 'run_oa_empty', prompt: 'Hello' }),
    /OpenAI agent returned an empty response/,
  );

  const failingOpenAI = new OpenAIAgentAdapter({
    apiKey: 'sk-test',
    fetchImpl: async () => new Response('Rate limit exceeded', { status: 429 }),
  });
  await assert.rejects(
    () => failingOpenAI.deliver({ runId: 'run_oa_err', prompt: 'Hello' }),
    /OpenAI agent error \(429\)/,
  );
});

test('AnthropicAgentAdapter posts Messages API request and handles upstream errors', async () => {
  const adapter = new AnthropicAgentAdapter({
    apiKey: 'sk-ant-test',
    fetchImpl: async (_input, init) => {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('x-api-key'), 'sk-ant-test');
      assert.equal(headers.get('anthropic-version'), '2023-06-01');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.system, 'Be precise');
      assert.equal(body.temperature, 0.1);
      return new Response(
        JSON.stringify({
          model: 'claude-sonnet-5-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Anthropic reply' }],
          usage: { input_tokens: 8, output_tokens: 4 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const res = await adapter.deliver({
    runId: 'run_an_1',
    prompt: 'Hi Claude',
    systemPrompt: 'Be precise',
    temperature: 0.1,
  });
  assert.equal(res.text, 'Anthropic reply');
  assert.equal(res.usage?.totalTokens, 12);

  const emptyAnthropic = new AnthropicAgentAdapter({
    apiKey: 'sk-ant-test',
    fetchImpl: async () =>
      new Response(JSON.stringify({ content: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  await assert.rejects(
    () => emptyAnthropic.deliver({ runId: 'run_an_empty', prompt: 'Hi' }),
    /Anthropic agent returned an empty response/,
  );

  const failingAnthropic = new AnthropicAgentAdapter({
    apiKey: 'sk-ant-test',
    fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
  });
  await assert.rejects(
    () => failingAnthropic.deliver({ runId: 'run_an_err', prompt: 'Hi' }),
    /Anthropic agent error \(401\)/,
  );
});

test('GeminiAgentAdapter posts generateContent request with systemInstruction and handles errors', async () => {
  const adapter = new GeminiAgentAdapter({
    apiKey: 'AIza-test',
    model: 'gemini-3.5-flash-lite',
    fetchImpl: async (input, init) => {
      assert.match(String(input), /models\/gemini-3\.5-flash-lite:generateContent$/);
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('x-goog-api-key'), 'AIza-test');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.systemInstruction.parts[0].text, 'You are helpful');
      assert.equal(body.generationConfig.maxOutputTokens, 512);
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: { parts: [{ text: 'Gemini reply' }] },
            },
          ],
          usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 3, totalTokenCount: 9 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const res = await adapter.deliver({
    runId: 'run_gem_1',
    prompt: 'Hi Gemini',
    systemPrompt: 'You are helpful',
    maxTokens: 512,
  });
  assert.equal(res.text, 'Gemini reply');
  assert.equal(res.usage?.totalTokens, 9);

  const emptyGemini = new GeminiAgentAdapter({
    apiKey: 'AIza-test',
    fetchImpl: async () =>
      new Response(JSON.stringify({ candidates: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  await assert.rejects(
    () => emptyGemini.deliver({ runId: 'run_gem_empty', prompt: 'Hi' }),
    /Gemini agent returned an empty response/,
  );

  const failingGemini = new GeminiAgentAdapter({
    apiKey: 'AIza-test',
    fetchImpl: async () => new Response('Quota exceeded', { status: 429 }),
  });
  await assert.rejects(
    () => failingGemini.deliver({ runId: 'run_gem_err', prompt: 'Hi' }),
    /Gemini agent error \(429\)/,
  );
});

test('WebhookAgentAdapter handles JSON replies, plain-text replies, and upstream errors', async () => {
  const jsonAdapter = new WebhookAgentAdapter({
    webhookUrl: 'https://agent.internal/run',
    apiKey: 'hook-secret',
    fetchImpl: async (input, init) => {
      assert.equal(String(input), 'https://agent.internal/run');
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('authorization'), 'Bearer hook-secret');
      assert.equal(headers.get('x-mcp-run-id'), 'run_wh_1');
      return new Response(JSON.stringify({ response: 'Webhook agent output', model: 'agent-v2' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const jsonRes = await jsonAdapter.deliver({
    runId: 'run_wh_1',
    prompt: 'Execute workflow',
    metadata: { tenant: 'acme' },
  });
  assert.equal(jsonRes.text, 'Webhook agent output');
  assert.equal(jsonRes.model, 'agent-v2');

  const textAdapter = new WebhookAgentAdapter({
    webhookUrl: 'https://agent.internal/plain',
    fetchImpl: async () =>
      new Response('Plain text agent reply', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      }),
  });
  const textRes = await textAdapter.deliver({ runId: 'run_wh_2', prompt: 'Hello' });
  assert.equal(textRes.text, 'Plain text agent reply');

  const badJsonAdapter = new WebhookAgentAdapter({
    webhookUrl: 'https://agent.internal/bad-json',
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  await assert.rejects(
    () => badJsonAdapter.deliver({ runId: 'run_wh_badjson', prompt: 'Hello' }),
    /must contain a non-empty string/,
  );

  const emptyTextAdapter = new WebhookAgentAdapter({
    webhookUrl: 'https://agent.internal/empty-text',
    fetchImpl: async () =>
      new Response('', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      }),
  });
  await assert.rejects(
    () => emptyTextAdapter.deliver({ runId: 'run_wh_empty', prompt: 'Hello' }),
    /Webhook agent returned an empty response body/,
  );

  const errorAdapter = new WebhookAgentAdapter({
    webhookUrl: 'https://agent.internal/fail',
    fetchImpl: async () => new Response('Bad gateway', { status: 502 }),
  });
  await assert.rejects(
    () => errorAdapter.deliver({ runId: 'run_wh_3', prompt: 'Hello' }),
    /Webhook agent error \(502\)/,
  );
});
