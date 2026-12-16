import { createCityMcpConfig } from "@/lib/mcp/city-tools"
import { handleMcpPost } from "@/lib/mcp/server"
import { checkRateLimit, type RateLimitConfig } from "@/lib/rate-limit"
import { getReceiptsSnapshot } from "@/lib/receipts/snapshot"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 30

// The city's MCP door: POST https://<host>/mcp (Streamable HTTP, JSON answers, no session).
// Public and read-only, so it sits outside /api and its auth middleware.

const mcpRateLimit: RateLimitConfig = { maxRequests: 120, windowMs: 60_000 }

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, accept, mcp-protocol-version, mcp-session-id",
}

function withCors(response: Response): Response {
  for (const [key, value] of Object.entries(CORS_HEADERS)) response.headers.set(key, value)
  return response
}

function clientKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
  return `mcp:${forwarded || request.headers.get("x-real-ip") || "unknown"}`
}

const config = createCityMcpConfig({
  loadReceipts: async () => (await getReceiptsSnapshot()).records,
  env: process.env,
})

export async function POST(request: Request): Promise<Response> {
  const limit = checkRateLimit(clientKey(request), mcpRateLimit)
  if (!limit.allowed) {
    return withCors(Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Too many requests. Wait and retry." } },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
    ))
  }
  return withCors(await handleMcpPost(config, request, { origin: new URL(request.url).origin }))
}

// No server-to-client stream and no sessions: GET and DELETE are not offered.
export function GET(): Response {
  return withCors(new Response("This MCP door answers POST only.", { status: 405, headers: { Allow: "POST, OPTIONS" } }))
}

export function DELETE(): Response {
  return GET()
}

export function OPTIONS(): Response {
  return withCors(new Response(null, { status: 204 }))
}
