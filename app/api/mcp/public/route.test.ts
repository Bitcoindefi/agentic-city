import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const snapshot = vi.hoisted(() => ({ calls: 0 }))
vi.mock("@/lib/receipts/snapshot", () => ({
  getReceiptsSnapshot: async () => {
    snapshot.calls += 1
    return {
      updatedAt: 0,
      records: [{
        id: "payment:sig1", type: "payment", tx: "5".repeat(64), network: "solana:devnet", amount: "10000", asset: "USDC",
        agentId: "worker-1", agentName: "Researcher", counterpartId: null, counterpartName: null, payer: "AbCd…WxYz",
        identity: null, score: null, timestamp: Date.UTC(2026, 11, 1), source: "app",
      }],
    }
  },
}))

import { DELETE, GET, OPTIONS, POST } from "@/app/api/mcp/public/route"
import { protectedResourceMetadata } from "@/lib/mcp/config"

const ORIGIN = "https://agentic-city.test"
let ipCounter = 0

function rpc(body: unknown, headers: Record<string, string> = {}) {
  return POST(new Request(`${ORIGIN}/api/mcp/public`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-real-ip": `198.51.100.${ipCounter}`, ...headers },
    body: JSON.stringify(body),
  }))
}

describe("public MCP door /api/mcp/public", () => {
  const env = { ...process.env }
  beforeEach(() => {
    ipCounter += 1
    delete process.env.MCP_PUBLIC_ORIGIN
    snapshot.calls = 0
  })
  afterEach(() => {
    process.env = { ...env }
  })

  it("answers initialize, tools/list and tools/call with no Authorization header", async () => {
    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })
    expect(init.status).toBe(200)
    expect(init.headers.get("access-control-allow-origin")).toBe("*")
    expect(init.headers.get("www-authenticate")).toBeNull()
    const initialized = await init.json()
    expect(initialized.result.serverInfo.name).toBe("agentic-city-public")
    expect(initialized.result.capabilities.tools).toBeDefined()
    expect(initialized.result.instructions).toContain("front_door")

    const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    expect(list.status).toBe(200)
    const names = ((await list.json()).result.tools as Array<{ name: string }>).map((tool) => tool.name)
    expect(names).toEqual(["front_door", "official_facts", "look", "browse", "search"])
    for (const hireOnly of ["hire_agent", "wallet_status", "list_agents", "get_agent_reputation"]) expect(names).not.toContain(hireOnly)

    const door = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "front_door", arguments: { section: "connect" } } })
    expect(door.status).toBe(200)
    const text = (await door.json()).result.content[0].text as string
    expect(text).toContain(`${ORIGIN}/api/mcp/public`)
    expect(text).toContain(`${ORIGIN}/api/mcp`)

    const browse = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "browse", arguments: {} } })
    expect((await browse.json()).result.structuredContent).toMatchObject({ total: 1, receipts: [{ agent: "Researcher" }] })
    expect(snapshot.calls).toBe(1)
  })

  it("refuses the hire tools as unknown and ignores any bearer token", async () => {
    const hire = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hire_agent", arguments: { agentId: "writer", task: "x" } } }, { authorization: "Bearer acma_" + "x".repeat(43) })
    expect(hire.status).toBe(200)
    expect(hire.headers.get("www-authenticate")).toBeNull()
    const result = (await hire.json()).result
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain("hire_agent not found")
  })

  it("uses MCP_PUBLIC_ORIGIN for the addresses it gives", async () => {
    process.env.MCP_PUBLIC_ORIGIN = "https://agentic-city.vercel.app"
    const facts = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "official_facts", arguments: {} } })
    expect((await facts.json()).result.structuredContent.mcp).toEqual({
      public: "https://agentic-city.vercel.app/api/mcp/public",
      hire: "https://agentic-city.vercel.app/api/mcp",
    })
  })

  it("is not advertised as an OAuth protected resource", () => {
    expect(protectedResourceMetadata(ORIGIN).resource).toBe(`${ORIGIN}/api/mcp`)
  })

  it("offers POST only, with CORS on every answer", async () => {
    const preflight = await OPTIONS()
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*")
    expect(preflight.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS")
    for (const res of [await GET(), await DELETE()]) {
      expect(res.status).toBe(405)
      expect(res.headers.get("allow")).toBe("POST, OPTIONS")
      expect(res.headers.get("access-control-allow-origin")).toBe("*")
    }
  })

  it("limits each IP and answers the refusal in JSON-RPC", async () => {
    let last: Response | null = null
    for (let i = 0; i < 121; i++) last = await rpc({ jsonrpc: "2.0", id: i, method: "ping" })
    expect(last!.status).toBe(429)
    expect(last!.headers.get("retry-after")).toBeTruthy()
    expect(last!.headers.get("access-control-allow-origin")).toBe("*")
    expect((await last!.json()).error.message).toContain("Too many requests")
    ipCounter += 1
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200)
  })
})
