import { describe, expect, it } from "vitest"
import { handleMcpMessage, handleMcpPost, LATEST_PROTOCOL_VERSION, McpToolError, type McpServerConfig } from "@/lib/mcp/server"

const context = { origin: "https://city.test" }

const config: McpServerConfig = {
  name: "test-city",
  version: "0.0.1",
  instructions: "Read only.",
  tools: [
    { name: "echo", description: "Echo", inputSchema: { type: "object" }, run: (args) => ({ said: args.text }) },
    { name: "text", description: "Text", inputSchema: { type: "object" }, run: () => "plain" },
    { name: "refuse", description: "Refuse", inputSchema: { type: "object" }, run: () => { throw new McpToolError("Bad argument.") } },
    { name: "crash", description: "Crash", inputSchema: { type: "object" }, run: () => { throw new Error("secret internals") } },
  ],
}

function post(body: unknown) {
  return new Request("https://city.test/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) })
}

describe("handleMcpMessage", () => {
  it("negotiates a supported protocol version and falls back to the latest", async () => {
    const known = await handleMcpMessage(config, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, context)
    expect(known).toMatchObject({ id: 1, result: { protocolVersion: "2025-03-26", serverInfo: { name: "test-city" }, instructions: "Read only." } })
    const unknown = await handleMcpMessage(config, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }, context)
    expect(unknown).toMatchObject({ result: { protocolVersion: LATEST_PROTOCOL_VERSION } })
  })

  it("lists tools without their run functions", async () => {
    const answer = await handleMcpMessage(config, { jsonrpc: "2.0", id: "a", method: "tools/list" }, context)
    const tools = (answer as { result: { tools: Array<Record<string, unknown>> } }).result.tools
    expect(tools.map((tool) => tool.name)).toEqual(["echo", "text", "refuse", "crash"])
    expect(tools[0]).not.toHaveProperty("run")
  })

  it("returns structured content for objects and text for strings", async () => {
    const object = await handleMcpMessage(config, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } }, context)
    expect(object).toMatchObject({ result: { isError: false, structuredContent: { said: "hi" } } })
    const text = await handleMcpMessage(config, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "text" } }, context)
    expect(text).toEqual({ jsonrpc: "2.0", id: 4, result: { content: [{ type: "text", text: "plain" }], isError: false } })
  })

  it("turns refusals into tool errors and hides unexpected failures", async () => {
    const refused = await handleMcpMessage(config, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "refuse" } }, context)
    expect(refused).toMatchObject({ result: { isError: true, content: [{ text: "Bad argument." }] } })
    const crashed = await handleMcpMessage(config, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "crash" } }, context)
    expect(JSON.stringify(crashed)).not.toContain("secret internals")
    expect(crashed).toMatchObject({ result: { isError: true } })
  })

  it("answers protocol errors with JSON-RPC codes", async () => {
    expect(await handleMcpMessage(config, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "nope" } }, context)).toMatchObject({ error: { code: -32602 } })
    expect(await handleMcpMessage(config, { jsonrpc: "2.0", id: 8, method: "resources/list" }, context)).toMatchObject({ error: { code: -32601 } })
    expect(await handleMcpMessage(config, { hello: "world" }, context)).toMatchObject({ id: null, error: { code: -32600 } })
  })

  it("does not answer notifications", async () => {
    expect(await handleMcpMessage(config, { jsonrpc: "2.0", method: "notifications/initialized" }, context)).toBeNull()
  })
})

describe("handleMcpPost", () => {
  it("answers 202 for a notification and 400 for bad JSON", async () => {
    expect((await handleMcpPost(config, post({ jsonrpc: "2.0", method: "notifications/initialized" }), context)).status).toBe(202)
    const bad = await handleMcpPost(config, post("{not json"), context)
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ error: { code: -32700 } })
  })

  it("answers a batch, leaving notifications out", async () => {
    const response = await handleMcpPost(config, post([
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 1, method: "ping" },
    ]), context)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }])
  })
})
