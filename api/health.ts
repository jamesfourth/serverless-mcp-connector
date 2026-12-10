import { handleHealthRequest } from '../lib/mcp/http.js';

export async function GET(request: Request): Promise<Response> {
  return handleHealthRequest(request);
}

export async function OPTIONS(request: Request): Promise<Response> {
  return handleHealthRequest(request);
}
