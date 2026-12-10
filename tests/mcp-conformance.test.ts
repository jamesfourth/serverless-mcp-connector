import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as healthRoute from '../api/health.js';
import * as mcpRoute from '../api/mcp.js';
import type { AgentAdapter } from '../lib/agent/types.js';
import { loadConfig } from '../lib/config.js';
import { handleHealthRequest, handleMcpRequest } from '../lib/mcp/http.js';
import type { StorageAdapter } from '../lib/storage/types.js';

function makePost(
  body: unknown,
  headers: Record<string, string> = {},
  url = 'https://connector.example.com/api/mcp',
): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('MCP JSON-RPC error codes: parse error, invalid request, method not found, invalid params, resource not found', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'mcp-conf-err-'));
  const config = loadConfig({
    MCP_ALLOW_PUBLIC: 'true',
    STORAGE_PROVIDER: 'local',
    LOCAL_STORAGE_DIR: tempDir,
  });

  try {
    // -32700 Parse error
    const parseErr = await handleMcpRequest(makePost('{broken json'), { config });
    assert.equal(parseErr.status, 400);
    assert.equal(((await parseErr.json()) as { error: { code: number } }).error.code, -32700);

    // -32600 Invalid request (non-object and bad envelope)
    const nonObj = await handleMcpRequest(makePost('123'), { config });
    assert.equal(((await nonObj.json()) as { error: { code: number } }).error.code, -32600);

    const badEnv = await handleMcpRequest(makePost({ jsonrpc: '1.0', id: 1, method: 'ping' }), {
      config,
    });
    assert.equal(((await badEnv.json()) as { error: { code: number } }).error.code, -32600);

    // -32601 Method not found
    const unknownMethod = await handleMcpRequest(
      makePost({ jsonrpc: '2.0', id: 2, method: 'nonexistent/method' }),
      { config },
    );
    assert.equal(((await unknownMethod.json()) as { error: { code: number } }).error.code, -32601);

    // -32602 Invalid params (empty prompt, bad temperature, bad maxTokens, unknown tool)
    const emptyPrompt = await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'deliver_prompt', arguments: { prompt: '   ' } },
      }),
      { config },
    );
    assert.equal(((await emptyPrompt.json()) as { error: { code: number } }).error.code, -32602);

    const badTemp = await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'deliver_prompt', arguments: { prompt: 'hi', temperature: 3.5 } },
      }),
      { config },
    );
    assert.equal(((await badTemp.json()) as { error: { code: number } }).error.code, -32602);

    const badTokens = await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'deliver_prompt', arguments: { prompt: 'hi', maxTokens: 0 } },
      }),
      { config },
    );
    assert.equal(((await badTokens.json()) as { error: { code: number } }).error.code, -32602);

    const unknownTool = await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'does_not_exist', arguments: {} },
      }),
      { config },
    );
    assert.equal(((await unknownTool.json()) as { error: { code: number } }).error.code, -32601);

    // -32002 Resource not found & invalid URI scheme
    const missingRes = await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 7,
        method: 'resources/read',
        params: { uri: 'mcp://connector/runs/run_missing_0001' },
      }),
      { config },
    );
    assert.equal(((await missingRes.json()) as { error: { code: number } }).error.code, -32002);

    const missingArtifact = await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 8,
        method: 'resources/read',
        params: { uri: 'mcp://connector/artifacts/run_missing_0001' },
      }),
      { config },
    );
    assert.equal(((await missingArtifact.json()) as { error: { code: number } }).error.code, -32002);

    const badUri = await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 9,
        method: 'resources/read',
        params: { uri: 'file:///etc/passwd' },
      }),
      { config },
    );
    assert.equal(((await badUri.json()) as { error: { code: number } }).error.code, -32602);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('MCP batch JSON-RPC requests, SSE query mode, HTTP methods (OPTIONS/DELETE/PUT), and prompts/templates', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'mcp-conf-batch-'));
  const config = loadConfig({
    MCP_API_KEY: 'batch-key',
    MCP_ALLOW_PUBLIC: 'false',
    STORAGE_PROVIDER: 'local',
    LOCAL_STORAGE_DIR: tempDir,
  });
  const auth = { authorization: 'Bearer batch-key' };

  try {
    // Empty batch rejected with 400
    const emptyBatch = await handleMcpRequest(makePost([], auth), { config });
    assert.equal(emptyBatch.status, 400);

    // All-notification batch returns 202
    const notifBatch = await handleMcpRequest(
      makePost([{ jsonrpc: '2.0', method: 'notifications/initialized' }], auth),
      { config },
    );
    assert.equal(notifBatch.status, 202);

    // Mixed batch returns JSON array of responses (filtering notifications)
    const mixedBatch = await handleMcpRequest(
      makePost(
        [
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          { jsonrpc: '2.0', id: 'a', method: 'resources/templates/list' },
          { jsonrpc: '2.0', id: 'b', method: 'prompts/list' },
          {
            jsonrpc: '2.0',
            id: 'c',
            method: 'prompts/get',
            params: {
              name: 'agent_handoff',
              arguments: {
                objective: 'Audit API latency',
                context: 'Production region iad1',
                format: 'JSON',
              },
            },
          },
        ],
        auth,
      ),
      { config },
    );
    assert.equal(mixedBatch.status, 200);
    const batchJson = (await mixedBatch.json()) as Array<{ id: string; result: Record<string, unknown> }>;
    assert.equal(batchJson.length, 3);
    assert.deepEqual(
      batchJson.map((r) => r.id),
      ['a', 'b', 'c'],
    );
    assert.equal((batchJson[0].result.resourceTemplates as unknown[]).length, 2);
    assert.equal((batchJson[1].result.prompts as unknown[]).length, 1);

    // Batch over SSE via ?stream=1
    const sseBatch = await handleMcpRequest(
      makePost(
        [
          { jsonrpc: '2.0', id: 10, method: 'ping' },
          { jsonrpc: '2.0', id: 11, method: 'ping' },
        ],
        auth,
        'https://connector.example.com/api/mcp?stream=1',
      ),
      { config },
    );
    assert.equal(sseBatch.status, 200);
    assert.match(sseBatch.headers.get('content-type') ?? '', /text\/event-stream/);
    const sseText = await sseBatch.text();
    assert.match(sseText, /"id":10/);
    assert.match(sseText, /"id":11/);

    // OPTIONS, DELETE (auth & unauth), PUT (405)
    const optRes = await handleMcpRequest(
      new Request('https://connector.example.com/api/mcp', { method: 'OPTIONS' }),
      { config },
    );
    assert.equal(optRes.status, 204);

    const unauthDelete = await handleMcpRequest(
      new Request('https://connector.example.com/api/mcp', { method: 'DELETE' }),
      { config },
    );
    assert.equal(unauthDelete.status, 401);

    const authDelete = await handleMcpRequest(
      new Request('https://connector.example.com/api/mcp', { method: 'DELETE', headers: auth }),
      { config },
    );
    assert.equal(authDelete.status, 204);

    const putRes = await handleMcpRequest(
      new Request('https://connector.example.com/api/mcp', { method: 'PUT', headers: auth }),
      { config },
    );
    assert.equal(putRes.status, 405);

    // Unknown prompt & missing objective
    const badPrompt = await handleMcpRequest(
      makePost({ jsonrpc: '2.0', id: 12, method: 'prompts/get', params: { name: 'unknown' } }, auth),
      { config },
    );
    assert.equal(((await badPrompt.json()) as { error: { code: number } }).error.code, -32602);

    const missingObjective = await handleMcpRequest(
      makePost(
        { jsonrpc: '2.0', id: 13, method: 'prompts/get', params: { name: 'agent_handoff', arguments: {} } },
        auth,
      ),
      { config },
    );
    assert.equal(((await missingObjective.json()) as { error: { code: number } }).error.code, -32602);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('deliver_prompt resilience: persist=false, storage failure warning, agent failure isError, list_runs, and get_run missing', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'mcp-conf-res-'));
  const config = loadConfig({
    MCP_ALLOW_PUBLIC: 'true',
    STORAGE_PROVIDER: 'local',
    LOCAL_STORAGE_DIR: tempDir,
  });

  try {
    // 1. persist: false skips storage write
    const noPersistRes = await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'deliver_prompt',
          arguments: { prompt: 'Ephemeral prompt', persist: false },
        },
      }),
      { config },
    );
    const noPersistJson = (await noPersistRes.json()) as {
      result: { structuredContent: { storage: { persisted: boolean } } };
    };
    assert.equal(noPersistJson.result.structuredContent.storage.persisted, false);

    // 2. Storage write failure still returns agent response with storage.warning
    const failingStorage: StorageAdapter = {
      provider: 'local',
      async putText() {
        throw new Error('Disk full');
      },
      async getText() {
        return null;
      },
      async list() {
        return { items: [], hasMore: false };
      },
      async delete() {
        return false;
      },
    };
    const warnRes = await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'deliver_prompt', arguments: { prompt: 'Must not lose reply' } },
      }),
      { config, storage: failingStorage },
    );
    const warnJson = (await warnRes.json()) as {
      result: {
        isError?: boolean;
        content: Array<{ text?: string }>;
        structuredContent: { storage: { persisted: boolean; warning: string } };
      };
    };
    assert.equal(warnJson.result.isError, undefined);
    assert.match(warnJson.result.content[0].text ?? '', /Must not lose reply/);
    assert.equal(warnJson.result.structuredContent.storage.persisted, false);
    assert.match(warnJson.result.structuredContent.storage.warning, /Disk full/);

    // 3. Downstream agent failure returns MCP tool isError=true
    const failingAgent: AgentAdapter = {
      provider: 'webhook',
      defaultModel: 'broken',
      async deliver() {
        throw new Error('Upstream agent 502 Bad Gateway');
      },
    };
    const agentErrRes = await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'deliver_prompt', arguments: { prompt: 'Hello' } },
      }),
      { config, agent: failingAgent },
    );
    const agentErrJson = (await agentErrRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(agentErrJson.result.isError, true);
    assert.match(agentErrJson.result.content[0].text, /502 Bad Gateway/);

    // 4. list_runs & get_run not found
    await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'deliver_prompt', arguments: { prompt: 'Persisted run for list' } },
      }),
      { config },
    );
    const listRes = await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'list_runs', arguments: { limit: 10 } },
      }),
      { config },
    );
    const listJson = (await listRes.json()) as {
      result: { structuredContent: { count: number; runs: Array<{ runId: string; uri: string }> } };
    };
    assert.equal(listJson.result.structuredContent.count, 1);

    // Read the run log resource directly via resources/read
    const runReadRes = await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 6,
        method: 'resources/read',
        params: { uri: listJson.result.structuredContent.runs[0].uri },
      }),
      { config },
    );
    const runReadJson = (await runReadRes.json()) as {
      result: { contents: Array<{ mimeType: string; text: string }> };
    };
    assert.equal(runReadJson.result.contents[0].mimeType, 'application/json');
    assert.match(runReadJson.result.contents[0].text, /Persisted run for list/);

    const missingGetRun = await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'get_run', arguments: { runId: 'run_nonexistent_999' } },
      }),
      { config },
    );
    const missingGetRunJson = (await missingGetRun.json()) as { result: { isError: boolean } };
    assert.equal(missingGetRunJson.result.isError, true);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Vercel entrypoints api/mcp.ts and api/health.ts export compliant Web Standard handlers', async () => {
  const prevPublic = process.env.MCP_ALLOW_PUBLIC;
  process.env.MCP_ALLOW_PUBLIC = 'true';

  try {
    const healthGet = await healthRoute.GET(new Request('https://example.com/api/health'));
    assert.equal(healthGet.status, 200);

    const healthOpt = await healthRoute.OPTIONS(
      new Request('https://example.com/api/health', { method: 'OPTIONS' }),
    );
    assert.equal(healthOpt.status, 204);

    const mcpGet = await mcpRoute.GET(new Request('https://example.com/api/mcp', { method: 'GET' }));
    assert.equal(mcpGet.status, 405);

    const mcpOpt = await mcpRoute.OPTIONS(
      new Request('https://example.com/api/mcp', { method: 'OPTIONS' }),
    );
    assert.equal(mcpOpt.status, 204);

    const mcpDel = await mcpRoute.DELETE(
      new Request('https://example.com/api/mcp', { method: 'DELETE' }),
    );
    assert.equal(mcpDel.status, 204);

    // Health degraded status when production auth is unconfigured
    const degraded = await handleHealthRequest(new Request('https://example.com/api/health'), {
      config: loadConfig({ VERCEL_ENV: 'production' }),
    });
    const degradedJson = (await degraded.json()) as { status: string; auth: { mode: string } };
    assert.equal(degradedJson.status, 'degraded');
    assert.equal(degradedJson.auth.mode, 'unconfigured-closed');

    // Health bearer-optional mode when both MCP_API_KEY and MCP_ALLOW_PUBLIC=true are set
    const optionalBearer = await handleHealthRequest(new Request('https://example.com/api/health'), {
      config: loadConfig({ MCP_API_KEY: 'secret', MCP_ALLOW_PUBLIC: 'true' }),
    });
    const optionalBearerJson = (await optionalBearer.json()) as {
      status: string;
      auth: { mode: string };
    };
    assert.equal(optionalBearerJson.status, 'ok');
    assert.equal(optionalBearerJson.auth.mode, 'bearer-optional');

    // Health invalid config env returns structured HTTP 500 JSON instead of crashing
    const badHealthRes = await handleHealthRequest(new Request('https://example.com/api/health'), {
      env: { AGENT_PROVIDER: 'not-a-provider' },
    });
    assert.equal(badHealthRes.status, 500);
    const badHealthJson = (await badHealthRes.json()) as { status: string; error: string };
    assert.equal(badHealthJson.status, 'error');
    assert.match(badHealthJson.error, /Unsupported AGENT_PROVIDER/);

    // Invalid config env surfaces HTTP 500 JSON-RPC internal error
    const badConfigRes = await handleMcpRequest(
      makePost({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      { env: { AGENT_PROVIDER: 'not-a-provider' } },
    );
    assert.equal(badConfigRes.status, 500);
    assert.equal(((await badConfigRes.json()) as { error: { code: number } }).error.code, -32603);

    // Adapter initialization failure (missing AGENT_API_KEY for openai) surfaces HTTP 500
    const badAdapterRes = await handleMcpRequest(
      makePost({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      { config: loadConfig({ MCP_ALLOW_PUBLIC: 'true', AGENT_PROVIDER: 'openai' }) },
    );
    assert.equal(badAdapterRes.status, 500);
    assert.equal(((await badAdapterRes.json()) as { error: { code: number } }).error.code, -32603);

    // Invalid params: missing tool name, malformed runId, missing resources/read uri
    const publicConfig = loadConfig({ MCP_ALLOW_PUBLIC: 'true' });
    const missingToolName = await handleMcpRequest(
      makePost({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {} }),
      { config: publicConfig },
    );
    assert.equal(((await missingToolName.json()) as { error: { code: number } }).error.code, -32602);

    const invalidRunId = await handleMcpRequest(
      makePost({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'get_run', arguments: { runId: '../invalid run!' } },
      }),
      { config: publicConfig },
    );
    assert.equal(((await invalidRunId.json()) as { error: { code: number } }).error.code, -32602);

    const missingResourceUri = await handleMcpRequest(
      makePost({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: {} }),
      { config: publicConfig },
    );
    assert.equal(
      ((await missingResourceUri.json()) as { error: { code: number } }).error.code,
      -32602,
    );
  } finally {
    if (prevPublic === undefined) delete process.env.MCP_ALLOW_PUBLIC;
    else process.env.MCP_ALLOW_PUBLIC = prevPublic;
  }
});
