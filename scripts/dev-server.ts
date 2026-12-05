import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as healthRoute from '../api/health.ts';
import * as mcpRoute from '../api/mcp.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

async function loadDotEnv(filePath: string): Promise<void> {
  try {
    const content = await readFile(filePath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIndex = line.indexOf('=');
      if (eqIndex <= 0) continue;
      const key = line.slice(0, eqIndex).trim();
      let value = line.slice(eqIndex + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch {
    // Ignore missing .env files
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

async function toWebRequest(req: IncomingMessage, origin: string): Promise<Request> {
  const method = (req.method ?? 'GET').toUpperCase();
  const url = new URL(req.url ?? '/', origin);
  const headers = new Headers();

  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (value !== undefined) {
      headers.set(key, value);
    }
  }

  const hasBody = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  const body = hasBody ? await readBody(req) : undefined;

  return new Request(url, {
    method,
    headers,
    body: body && body.byteLength > 0 ? new Uint8Array(body) : undefined,
  });
}

async function sendWebResponse(webResponse: Response, res: ServerResponse): Promise<void> {
  res.statusCode = webResponse.status;
  webResponse.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  const body = Buffer.from(await webResponse.arrayBuffer());
  res.end(body);
}

async function serveStatic(pathname: string, res: ServerResponse): Promise<boolean> {
  const normalized = pathname === '/' ? '/index.html' : pathname;
  const candidate = path.resolve(PUBLIC_DIR, `.${normalized}`);
  if (!candidate.startsWith(PUBLIC_DIR + path.sep) && candidate !== PUBLIC_DIR) {
    return false;
  }

  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    const ext = path.extname(candidate).toLowerCase();
    const content = await readFile(candidate);
    res.statusCode = 200;
    res.setHeader('content-type', MIME_TYPES[ext] ?? 'application/octet-stream');
    res.end(content);
    return true;
  } catch {
    return false;
  }
}

export async function createLocalDevServer(port = Number(process.env.PORT ?? 3000)) {
  await loadDotEnv(path.join(PROJECT_ROOT, '.env.local'));
  await loadDotEnv(path.join(PROJECT_ROOT, '.env'));

  const server = createServer(async (req, res) => {
    const host = req.headers.host ?? `127.0.0.1:${port}`;
    const origin = `http://${host}`;
    const url = new URL(req.url ?? '/', origin);
    const method = (req.method ?? 'GET').toUpperCase();

    try {
      if (url.pathname === '/api/mcp') {
        const webReq = await toWebRequest(req, origin);
        const handler =
          method === 'POST'
            ? mcpRoute.POST
            : method === 'GET'
              ? mcpRoute.GET
              : method === 'DELETE'
                ? mcpRoute.DELETE
                : mcpRoute.OPTIONS;
        const webRes = await handler(webReq);
        await sendWebResponse(webRes, res);
        return;
      }

      if (url.pathname === '/api/health') {
        const webReq = await toWebRequest(req, origin);
        const handler = method === 'OPTIONS' ? healthRoute.OPTIONS : healthRoute.GET;
        const webRes = await handler(webReq);
        await sendWebResponse(webRes, res);
        return;
      }

      if (method === 'GET' || method === 'HEAD') {
        const served = await serveStatic(url.pathname, res);
        if (served) return;
      }

      res.statusCode = 404;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Not Found', path: url.pathname }));
    } catch (error) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          error: error instanceof Error ? error.message : 'Internal Server Error',
        }),
      );
    }
  });

  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 3000);
  const server = await createLocalDevServer(port);
  server.listen(port, '127.0.0.1', () => {
    console.log(`Serverless MCP Connector dev server listening on http://127.0.0.1:${port}`);
    console.log(`  Static manifest: http://127.0.0.1:${port}/`);
    console.log(`  Health check:    http://127.0.0.1:${port}/api/health`);
    console.log(`  MCP endpoint:    http://127.0.0.1:${port}/api/mcp`);
  });
}
