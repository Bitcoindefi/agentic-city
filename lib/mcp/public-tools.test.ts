import { beforeAll, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { createPublicCityMcpServer, PUBLIC_TOOL_NAMES, publicFacilitatorUrl } from "@/lib/mcp/public-tools"
import type { ReceiptRecord } from "@/lib/receipts/log"

const ORIGIN = "https://city.test"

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

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{ type: string; text: string }> }

async function connect(loadReceipts: () => Promise<ReceiptRecord[]> = async () => records, env: Record<string, string | undefined> = {}): Promise<Client> {
  const server = createPublicCityMcpServer({ origin: ORIGIN, loadReceipts, env })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
  return client
}

describe("city MCP tools (public door)", () => {
  let client: Client
  beforeAll(async () => {
    client = await connect()
  })

  async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    return await client.callTool({ name, arguments: args }) as ToolResult
  }

  it("lists only the five city tools, every one read-only, with the city instructions", async () => {
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name)).toEqual([...PUBLIC_TOOL_NAMES])
    expect(tools.map((tool) => tool.name)).toEqual(["front_door", "official_facts", "look", "browse", "search"])
    expect(tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true)
    expect(client.getInstructions()).toContain("front_door")
    expect(client.getServerVersion()?.name).toBe("agentic-city-public")
  })

  it("advertises the same argument schemas as before", async () => {
    const { tools } = await client.listTools()
    const schema = (name: string) => tools.find((tool) => tool.name === name)!.inputSchema as { properties?: Record<string, Record<string, unknown>>; required?: string[] }
    expect(schema("front_door").properties?.section).toMatchObject({ type: "string", enum: ["what-this-is", "real-and-sample", "hiring", "reputation", "connect"] })
    expect(schema("look").properties?.district_id).toMatchObject({ type: "string", enum: expect.arrayContaining(["defense"]) })
    expect(schema("browse").properties?.page_size).toMatchObject({ type: "integer", minimum: 1, maximum: 50, default: 10 })
    expect(schema("browse").properties?.view).toMatchObject({ enum: ["receipts", "agents", "services", "districts"], default: "receipts" })
    expect(schema("search").required).toEqual(["q"])
    expect(schema("search").properties?.q).toMatchObject({ type: "string", minLength: 1, maxLength: 120 })
  })

  it("serves the front door and its sections with this deployment's two doors", async () => {
    expect((await call("front_door")).content[0].text).toContain("START HERE")
    const connect = (await call("front_door", { section: "connect" })).content[0].text
    expect(connect).toContain("https://city.test/api/mcp/public")
    expect(connect).toContain("claude mcp add --transport http agentic-city https://city.test/api/mcp")
    expect(connect).toContain("https://city.test/connect")
    expect((await call("front_door", { section: "hiring" })).content[0].text).toContain("daily cap")
    const refused = await call("front_door", { section: "nope" })
    expect(refused).toMatchObject({ isError: true })
    expect(refused.content[0].text).toContain("section must be one of")
  })

  it("states the payment facts, both MCP addresses and that these tools write nothing", async () => {
    const facts = (await call("official_facts")).structuredContent!
    expect(facts).toMatchObject({
      mcp: { public: "https://city.test/api/mcp/public", hire: "https://city.test/api/mcp" },
      payments: { taskPrice: "$0.01", asset: "USDC" },
      arc: { enabled: false },
    })
    expect(String(facts.writes)).toContain("None")
    expect(facts.payments).toMatchObject({ facilitator: "https://x402.org/facilitator" })
  })

  it("never shows credentials from X402_FACILITATOR_URL to an anonymous caller", async () => {
    const keyed = await connect(async () => records, { X402_FACILITATOR_URL: "https://user:pa55@fac.example/x?key=SEKRET#frag" })
    const result = await keyed.callTool({ name: "official_facts", arguments: {} }) as ToolResult
    expect(result.structuredContent).toMatchObject({ payments: { facilitator: "https://fac.example/x" } })
    const text = JSON.stringify(result)
    expect(text).not.toContain("SEKRET")
    expect(text).not.toContain("pa55")
    expect(text).not.toContain("user:")
  })

  it("sanitizes the facilitator URL to scheme, host and path", () => {
    expect(publicFacilitatorUrl(undefined)).toBe("https://x402.org/facilitator")
    expect(publicFacilitatorUrl("   ")).toBe("https://x402.org/facilitator")
    expect(publicFacilitatorUrl("not a url")).toBe("https://x402.org/facilitator")
    expect(publicFacilitatorUrl("javascript:alert(1)")).toBe("https://x402.org/facilitator")
    expect(publicFacilitatorUrl("https://fac.example/")).toBe("https://fac.example")
    expect(publicFacilitatorUrl("https://fac.example:8443/v2?api_key=k")).toBe("https://fac.example:8443/v2")
  })

  it("looks at the map, a district and a service, marking sample data", async () => {
    const map = (await call("look")).structuredContent!
    expect((map.districts as unknown[]).length).toBe(5)
    const district = (await call("look", { district_id: "defense" })).structuredContent!
    expect(district).toMatchObject({ district: { id: "defense", sample: true } })
    const service = (await call("look", { service_id: "threat-sentinel" })).structuredContent!
    expect(service).toMatchObject({ service: { id: "threat-sentinel", sample: true } })
    const unknown = await call("look", { service_id: "nope" })
    expect(unknown).toMatchObject({ isError: true })
    expect(unknown.content[0].text).toContain("No service nope")
    const both = await call("look", { service_id: "threat-sentinel", district_id: "defense" })
    expect(both).toMatchObject({ isError: true })
    expect(both.content[0].text).toContain("not both")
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
    const tooBig = await call("browse", { page_size: 500 })
    expect(tooBig).toMatchObject({ isError: true })
    expect(tooBig.content[0].text).toContain("page_size must be a whole number from 1 to 50")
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
    const blank = await call("search", { q: "   " })
    expect(blank).toMatchObject({ isError: true })
    expect(blank.content[0].text).toContain("q needs at least one word")
  })

  it("an unexpected failure is a readable refusal without internals", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    const broken = await connect(async () => { throw new Error("redis password in stack") })
    const result = await broken.callTool({ name: "browse", arguments: {} }) as ToolResult
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain("could not answer")
    expect(result.content[0].text).not.toContain("redis")
    vi.restoreAllMocks()
  })
})
