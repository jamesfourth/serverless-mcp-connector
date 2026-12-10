# Serverless MCP Connector

[![CI](https://github.com/jamesfourth/serverless-mcp-connector/actions/workflows/ci.yml/badge.svg)](https://github.com/jamesfourth/serverless-mcp-connector/actions/workflows/ci.yml)
[![MCP Protocol](https://img.shields.io/badge/MCP-2025--03--26%20Streamable%20HTTP-0f766e.svg)](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports#streamable-http)
[![Runtime Dependencies](https://img.shields.io/badge/runtime%20dependencies-0-16a34a.svg)](./package.json)
[![Line Coverage Gate](https://img.shields.io/badge/coverage%20gate-%E2%89%A590%25%20lines-2563eb.svg)](./.github/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-64748b.svg)](./LICENSE)

[![Deploy with Vercel](https://vercel.com/button)][deploy-vercel-url]

A zero-dependency, stateless **Model Context Protocol (MCP) Streamable HTTP** connector built for **Vercel**:

- **Static / Edge layer (`public/`)** — Zero-build service status page (`index.html`) and machine-readable discovery manifest (`/.well-known/mcp.json`) served directly from Vercel's Edge CDN.
- **Serverless MCP Route (`api/mcp.ts`)** — Stateless JSON-RPC 2.0 Streamable HTTP handler (`POST`, `DELETE`, `OPTIONS`; `GET` returns `405` per spec) that delivers prompts to a downstream agent and returns the response.
- **Pluggable Agent Backend (`lib/agent/`)** — Supports `openai` (and OpenAI-compatible APIs), `anthropic`, `gemini`, custom HTTP `webhook`, and a deterministic `mock` provider for local testing.
- **Pluggable Storage (`lib/storage/`)** — Supports **Vercel Blob** (REST API), **Cloudflare R2** (S3-compatible API with built-in AWS SigV4 signing), and a **local filesystem** fallback for dev. Persists execution logs and offloads large response artifacts with MCP resource URIs.
- **Bearer Auth (`lib/auth.ts`)** — Constant-time `Authorization: Bearer <MCP_API_KEY>` / `x-api-key` verification with an explicit `MCP_ALLOW_PUBLIC=true` toggle for local dev (fails closed with HTTP `503` in production if unconfigured).

## Architecture & Two Separate API Keys

```text
MCP Client (Claude / Cursor / Agent)
   │  POST /api/mcp (JSON-RPC 2.0 + Authorization: Bearer <MCP_API_KEY>)
   ▼
Vercel Serverless Function (api/mcp.ts)
   ├── lib/auth.ts        → Timing-safe check against MCP_API_KEY & CORS
   ├── lib/mcp/           → Stateless MCP Streamable HTTP server
   ├── lib/agent/         → Downstream call using AGENT_PROVIDER & AGENT_API_KEY
   └── lib/storage/       → Execution logs & large artifacts (Vercel Blob / Cloudflare R2 / Local)

Vercel Static / Edge CDN (public/)
   ├── /                  → Service status & copyable client configuration
   └── /.well-known/mcp.json → Machine-readable discovery descriptor
```

> [!IMPORTANT]
> **There are two completely separate keys — do not put the same value in both:**
> 1. **`MCP_API_KEY`** protects *your* `/api/mcp` endpoint. You generate this secret yourself (for example with `openssl rand -hex 32`), store it on the server, and give it to MCP clients that connect to this server.
> 2. **`AGENT_API_KEY`** is the API key issued by your downstream model provider (`openai`, `anthropic`, or `gemini`) so this server can forward prompts to that provider.

## Quickstart (Local)

Requires **Node.js 22+**. Node 22 executes TypeScript directly, so running tests, the verifier, and the dev server requires **no `npm install` and no build step**.

### 1. Clone the repository, create a local env file, and run checks

All `npm run ...` commands are scripts defined in this repository's [`package.json`](./package.json) and must be run from inside the cloned `serverless-mcp-connector` directory:

```bash
git clone https://github.com/jamesfourth/serverless-mcp-connector.git
cd serverless-mcp-connector
cp .env.example .env.local
npm run test:coverage
npm run verify
```

### 2. Start the local server (Terminal 1)

```bash
npm run dev
```

This starts a local server on `http://127.0.0.1:3000` using `.env.local` (which defaults to `AGENT_PROVIDER=mock` and `MCP_ALLOW_PUBLIC=true` for zero-config local testing). Leave this terminal running.

### 3. Test the running server (Terminal 2)

```bash
# Health check (always public; never exposes secret values)
curl http://127.0.0.1:3000/api/health

# Deliver a prompt via MCP tools/call
# (If you set MCP_API_KEY in .env.local and MCP_ALLOW_PUBLIC=false,
#  also add: -H "Authorization: Bearer YOUR_MCP_API_KEY")
curl -X POST http://127.0.0.1:3000/api/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "deliver_prompt",
      "arguments": {
        "prompt": "Summarize the latest deployment status."
      }
    }
  }'
```

## Configuration (Environment Variables)

Every setting below is configured as its **own separate environment variable** — one `NAME=value` line in `.env.local`, or one separate **Key** / **Value** row in **Vercel Project Settings → Environment Variables**. Do not combine multiple variable names into one field.

See [`.env.example`](./.env.example) for a copy-ready template with inline comments.

### 1. Security & Server Identity

| Variable Name | Required? | Default | Value / Format |
| :--- | :--- | :--- | :--- |
| `MCP_API_KEY` | Required in production | *(unset)* | A random secret you generate (e.g. `openssl rand -hex 32`). Clients send this in `Authorization: Bearer <MCP_API_KEY>` or `x-api-key: <MCP_API_KEY>`. |
| `MCP_ALLOW_PUBLIC` | Recommended in production | `false` in production; `true` locally when `MCP_API_KEY` is unset | Set to `false` in production. In production (`VERCEL_ENV=production`), `/api/mcp` fails closed with HTTP `503` if `MCP_API_KEY` is unset and `MCP_ALLOW_PUBLIC` is not `true`. |
| `MCP_CORS_ORIGIN` | Optional | `*` | `*` or a comma-separated list of allowed origins (e.g. `https://app.example.com,https://admin.example.com`). |
| `MCP_SERVER_NAME` | Optional | `serverless-mcp-connector` | Server name reported in `/api/health` and MCP `initialize`. |

### 2. Downstream Agent Backend

Set `AGENT_PROVIDER` to one of the five provider names below, then add the separate key/URL variable required by that provider.

> [!NOTE]
> For `AGENT_API_KEY`, enter only the **raw key value** (for example `sk-...`, `sk-ant-...`, or `AIza...`). Do **not** include a `Bearer ` prefix — each provider adapter formats its own authentication header automatically (`Authorization: Bearer` for OpenAI/webhook, `x-api-key` for Anthropic, `x-goog-api-key` for Gemini).

| Variable Name | Required? | Default | Value / Format |
| :--- | :--- | :--- | :--- |
| `AGENT_PROVIDER` | Optional | `mock` | One of: `mock`, `openai`, `anthropic`, `gemini`, `webhook` (case-insensitive). |
| `AGENT_API_KEY` | Required for `openai`, `anthropic`, `gemini`; optional for `webhook` | *(unset)* | Raw API key from your provider (or optional Bearer secret sent to your webhook). |
| `AGENT_WEBHOOK_URL` | Required when `AGENT_PROVIDER=webhook` | *(unset)* | Full HTTPS URL that accepts `POST` JSON prompt payloads (e.g. `https://agent.example.com/respond`). |
| `AGENT_MODEL` | Recommended (optional) | Provider default (`gpt-4o-mini`, `claude-sonnet-5-5`, `gemini-3.5-flash-lite`) | Model identifier to request from the selected provider. Setting this explicitly is recommended so upstream provider model retirements don't unexpectedly break deployments. |
| `AGENT_BASE_URL` | Optional | Provider default API origin | Custom API base URL for OpenAI-compatible services (OpenRouter, Groq, Ollama) or custom proxies. |
| `AGENT_SYSTEM_PROMPT` | Optional | *(unset)* | Default system prompt used when a caller does not pass `systemPrompt`. |
| `AGENT_TIMEOUT_MS` | Optional | `45000` | Upstream request timeout in milliseconds (positive integer). |

**Copy-ready examples (each line is one separate environment variable):**

```env
# Example A: Gemini
AGENT_PROVIDER=gemini
AGENT_API_KEY=AIza...
AGENT_MODEL=gemini-3.5-flash-lite

# Example B: OpenAI (or OpenAI-compatible provider)
AGENT_PROVIDER=openai
AGENT_API_KEY=sk-...
AGENT_MODEL=gpt-4o-mini
# AGENT_BASE_URL=https://openrouter.ai/api/v1

# Example C: Anthropic
AGENT_PROVIDER=anthropic
AGENT_API_KEY=sk-ant-...
AGENT_MODEL=claude-sonnet-5-5

# Example D: Custom Webhook
AGENT_PROVIDER=webhook
AGENT_WEBHOOK_URL=https://your-agent.example.com/respond
# AGENT_API_KEY=optional-shared-bearer-secret
```

### 3. Storage Backend (Execution Logs & Offloaded Artifacts)

| Variable Name | Required? | Default | Value / Format |
| :--- | :--- | :--- | :--- |
| `STORAGE_PROVIDER` | Optional | `auto` | One of: `auto`, `vercel-blob`, `r2`, `local`. With `auto`, the connector picks `vercel-blob` if `BLOB_READ_WRITE_TOKEN` is set, else `r2` if all required `R2_*` variables are set, else `local`. |
| `STORAGE_PREFIX` | Optional | `mcp-connector` | Key prefix inside the bucket/store. |
| `ARTIFACT_INLINE_THRESHOLD_BYTES` | Optional | `16384` | Responses larger than this byte size are offloaded to storage and referenced via `mcp://connector/artifacts/{runId}`. |
| `BLOB_READ_WRITE_TOKEN` | Required for `vercel-blob` | *(unset)* | Added automatically by Vercel when you link a Vercel Blob store to your project. |
| `BLOB_API_URL` | Optional | `https://blob.vercel-storage.com` | Override origin for the Vercel Blob REST API. |
| `R2_ACCOUNT_ID` | Required for `r2` (unless `R2_ENDPOINT` is set) | *(unset)* | Cloudflare account ID (builds `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`). |
| `R2_ENDPOINT` | Required for `r2` (unless `R2_ACCOUNT_ID` is set) | *(unset)* | Full S3-compatible endpoint URL. |
| `R2_BUCKET_NAME` | Required for `r2` | *(unset)* | Target R2 bucket name. |
| `R2_ACCESS_KEY_ID` | Required for `r2` | *(unset)* | R2 S3 API Access Key ID. |
| `R2_SECRET_ACCESS_KEY` | Required for `r2` | *(unset)* | R2 S3 API Secret Access Key. |
| `R2_REGION` | Optional | `auto` | AWS SigV4 signing region (`auto` for Cloudflare R2). |
| `LOCAL_STORAGE_DIR` | Optional (`local` only) | `.data/storage` (or `/tmp/mcp-connector-storage` on Vercel) | Directory path for local JSON logs and artifacts. Note: `/tmp` on Vercel is ephemeral across cold starts. |

## Deploy to Vercel

[![Deploy with Vercel](https://vercel.com/button)][deploy-vercel-url]

1. **Import or deploy the repository**
   Click **Deploy with Vercel** above (which clones the repo and prompts for your initial environment variables), or import this repository in the Vercel dashboard / run `vercel` directly from the project root.

2. **Add Environment Variables in Vercel**
   Open **Project Settings → Environment Variables** and add each row below as its **own separate variable** (one Key and one Value per row):

   | Key (Name) | Value | Notes |
   | :--- | :--- | :--- |
   | `MCP_API_KEY` | *(output of `openssl rand -hex 32`)* | Secret your MCP clients will send to `/api/mcp`. |
   | `MCP_ALLOW_PUBLIC` | `false` | Enforces authentication on `/api/mcp`. |
   | `AGENT_PROVIDER` | `openai`, `anthropic`, `gemini`, or `webhook` | Pick the downstream backend you want to use. |
   | `AGENT_API_KEY` | *(raw key from your LLM provider)* | Required for `openai`, `anthropic`, and `gemini` (optional Bearer secret for `webhook`). Do not add `Bearer `. |
   | `AGENT_WEBHOOK_URL` | *(https://...)* | Add **only** if `AGENT_PROVIDER` is `webhook`. |
   | `AGENT_MODEL` | *(e.g. `gemini-3.5-flash-lite`, `gpt-4o-mini`, or `claude-sonnet-5-5`)* | Recommended so provider model retirements don't break your deployment. Omit to use the built-in default for your provider. |

3. **Configure Persistent Storage (choose one)**
   - **Option A — Vercel Blob (simplest):** In your Vercel project, go to **Storage → Create / Connect Store → Blob**. Vercel automatically adds the `BLOB_READ_WRITE_TOKEN` environment variable, and `STORAGE_PROVIDER=auto` selects Vercel Blob automatically.
   - **Option B — Cloudflare R2:** Add these four separate environment variables in **Project Settings → Environment Variables**:
     - `R2_ACCOUNT_ID` (or `R2_ENDPOINT`)
     - `R2_BUCKET_NAME`
     - `R2_ACCESS_KEY_ID`
     - `R2_SECRET_ACCESS_KEY`
     With `STORAGE_PROVIDER=auto` (default), the connector selects R2 automatically when all four are set.
   - **Redeploy** after adding or changing environment variables so the new values take effect.

4. **Verify the live deployment**

   - **Option A — Quick check without cloning the repository (browser + `curl`):**
     1. Open `https://<your-deployment>.vercel.app/api/health` in your browser and confirm `"status"` is `"ok"`, `"auth.mode"` is `"bearer-required"`, and `"agent.provider"` / `"storage.resolvedProvider"` match what you configured.
     2. Send a `ping` request to `/api/mcp` using the `MCP_API_KEY` from step 2:
        ```bash
        curl -X POST https://<your-deployment>.vercel.app/api/mcp \
          -H "Content-Type: application/json" \
          -H "Accept: application/json, text/event-stream" \
          -H "Authorization: Bearer YOUR_MCP_API_KEY" \
          -d '{"jsonrpc":"2.0","id":1,"method":"ping"}'
        ```

   - **Option B — Full 9-check automated verifier (requires a local clone of this repo + Node.js 22+):**
     `npm run verify` is **not** a package on npm — it runs this repository's local script [`scripts/verify-mcp.ts`](./scripts/verify-mcp.ts) defined in [`package.json`](./package.json), so it must be executed from **inside the cloned `serverless-mcp-connector` directory**:

     ```bash
     git clone https://github.com/jamesfourth/serverless-mcp-connector.git
     cd serverless-mcp-connector
     ```

     Then run it, replacing the two placeholders with your deployed Vercel URL and the `MCP_API_KEY` from step 2:

     *macOS / Linux (bash or zsh):*
     ```bash
     MCP_TARGET_URL="https://your-deployment.vercel.app" \
     MCP_API_KEY="paste-your-mcp-api-key-here" \
     npm run verify
     ```

     *Windows (PowerShell):*
     ```powershell
     $env:MCP_TARGET_URL="https://your-deployment.vercel.app"
     $env:MCP_API_KEY="paste-your-mcp-api-key-here"
     npm run verify
     ```

5. **Connect your MCP client**
   Point your MCP client (Claude, Cursor, or another Streamable HTTP client) to `https://<your-deployment>.vercel.app/api/mcp`. Replace `YOUR_MCP_API_KEY` with the `MCP_API_KEY` secret from step 2 (not your LLM provider key), and keep the `Bearer ` prefix:

   ```json
   {
     "mcpServers": {
       "serverless-connector": {
         "type": "http",
         "url": "https://<your-deployment>.vercel.app/api/mcp",
         "headers": {
           "Authorization": "Bearer YOUR_MCP_API_KEY"
         }
       }
     }
   }
   ```

## MCP Surface

### Tools
| Tool | Description |
| :--- | :--- |
| `deliver_prompt` | Sends `prompt` (with optional `systemPrompt`, `model`, `temperature`, `maxTokens`, `metadata`, `persist`, `saveAsArtifact`) to the downstream agent and returns the response plus storage resource links. |
| `list_runs` | Lists persisted execution logs from Blob/R2/local storage with pagination (`limit`, `cursor`). |
| `get_run` | Retrieves a persisted run log by `runId` (and optionally loads the offloaded artifact body). |
| `delete_run` | Removes a persisted run log and its offloaded artifact from storage. |

### Resources
| URI Template | MIME Type | Contents |
| :--- | :--- | :--- |
| `mcp://connector/runs/{runId}` | `application/json` | Full execution log (prompt, model, latency, token usage, preview, metadata). |
| `mcp://connector/artifacts/{runId}` | `text/markdown` | Full offloaded response body when size exceeds `ARTIFACT_INLINE_THRESHOLD_BYTES` (default `16384`) or `saveAsArtifact: true`. |

### Prompts
- `agent_handoff` — Formats an `objective`, optional `context`, and optional `format` into a structured handoff message.

## Testing & Verification

Every claim (zero runtime dependencies, MCP Streamable HTTP conformance, Bearer auth, AWS SigV4 signing, R2/Blob persistence, and artifact offloading) is verified automatically in [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) on **Node 22 and Node 24**.

All `npm run ...` commands below are local scripts defined in [`package.json`](./package.json) (not external npm packages) and must be run from **inside your local clone of `serverless-mcp-connector`** with **Node.js 22+**:

```bash
# 1. Run all unit, integration, and MCP conformance tests (enforces >= 90% line coverage; no npm install needed)
npm run test:coverage

# 2. Run the live HTTP black-box MCP conformance verifier against an ephemeral local server (no npm install needed)
npm run verify

# 3. Run the same black-box verifier against a live deployed Vercel URL (bash/zsh; see Deploy step 4 for PowerShell)
MCP_TARGET_URL="https://your-deployment.vercel.app" MCP_API_KEY="your-mcp-api-key" npm run verify

# 4. Run strict TypeScript typechecking (installs devDependencies: typescript + @types/node)
npm install
npm run typecheck
```

| Verification Layer | Command | What It Validates |
| :--- | :--- | :--- |
| Unit & Conformance Suite | `npm run test:coverage` | 22 tests across auth/CORS, SigV4 + R2/Blob/Local storage, all 5 agent adapters, JSON-RPC error codes (`-32700` to `-32002`), batch requests, SSE framing, artifact offloading, and `>=90%` line coverage (currently `100%`). |
| Live HTTP Verifier | `npm run verify` | 9 end-to-end HTTP checks against `/api/health`, `/.well-known/mcp.json`, and `/api/mcp` (`401` enforcement, `405` on `GET`, `initialize`, `202` notification, `deliver_prompt`, `resources/read`, SSE framing, `delete_run`). |
| CI Zero-Dep Gate | `.github/workflows/ci.yml` | Asserts `package.json` has `0` runtime `dependencies` and runs strict `tsc --noEmit`. |

## License

[MIT](./LICENSE)

[deploy-vercel-url]: https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fjamesfourth%2Fserverless-mcp-connector&project-name=serverless-mcp-connector&repository-name=serverless-mcp-connector&demo-title=Serverless%20MCP%20Connector&demo-description=Zero-dependency%2C%20stateless%20Model%20Context%20Protocol%20%28MCP%29%20Streamable%20HTTP%20connector%20built%20for%20Vercel.&demo-url=https%3A%2F%2Fserverless-mcp-connector.vercel.app&env=MCP_API_KEY%2CMCP_ALLOW_PUBLIC%2CAGENT_PROVIDER%2CAGENT_API_KEY&envDefaults=%7B%22MCP_ALLOW_PUBLIC%22%3A%22false%22%7D&envDescription=MCP_API_KEY%20is%20a%20random%20secret%20you%20generate%20for%20%2Fapi%2Fmcp%20clients%3B%20AGENT_PROVIDER%20is%20openai%2C%20anthropic%2C%20gemini%2C%20webhook%2C%20or%20mock%3B%20AGENT_API_KEY%20is%20your%20raw%20LLM%20provider%20key.&envLink=https%3A%2F%2Fgithub.com%2Fjamesfourth%2Fserverless-mcp-connector%23configuration-environment-variables
