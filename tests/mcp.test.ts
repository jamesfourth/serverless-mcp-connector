import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../lib/config.ts';
import { handleMcpRequest } from '../lib/mcp/http.ts';
import { createLocalDevServer } from '../scripts/dev-server.ts';

async function rpcCall(
  body: unknown,
  options: {
    env: Record<string, string | undefined>;
    headers?: Record<string, string>;
    url?: string;
  },
) {
  const request = new Request(options.url ?? 'https://connector.example.com/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(options.headers ?? {}),
    },
    body: JSON.stringify(body),
  });
  return handleMcpRequest(request, { config: loadConfig(options.env) });
}

test('Stateless MCP Streamable HTTP lifecycle: initialize, deliver_prompt, artifact offload, resources, and delete', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'mcp-e2e-test-'));
  const env = {
    MCP_API_KEY: 'secret-mcp-key',
    MCP_ALLOW_PUBLIC: 'false',
    AGENT_PROVIDER: 'mock',
    STORAGE_PROVIDER: 'local',
    LOCAL_STORAGE_DIR: tempDir,
    ARTIFACT_INLINE_THRESHOLD_BYTES: '64',
  };
  const authHeaders = { authorization: 'Bearer secret-mcp-key' };

  try {
    // 1. Unauthorized call rejected with 401
    const unauthRes = await rpcCall(
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { env },
    );
    assert.equal(unauthRes.status, 401);

    // 2. Initialize
    const initRes = await rpcCall(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'test-client', version: '1.0.0' },
          capabilities: {},
        },
      },
      { env, headers: authHeaders },
    );
    assert.equal(initRes.status, 200);
    const initJson = (await initRes.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    assert.equal(initJson.result.protocolVersion, '2025-03-26');
    assert.equal(initJson.result.serverInfo.name, 'serverless-mcp-connector');

    // 3. Notification returns 202 Accepted with empty body
    const notifRes = await rpcCall(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { env, headers: authHeaders },
    );
    assert.equal(notifRes.status, 202);

    // 4. List tools
    const toolsRes = await rpcCall(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { env, headers: authHeaders },
    );
    const toolsJson = (await toolsRes.json()) as { result: { tools: Array<{ name: string }> } };
    assert.deepEqual(
      toolsJson.result.tools.map((t) => t.name),
      ['deliver_prompt', 'list_runs', 'get_run', 'delete_run'],
    );

    // 5. Deliver prompt -> triggers artifact offloading because response > 64 bytes
    const callRes = await rpcCall(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'deliver_prompt',
          arguments: {
            prompt: 'Generate a detailed deployment summary for our serverless connector.',
            metadata: { traceId: 'trace-999' },
          },
        },
      },
      { env, headers: authHeaders },
    );
    assert.equal(callRes.status, 200);
    const callJson = (await callRes.json()) as {
      result: {
        content: Array<{ type: string; text?: string; uri?: string }>;
        structuredContent: {
          runId: string;
          storage: {
            persisted: boolean;
            artifactOffloaded: boolean;
            runUri: string;
            artifactUri: string;
          };
        };
      };
    };

    const { runId, storage } = callJson.result.structuredContent;
    assert.ok(runId.startsWith('run_'));
    assert.equal(storage.persisted, true);
    assert.equal(storage.artifactOffloaded, true);
    assert.equal(storage.runUri, `mcp://connector/runs/${runId}`);
    assert.equal(storage.artifactUri, `mcp://connector/artifacts/${runId}`);
    assert.equal(callJson.result.content[0].type, 'text');
    assert.match(callJson.result.content[0].text ?? '', /Prompt received and processed/);

    // 6. Read persisted run and offloaded artifact via MCP resources/read
    const resourcesListRes = await rpcCall(
      { jsonrpc: '2.0', id: 4, method: 'resources/list' },
      { env, headers: authHeaders },
    );
    const resourcesListJson = (await resourcesListRes.json()) as {
      result: { resources: Array<{ uri: string }> };
    };
    const uris = resourcesListJson.result.resources.map((r) => r.uri);
    assert.ok(uris.includes(storage.runUri));
    assert.ok(uris.includes(storage.artifactUri));

    const artifactReadRes = await rpcCall(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'resources/read',
        params: { uri: storage.artifactUri },
      },
      { env, headers: authHeaders },
    );
    const artifactReadJson = (await artifactReadRes.json()) as {
      result: { contents: Array<{ mimeType: string; text: string }> };
    };
    assert.equal(artifactReadJson.result.contents[0].mimeType, 'text/markdown');
    assert.match(artifactReadJson.result.contents[0].text, /Generate a detailed deployment summary/);

    // 7. get_run returns log + artifact content
    const getRunRes = await rpcCall(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'get_run', arguments: { runId, includeArtifact: true } },
      },
      { env, headers: authHeaders },
    );
    const getRunJson = (await getRunRes.json()) as {
      result: { structuredContent: { runId: string; artifactContent: string } };
    };
    assert.equal(getRunJson.result.structuredContent.runId, runId);
    assert.match(getRunJson.result.structuredContent.artifactContent, /Run ID:/);

    // 8. SSE response mode when client exclusively accepts text/event-stream
    const sseRes = await rpcCall(
      { jsonrpc: '2.0', id: 7, method: 'ping' },
      { env, headers: { ...authHeaders, accept: 'text/event-stream' } },
    );
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const sseBody = await sseRes.text();
    assert.match(sseBody, /^event: message\ndata: \{"jsonrpc":"2\.0","id":7,"result":\{\}\}\n\n$/);

    // 9. delete_run cleans up both run log and artifact
    const deleteRes = await rpcCall(
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'delete_run', arguments: { runId } },
      },
      { env, headers: authHeaders },
    );
    const deleteJson = (await deleteRes.json()) as {
      result: { structuredContent: { deletedRun: boolean; deletedArtifact: boolean } };
    };
    assert.equal(deleteJson.result.structuredContent.deletedRun, true);
    assert.equal(deleteJson.result.structuredContent.deletedArtifact, true);

    // 10. GET returns 405 Method Not Allowed per Streamable HTTP stateless spec
    const getRes = await handleMcpRequest(
      new Request('https://connector.example.com/api/mcp', { method: 'GET' }),
      { config: loadConfig(env) },
    );
    assert.equal(getRes.status, 405);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Local HTTP dev server serves static manifest, /api/health, and /api/mcp end-to-end', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'mcp-http-srv-'));
  const prevStorageDir = process.env.LOCAL_STORAGE_DIR;
  const prevAllowPublic = process.env.MCP_ALLOW_PUBLIC;
  process.env.LOCAL_STORAGE_DIR = tempDir;
  process.env.MCP_ALLOW_PUBLIC = 'true';

  const server = await createLocalDevServer(0);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const indexRes = await fetch(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    assert.match(await indexRes.text(), /Serverless MCP Connector/);

    const wellKnownRes = await fetch(`${baseUrl}/.well-known/mcp.json`);
    assert.equal(wellKnownRes.status, 200);
    const manifest = (await wellKnownRes.json()) as { endpoints: { mcp: string } };
    assert.equal(manifest.endpoints.mcp, '/api/mcp');

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { status: string; stateless: boolean };
    assert.equal(health.status, 'ok');
    assert.equal(health.stateless, true);

    const mcpRes = await fetch(`${baseUrl}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'live-1',
        method: 'tools/call',
        params: {
          name: 'deliver_prompt',
          arguments: { prompt: 'Ping over live local HTTP server' },
        },
      }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpJson = (await mcpRes.json()) as {
      id: string;
      result: { content: Array<{ text: string }> };
    };
    assert.equal(mcpJson.id, 'live-1');
    assert.match(mcpJson.result.content[0].text, /Ping over live local HTTP server/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevStorageDir === undefined) delete process.env.LOCAL_STORAGE_DIR;
    else process.env.LOCAL_STORAGE_DIR = prevStorageDir;
    if (prevAllowPublic === undefined) delete process.env.MCP_ALLOW_PUBLIC;
    else process.env.MCP_ALLOW_PUBLIC = prevAllowPublic;
    await rm(tempDir, { recursive: true, force: true });
  }
});
