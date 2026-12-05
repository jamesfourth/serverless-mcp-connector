import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createLocalDevServer } from './dev-server.ts';

interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
  durationMs: number;
}

async function runCheck(
  results: CheckResult[],
  name: string,
  fn: () => Promise<string>,
): Promise<void> {
  const start = Date.now();
  try {
    const detail = await fn();
    results.push({ name, passed: true, detail, durationMs: Date.now() - start });
  } catch (error) {
    results.push({
      name,
      passed: false,
      detail: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - start,
    });
  }
}

async function main(): Promise<void> {
  const externalBase = process.env.MCP_TARGET_URL?.replace(/\/+$/, '');
  const apiKey = process.env.MCP_API_KEY ?? (externalBase ? undefined : 'verify-secret-token');

  let baseUrl = externalBase ?? '';
  let tempDir: string | undefined;
  let server: Awaited<ReturnType<typeof createLocalDevServer>> | undefined;

  if (!externalBase) {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'mcp-verify-'));
    process.env.MCP_API_KEY = apiKey;
    process.env.MCP_ALLOW_PUBLIC = 'false';
    process.env.AGENT_PROVIDER = 'mock';
    process.env.STORAGE_PROVIDER = 'local';
    process.env.LOCAL_STORAGE_DIR = tempDir;
    process.env.ARTIFACT_INLINE_THRESHOLD_BYTES = '64';

    server = await createLocalDevServer(0);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  }

  const authHeaders: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  const results: CheckResult[] = [];
  let createdRunId = '';
  let createdArtifactUri = '';

  const postMcp = async (payload: unknown, extraHeaders: Record<string, string> = {}) =>
    fetch(`${baseUrl}/api/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...authHeaders,
        ...extraHeaders,
      },
      body: JSON.stringify(payload),
    });

  try {
    await runCheck(results, 'GET /api/health returns operational metadata', async () => {
      const res = await fetch(`${baseUrl}/api/health`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        status: string;
        stateless: boolean;
        protocolVersion: string;
      };
      assert.equal(body.status, 'ok');
      assert.equal(body.stateless, true);
      return `status=${body.status}, protocol=${body.protocolVersion}`;
    });

    await runCheck(results, 'GET /.well-known/mcp.json serves discovery manifest', async () => {
      const res = await fetch(`${baseUrl}/.well-known/mcp.json`);
      assert.equal(res.status, 200);
      const manifest = (await res.json()) as { endpoints: { mcp: string }; tools: string[] };
      assert.equal(manifest.endpoints.mcp, '/api/mcp');
      assert.ok(manifest.tools.includes('deliver_prompt'));
      return `${manifest.tools.length} tools advertised`;
    });

    if (apiKey) {
      await runCheck(results, 'POST /api/mcp rejects unauthenticated requests (401)', async () => {
        const res = await fetch(`${baseUrl}/api/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
        });
        assert.equal(res.status, 401);
        return 'HTTP 401 enforced';
      });
    }

    await runCheck(results, 'GET /api/mcp returns 405 per stateless Streamable HTTP spec', async () => {
      const res = await fetch(`${baseUrl}/api/mcp`, { method: 'GET' });
      assert.equal(res.status, 405);
      return 'HTTP 405 Allow: POST, DELETE, OPTIONS';
    });

    await runCheck(results, 'MCP initialize handshake & notifications/initialized (202)', async () => {
      const initRes = await postMcp({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'verify-mcp', version: '1.0.0' },
          capabilities: {},
        },
      });
      assert.equal(initRes.status, 200);
      const initJson = (await initRes.json()) as { result: { protocolVersion: string } };
      assert.equal(initJson.result.protocolVersion, '2025-03-26');

      const notifRes = await postMcp({ jsonrpc: '2.0', method: 'notifications/initialized' });
      assert.equal(notifRes.status, 202);
      return `negotiated=${initJson.result.protocolVersion}`;
    });

    await runCheck(results, 'MCP tools/call deliver_prompt persists log & offloads artifact', async () => {
      const res = await postMcp({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'deliver_prompt',
          arguments: {
            prompt: 'Verification prompt validating stateless agent delivery and artifact storage.',
            saveAsArtifact: true,
            metadata: { verifier: 'scripts/verify-mcp.ts' },
          },
        },
      });
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        result: {
          isError?: boolean;
          structuredContent: {
            runId: string;
            storage: { persisted: boolean; artifactOffloaded: boolean; artifactUri: string };
          };
        };
      };
      assert.notEqual(json.result.isError, true);
      assert.equal(json.result.structuredContent.storage.persisted, true);
      assert.equal(json.result.structuredContent.storage.artifactOffloaded, true);
      createdRunId = json.result.structuredContent.runId;
      createdArtifactUri = json.result.structuredContent.storage.artifactUri;
      return `runId=${createdRunId}`;
    });

    await runCheck(results, 'MCP resources/read retrieves offloaded response artifact', async () => {
      assert.ok(createdArtifactUri, 'No artifact URI captured from deliver_prompt');
      const res = await postMcp({
        jsonrpc: '2.0',
        id: 3,
        method: 'resources/read',
        params: { uri: createdArtifactUri },
      });
      assert.equal(res.status, 200);
      const json = (await res.json()) as { result: { contents: Array<{ text: string }> } };
      assert.ok(json.result.contents[0].text.length > 0);
      return `read ${json.result.contents[0].text.length} chars from ${createdArtifactUri}`;
    });

    await runCheck(results, 'MCP Streamable HTTP SSE framing works on Accept: text/event-stream', async () => {
      const res = await postMcp(
        { jsonrpc: '2.0', id: 4, method: 'ping' },
        { accept: 'text/event-stream' },
      );
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
      const body = await res.text();
      assert.match(body, /^event: message\ndata: /);
      return 'SSE event frame verified';
    });

    await runCheck(results, 'MCP tools/call delete_run cleans up verification data', async () => {
      assert.ok(createdRunId, 'No runId to clean up');
      const res = await postMcp({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'delete_run', arguments: { runId: createdRunId } },
      });
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        result: { structuredContent: { deletedRun: boolean; deletedArtifact: boolean } };
      };
      assert.equal(json.result.structuredContent.deletedRun, true);
      assert.equal(json.result.structuredContent.deletedArtifact, true);
      return `deleted ${createdRunId} + artifact`;
    });
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  console.log(`\nMCP Connector Verification Report (${baseUrl})\n`);
  for (const r of results) {
    const icon = r.passed ? 'PASS' : 'FAIL';
    console.log(`  [${icon}] ${r.name} (${r.durationMs}ms) — ${r.detail}`);
  }

  const failed = results.filter((r) => !r.passed);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} checks passed.\n`);

  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

await main();
