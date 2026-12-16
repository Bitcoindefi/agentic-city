import { describe, expect, it } from "vitest"
import { createCityMcpConfig } from "@/lib/mcp/city-tools"
import { handleMcpMessage } from "@/lib/mcp/server"
import type { ReceiptRecord } from "@/lib/receipts/log"

const context = { origin: "https://city.test" }

function receipt(overrides: Partial<ReceiptRecord>): ReceiptRecord {
  return {
    id: "payment:sig1",
    type: "payment",
    tx: "5".repeat(64),
    network: "solana:devnet",
    amount: "10000",
    asset: "USDC",
    agentId: "worker-1",
    agentName: "Researcher",
    counterpartId: null,
    counterpartName: null,
    payer: "AbCd…WxYz",
    identity: null,
    score: null,
    timestamp: Date.UTC(2026, 11, 1),
    source: "app",
    ...overrides,
  }
}

const records = [
  receipt({ id: "hire:sig2", type: "hire", tx: "6".repeat(64), agentId: "critic", agentName: "Critic", counterpartId: "orch", counterpartName: "Orchestrator", timestamp: Date.UTC(2026, 11, 2) }),
  receipt({}),
  receipt({ id: "review:sig3", type: "review", tx: "7".repeat(64), amount: null, asset: null, score: 90, timestamp: Date.UTC(2026, 10, 30) }),
]

const config = createCityMcpConfig({ loadReceipts: async () => records, env: {} })

async function call(name: string, args: Record<string, unknown> = {}) {
  const answer = await handleMcpMessage(config, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, context)
  return (answer as { result: { isError: boolean; structuredContent?: Record<string, unknown>; content: Array<{ text: string }> } }).result
}

describe("city MCP tools", () => {
  it("marks every tool read-only", async () => {
    const answer = await handleMcpMessage(config, { jsonrpc: "2.0", id: 1, method: "tools/list" }, context)
    const tools = (answer as { result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> } }).result.tools
    expect(tools.map((tool) => tool.name)).toEqual(["front_door", "official_facts", "look", "browse", "search"])
    expect(tools.every((tool) => tool.annotations.readOnlyHint)).toBe(true)
  })

  it("serves the front door and its sections with this deployment's addresses", async () => {
    expect((await call("front_door")).content[0].text).toContain("START HERE")
    expect((await call("front_door", { section: "connect" })).content[0].text).toContain("https://city.test/mcp")
    expect(await call("front_door", { section: "nope" })).toMatchObject({ isError: true })
  })

  it("states the payment facts and that nothing here writes", async () => {
    const facts = (await call("official_facts")).structuredContent!
    expect(facts).toMatchObject({ mcp: "https://city.test/mcp", payments: { taskPrice: "$0.01", asset: "USDC" }, arc: { enabled: false } })
    expect(String(facts.writes)).toContain("None")
  })

  it("looks at the map, a district and a service, marking sample data", async () => {
    const map = (await call("look")).structuredContent!
    expect((map.districts as unknown[]).length).toBe(5)
    const district = (await call("look", { district_id: "defense" })).structuredContent!
    expect(district).toMatchObject({ district: { id: "defense", sample: true } })
    const service = (await call("look", { service_id: "threat-sentinel" })).structuredContent!
    expect(service).toMatchObject({ service: { id: "threat-sentinel", sample: true } })
    expect(await call("look", { service_id: "nope" })).toMatchObject({ isError: true })
    expect(await call("look", { service_id: "threat-sentinel", district_id: "defense" })).toMatchObject({ isError: true })
  })

  it("browses real receipts with filters, totals and explorer links", async () => {
    const all = (await call("browse")).structuredContent!
    expect(all).toMatchObject({ total: 3, totals: { payments: 2, hires: 1, reviews: 1 } })
    const first = (all.receipts as Array<Record<string, unknown>>)[0]
    expect(first).toMatchObject({ type: "hire", agent: "Critic", hiredBy: "Orchestrator", amountUsdc: 0.01 })
    expect(String(first.explorer)).toContain("explorer.solana.com")

    const reviews = (await call("browse", { type: "review" })).structuredContent!
    expect(reviews).toMatchObject({ total: 1, receipts: [{ score: 90 }] })
    const paged = (await call("browse", { page_size: 1, page: 2 })).structuredContent!
    expect(paged).toMatchObject({ page: 2, totalPages: 3, hasMore: true })
    expect(await call("browse", { page_size: 500 })).toMatchObject({ isError: true })
  })

  it("lists agents, services and districts", async () => {
    expect((await call("browse", { view: "agents" })).structuredContent!.agents).toEqual([
      { id: "critic", name: "Critic" },
      { id: "orch", name: "Orchestrator" },
      { id: "worker-1", name: "Researcher" },
    ])
    expect(((await call("browse", { view: "services" })).structuredContent!.services as unknown[]).length).toBeGreaterThan(0)
  })

  it("searches services and agents by every word", async () => {
    const found = (await call("search", { q: "threat" })).structuredContent!
    expect(found.services).toMatchObject([{ id: "threat-sentinel" }])
    expect((await call("search", { q: "research" })).structuredContent!.agents).toEqual([{ id: "worker-1", name: "Researcher" }])
    expect(await call("search", { q: "   " })).toMatchObject({ isError: true })
  })
})
