import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { getClientIp } from "@/lib/auth/middleware"
import { createPublicToolDeps } from "@/lib/mcp/public-deps"
import { createPublicCityMcpServer } from "@/lib/mcp/public-tools"
import { checkRateLimit, type RateLimitConfig } from "@/lib/rate-limit"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 30

// The city's public MCP door: POST /api/mcp/public (Streamable HTTP, stateless, JSON answers),
// built on the same MCP SDK server as the hire door at /api/mcp. Anonymous and read-only: only
// the five city tools from lib/mcp/public-tools.ts, nothing that pays or reads a person's data.
// It never answers 401 and no OAuth metadata names it, so clients do not try to log in here.
// The auth middleware lets it through without an API key; this route limits each IP itself, so
// a refusal is a JSON-RPC answer with CORS headers that a browser MCP client can read.

const publicDoorRateLimit: RateLimitConfig = { maxRequests: 120, windowMs: 60_000 }

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Expose-Headers": "Mcp-Protocol-Version",
  "Access-Control-Max-Age": "600",
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers)
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value)
  headers.set("Cache-Control", "no-store")
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

function rpcError(status: number, code: number, message: string, extra: Record<string, string> = {}): Response {
  return withCors(new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "Content-Type": "application/json", ...extra },
  }))
}

export async function POST(req: Request): Promise<Response> {
  const limit = checkRateLimit(`mcp-public:${getClientIp(req)}`, publicDoorRateLimit)
  if (!limit.allowed) {
    return rpcError(429, -32000, "Too many requests. Wait and retry.", { "Retry-After": String(limit.retryAfterSeconds) })
  }
  const server = createPublicCityMcpServer(createPublicToolDeps(req.url))
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  await server.connect(transport)
  return withCors(await transport.handleRequest(req))
}

// No server-to-client stream and no sessions: GET and DELETE are not offered.
function methodNotAllowed(): Response {
  return rpcError(405, -32000, "Method not allowed: this door is stateless, use POST.", { Allow: "POST, OPTIONS" })
}

export async function GET(): Promise<Response> {
  return methodNotAllowed()
}

export async function DELETE(): Promise<Response> {
  return methodNotAllowed()
}

export async function OPTIONS(): Promise<Response> {
  return withCors(new Response(null, { status: 204 }))
}
