import assert from 'node:assert/strict';
import test from 'node:test';
import { authenticateRequest, buildCorsHeaders, safeEqualSecret } from '../lib/auth.ts';
import { loadConfig } from '../lib/config.ts';

test('safeEqualSecret compares strings in constant time', () => {
  assert.equal(safeEqualSecret('super-secret-key', 'super-secret-key'), true);
  assert.equal(safeEqualSecret('super-secret-key', 'super-secret-keX'), false);
  assert.equal(safeEqualSecret('short', 'much-longer-secret'), false);
});

test('authenticateRequest enforces Bearer token and x-api-key when MCP_API_KEY is set', () => {
  const config = loadConfig({
    MCP_API_KEY: 'test-token-123',
    MCP_ALLOW_PUBLIC: 'false',
  });

  const missingReq = new Request('https://example.com/api/mcp', { method: 'POST' });
  const missingResult = authenticateRequest(missingReq, config);
  assert.equal(missingResult.authorized, false);
  assert.equal(missingResult.status, 401);

  const wrongReq = new Request('https://example.com/api/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer wrong-token' },
  });
  assert.equal(authenticateRequest(wrongReq, config).authorized, false);

  const bearerReq = new Request('https://example.com/api/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer test-token-123' },
  });
  const bearerResult = authenticateRequest(bearerReq, config);
  assert.equal(bearerResult.authorized, true);
  assert.equal(bearerResult.mode, 'bearer');

  const apiKeyReq = new Request('https://example.com/api/mcp', {
    method: 'POST',
    headers: { 'x-api-key': 'test-token-123' },
  });
  assert.equal(authenticateRequest(apiKeyReq, config).authorized, true);
});

test('authenticateRequest fails closed in production when MCP_API_KEY is unset and public mode is off', () => {
  const prodConfig = loadConfig({
    VERCEL_ENV: 'production',
  });
  const req = new Request('https://example.com/api/mcp', { method: 'POST' });
  const result = authenticateRequest(req, prodConfig);
  assert.equal(result.authorized, false);
  assert.equal(result.status, 503);
});

test('authenticateRequest allows public access in local dev and bearer-optional mode when configured', () => {
  const devConfig = loadConfig({
    MCP_ALLOW_PUBLIC: 'true',
  });
  const req = new Request('http://127.0.0.1:3000/api/mcp', { method: 'POST' });
  const result = authenticateRequest(req, devConfig);
  assert.equal(result.authorized, true);
  assert.equal(result.mode, 'public');

  const optionalBearerConfig = loadConfig({
    MCP_API_KEY: 'optional-secret',
    MCP_ALLOW_PUBLIC: 'true',
  });
  const unauthOptional = authenticateRequest(req, optionalBearerConfig);
  assert.equal(unauthOptional.authorized, true);
  assert.equal(unauthOptional.mode, 'public');

  const fallbackBoolProd = loadConfig({
    VERCEL_ENV: 'production',
    MCP_ALLOW_PUBLIC: 'not-a-boolean',
  });
  assert.equal(fallbackBoolProd.auth.allowPublic, false);
});

test('buildCorsHeaders respects comma-separated allowlist and falls back to first allowed origin', () => {
  const config = loadConfig({
    MCP_CORS_ORIGIN: 'https://a.example.com, https://b.example.com',
  });
  const req = new Request('https://api.example.com/api/mcp', {
    headers: { origin: 'https://b.example.com' },
  });
  const headers = buildCorsHeaders(req, config);
  assert.equal(headers['Access-Control-Allow-Origin'], 'https://b.example.com');
  assert.match(headers['Access-Control-Allow-Headers'], /Authorization/);

  const unlistedReq = new Request('https://api.example.com/api/mcp', {
    headers: { origin: 'https://unlisted.example.com' },
  });
  const fallbackHeaders = buildCorsHeaders(unlistedReq, config);
  assert.equal(fallbackHeaders['Access-Control-Allow-Origin'], 'https://a.example.com');
});
