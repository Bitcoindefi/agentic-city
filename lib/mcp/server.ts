// A small, stateless MCP server over Streamable HTTP. It answers every POST with one JSON body
// (no SSE stream, no session), which the spec allows and which fits Vercel functions: any
// instance can answer any request. Only tools are offered; nothing here writes state.

export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const
export const LATEST_PROTOCOL_VERSION = MCP_PROTOCOL_VERSIONS[0]

export type JsonSchema = Record<string, unknown>
export type JsonRpcId = string | number | null

export interface McpContext {
  /** Public origin of this deployment, e.g. https://agentic-city.vercel.app */
  origin: string
}

export interface McpToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface McpTool {
  name: string
  description: string
  inputSchema: JsonSchema
  annotations?: McpToolAnnotations
  run(args: Record<string, unknown>, context: McpContext): unknown | Promise<unknown>
}

export interface McpServerConfig {
  name: string
  version: string
  instructions: string
  tools: McpTool[]
}

/** A refusal the caller can fix (bad argument, unknown id). It becomes a tool result with isError. */
export class McpToolError extends Error {}

type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string } }

export const JSON_RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
} as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function rpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } }
}

function negotiateVersion(requested: unknown): string {
  return typeof requested === "string" && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : LATEST_PROTOCOL_VERSION
}

function toolResult(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2)
  return isRecord(value)
    ? { content: [{ type: "text", text }], structuredContent: value, isError: false }
    : { content: [{ type: "text", text }], isError: false }
}

async function callTool(config: McpServerConfig, params: unknown, context: McpContext, id: JsonRpcId): Promise<JsonRpcResponse> {
  if (!isRecord(params) || typeof params.name !== "string") {
    return rpcError(id, JSON_RPC_ERRORS.invalidParams, "tools/call needs a tool name.")
  }
  const tool = config.tools.find((candidate) => candidate.name === params.name)
  if (!tool) return rpcError(id, JSON_RPC_ERRORS.invalidParams, `Unknown tool: ${params.name.slice(0, 64)}`)
  const args = isRecord(params.arguments) ? params.arguments : {}
  try {
    return { jsonrpc: "2.0", id, result: toolResult(await tool.run(args, context)) }
  } catch (error) {
    if (error instanceof McpToolError) {
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: error.message }], isError: true } }
    }
    console.error(`[mcp] tool ${tool.name} failed:`, error instanceof Error ? error.message : error)
    return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "The city could not answer this time. Try again shortly." }], isError: true } }
  }
}

/** Handles one JSON-RPC message. Returns null for notifications, which get no answer. */
export async function handleMcpMessage(config: McpServerConfig, message: unknown, context: McpContext): Promise<JsonRpcResponse | null> {
  if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    const id = isRecord(message) && (typeof message.id === "string" || typeof message.id === "number") ? message.id : null
    return rpcError(id, JSON_RPC_ERRORS.invalidRequest, "Expected a JSON-RPC 2.0 request.")
  }
  const isNotification = !("id" in message)
  if (isNotification) return null
  const id = (typeof message.id === "string" || typeof message.id === "number") ? message.id : null
  const params = message.params

  switch (message.method) {
    case "initialize":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiateVersion(isRecord(params) ? params.protocolVersion : undefined),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: config.name, version: config.version },
          instructions: config.instructions,
        },
      }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} }
    case "tools/list":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: config.tools.map(({ name, description, inputSchema, annotations }) => ({
            name,
            description,
            inputSchema,
            ...(annotations ? { annotations } : {}),
          })),
        },
      }
    case "tools/call":
      return callTool(config, params, context, id)
    default:
      return rpcError(id, JSON_RPC_ERRORS.methodNotFound, `Method not supported: ${message.method.slice(0, 64)}`)
  }
}

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" }

/** Streamable HTTP POST: one message or a batch in, JSON out; 202 when only notifications came in. */
export async function handleMcpPost(config: McpServerConfig, request: Request, context: McpContext): Promise<Response> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return new Response(JSON.stringify(rpcError(null, JSON_RPC_ERRORS.parse, "The body is not valid JSON.")), { status: 400, headers: JSON_HEADERS })
  }

  if (Array.isArray(body)) {
    if (body.length === 0 || body.length > 20) {
      return new Response(JSON.stringify(rpcError(null, JSON_RPC_ERRORS.invalidRequest, "Send 1 to 20 messages per batch.")), { status: 400, headers: JSON_HEADERS })
    }
    const answers = (await Promise.all(body.map((message) => handleMcpMessage(config, message, context)))).filter((answer) => answer !== null)
    return answers.length === 0 ? new Response(null, { status: 202 }) : new Response(JSON.stringify(answers), { status: 200, headers: JSON_HEADERS })
  }

  const answer = await handleMcpMessage(config, body, context)
  return answer === null ? new Response(null, { status: 202 }) : new Response(JSON.stringify(answer), { status: 200, headers: JSON_HEADERS })
}
