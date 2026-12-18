import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const generate = vi.hoisted(() => vi.fn())
const requirePayment = vi.hoisted(() => vi.fn())
vi.mock("@/lib/ai/byok-provider", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/ai/byok-provider")>()), generateWithByokProvider: generate }))
vi.mock("@/lib/solana/x402", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/solana/x402")>()), requirePayment }))

import { POST } from "@/app/api/x402/agents/[id]/task/route"
import { createMemoryStore, setKvStoreForTests } from "@/lib/security/kv-store"
import { getPaymentAgent } from "@/lib/solana/payment-bindings"
import { createMemoryReceiptBackend, readReceiptLog, setReceiptBackendForTests } from "@/lib/receipts/log"
import { USDC_DEVNET_MINT } from "@/lib/solana/payment-constants"
import { OWNER_HEADER, signOwnerAttestation } from "@/lib/orchestration/owner-attestation"
import { browserIdCookie } from "@/lib/identity/browser-id"
import { browserOwner } from "@/lib/solana/agent-owner"

const settle = { success: true, transaction: "settle-sig", network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", payer: "payer" }
const paid = { ok: true, settle, payer: "payer", requirements: { amount: "10000", asset: "usdc-mint" } }
const agent = { name: "Investigador", role: "Research", connection: { provider: "openrouter", model: "x-ai/grok-4", apiKey: "or-key-123456" } }

function post(body: unknown, id = "agent-1") {
  return POST(new Request(`https://agentic-city.test/api/x402/agents/${id}/task`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) })
}

describe("POST /api/x402/agents/[id]/task", () => {
  beforeEach(() => {
    generate.mockReset().mockResolvedValue("respuesta")
    requirePayment.mockReset().mockResolvedValue(paid)
  })
  afterEach(() => vi.restoreAllMocks())

  it("charges first, then runs the agent and returns the result with a receipt", async () => {
    const res = await post({ task: "resumí x402", agent })
    const data = await res.json()
    expect(res.status).toBe(200)
    expect(data).toMatchObject({ ok: true, agentId: "agent-1", result: "respuesta", receipt: { transaction: "settle-sig", payer: "payer", amount: "10000", explorerUrl: "https://explorer.solana.com/tx/settle-sig?cluster=devnet" } })
    expect(res.headers.get("PAYMENT-RESPONSE")).toBeTruthy()
    expect(requirePayment.mock.invocationCallOrder[0]).toBeLessThan(generate.mock.invocationCallOrder[0])
    expect(generate.mock.calls[0][0]).toEqual({ provider: "openrouter", model: "x-ai/grok-4", apiKey: "or-key-123456" })
  })

  it("records which agent the settled payment was for, so it can be reviewed", async () => {
    setKvStoreForTests(createMemoryStore())
    try {
      expect((await post({ task: "hola", agent })).status).toBe(200)
      expect(await getPaymentAgent("settle-sig")).toBe("legacy/agent-1")
      // A replayed signature never re-binds to another agent.
      await post({ task: "hola", agent }, "agent-2")
      expect(await getPaymentAgent("settle-sig")).toBe("legacy/agent-1")

      // If the store is down the paid task still completes.
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
      setKvStoreForTests({ ...createMemoryStore(), set: vi.fn().mockRejectedValue(new Error("KV SET failed")) })
      expect((await post({ task: "hola", agent })).status).toBe(200)
      expect(error).toHaveBeenCalled()
    } finally {
      setKvStoreForTests(null)
    }
  })

  it("adds a public receipt (no task text, short payer) to the receipts log", async () => {
    const backend = createMemoryReceiptBackend()
    setReceiptBackendForTests(backend)
    try {
      const tx = "5".repeat(88)
      const payer = "Bp6mXwYzAbCdEfGhJkLmNpQrStUvWxYz12345678abcd"
      requirePayment.mockResolvedValue({ ...paid, settle: { ...settle, transaction: tx }, payer, requirements: { amount: "10000", asset: USDC_DEVNET_MINT } })
      expect((await post({ task: "resumí mi contrato secreto", agent })).status).toBe(200)
      const [record] = await readReceiptLog(backend)
      expect(record).toMatchObject({ type: "payment", tx, amount: "10000", asset: "USDC", agentId: "agent-1", agentName: "Investigador", payer: "Bp6m…abcd" })
      expect(JSON.stringify(record)).not.toMatch(/secreto|or-key/)
    } finally {
      setReceiptBackendForTests(null)
    }
  })

  it("validates the task and the model before asking for payment", async () => {
    expect((await post({ task: "", agent })).status).toBe(400)
    expect((await post({ task: "x".repeat(2001), agent })).status).toBe(400)
    expect((await post({ task: "hola", agent: { connection: { provider: "nope", model: "m", apiKey: "k-12345678" } } })).status).toBe(400)
    expect((await post({ task: "hola", agent: { connection: { provider: "openai", model: "m", apiKey: "short" } } })).status).toBe(400)
    expect((await post({ task: "hola" })).status).toBe(400)
    expect(requirePayment).not.toHaveBeenCalled()
  })

  it("returns the payment challenge unchanged when unpaid", async () => {
    requirePayment.mockResolvedValue({ ok: false, response: new Response("{}", { status: 402 }) })
    const res = await post({ task: "hola", agent })
    expect(res.status).toBe(402)
    expect(generate).not.toHaveBeenCalled()
  })

  it("keeps the receipt when the model fails after payment", async () => {
    generate.mockRejectedValue(new Error("OpenRouter rejected the request (HTTP 402)."))
    const res = await post({ task: "hola", agent: { connection: agent.connection } })
    const data = await res.json()
    expect(res.status).toBe(502)
    expect(data).toMatchObject({ ok: false, error: "OpenRouter rejected the request (HTTP 402).", receipt: { transaction: "settle-sig" } })
  })

  it("rejects login-based connections when OpenRouter is not connected", async () => {
    const res = await POST(new Request("https://agentic-city.test/api/x402/agents/a/task", {
      method: "POST", headers: { origin: "https://agentic-city.test" },
      body: JSON.stringify({ task: "hola", agent: { connection: { provider: "openrouter", model: "m", apiKey: "", auth: "oauth" } } }),
    }), { params: Promise.resolve({ id: "a" }) })
    expect(res.status).toBe(401)
    expect(requirePayment).not.toHaveBeenCalled()
  })

  describe("owner attestation (hires paid from this server)", () => {
    const env = { ...process.env }
    const OWNER = "0123456789abcdef0123"
    const UID = "c".repeat(32)
    beforeEach(() => {
      delete process.env.CONNECTIONS_SECRET
      delete process.env.CONNECTIONS_SECRET_PREVIOUS
      process.env.BETTER_AUTH_SECRET = "owner-attestation-route-secret"
      process.env.SOLANA_SERVER_SECRET = "owner-tag-test-secret"
      setKvStoreForTests(createMemoryStore())
    })
    afterEach(() => {
      process.env = { ...env }
      setKvStoreForTests(null)
    })

    function attested(body: unknown, header: string | null, options: { id?: string; cookie?: string } = {}) {
      const id = options.id ?? "agent-1"
      const headers: Record<string, string> = { "content-type": "application/json" }
      if (header) headers[OWNER_HEADER] = header
      if (options.cookie) headers.cookie = options.cookie
      return POST(new Request(`https://agentic-city.test/api/x402/agents/${id}/task`, { method: "POST", headers, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) })
    }

    function cookieOwner(): { cookie: string; tag: string } {
      const cookie = browserIdCookie(UID)
      return { cookie: `${cookie.name}=${encodeURIComponent(cookie.value)}`, tag: browserOwner(UID)?.tag as string }
    }

    it("binds a Solana payment to the attested owner, with the caller's own model", async () => {
      const header = signOwnerAttestation({ agentId: "agent-1", task: "hola", ownerTag: OWNER, rail: "solana" })
      expect((await attested({ task: "hola", agent }, header)).status).toBe(200)
      expect(await getPaymentAgent("settle-sig")).toBe(`${OWNER}/agent-1`)
      expect(generate.mock.calls[0][0]).toEqual(agent.connection)
    })

    it("an attestation for another task or rail is ignored: the cookie owner is used, never a 403", async () => {
      const { cookie, tag } = cookieOwner()
      const otherTask = signOwnerAttestation({ agentId: "agent-1", task: "otra", ownerTag: OWNER, rail: "solana" })
      expect((await attested({ task: "hola", agent }, otherTask, { cookie })).status).toBe(200)
      expect(await getPaymentAgent("settle-sig")).toBe(`${tag}/agent-1`)

      setKvStoreForTests(createMemoryStore())
      const otherRail = signOwnerAttestation({ agentId: "agent-1", task: "hola", ownerTag: OWNER, rail: "arc" })
      expect((await attested({ task: "hola", agent }, otherRail, { cookie })).status).toBe(200)
      expect(await getPaymentAgent("settle-sig")).toBe(`${tag}/agent-1`)

      // Neither a valid attestation nor a cookie: the legacy binding, as before.
      setKvStoreForTests(createMemoryStore())
      expect((await attested({ task: "hola", agent }, "v1.1.-.garbage")).status).toBe(200)
      expect(await getPaymentAgent("settle-sig")).toBe("legacy/agent-1")
    })

    it("a valid attestation wins over the cookie owner", async () => {
      const { cookie } = cookieOwner()
      const header = signOwnerAttestation({ agentId: "agent-1", task: "hola", ownerTag: OWNER, rail: "solana" })
      expect((await attested({ task: "hola", agent }, header, { cookie })).status).toBe(200)
      expect(await getPaymentAgent("settle-sig")).toBe(`${OWNER}/agent-1`)
    })
  })

  describe("hosted tasks (hired from an MCP client without the person's OpenRouter)", () => {
    const env = { ...process.env }
    beforeEach(() => {
      process.env.BETTER_AUTH_SECRET = "hosted-task-secret"
      process.env.MCP_AGENT_API_KEY = "mcp-key-12345678"
      delete process.env.MCP_AGENT_MODEL
      delete process.env.MCP_AGENT_PROVIDER
      delete process.env.MCP_HOSTED_ENABLED
    })
    afterEach(() => {
      process.env = { ...env }
    })

    function hosted(body: unknown, header: string | null, id = "researcher") {
      const headers: Record<string, string> = { "content-type": "application/json" }
      if (header) headers[OWNER_HEADER] = header
      return POST(new Request(`https://agentic-city.test/api/x402/agents/${id}/task`, { method: "POST", headers, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) })
    }

    it("runs on the server's hosted model when attested by this server, binding the payment to the owner", async () => {
      setKvStoreForTests(createMemoryStore())
      try {
        const header = signOwnerAttestation({ agentId: "researcher", task: "hola", ownerTag: "0123456789abcdef0123", rail: "solana" })
        const res = await hosted({ task: "hola", agent: { name: "Investigadora", role: "Research", hosted: true } }, header)
        expect(res.status).toBe(200)
        expect(generate.mock.calls[0][0]).toEqual({ provider: "vercel-ai-gateway", model: "openai/gpt-4o-mini", apiKey: "mcp-key-12345678" })
        expect(await getPaymentAgent("settle-sig")).toBe("0123456789abcdef0123/researcher")
      } finally {
        setKvStoreForTests(null)
      }
    })

    it("refuses unattested or mismatched hosted tasks with 403 before charging", async () => {
      expect((await hosted({ task: "hola", agent: { hosted: true } }, null)).status).toBe(403)
      const forOther = signOwnerAttestation({ agentId: "writer", task: "hola", ownerTag: null, rail: "solana" })
      expect((await hosted({ task: "hola", agent: { hosted: true } }, forOther)).status).toBe(403)
      const forArc = signOwnerAttestation({ agentId: "researcher", task: "hola", ownerTag: null, rail: "arc" })
      expect((await hosted({ task: "hola", agent: { hosted: true } }, forArc)).status).toBe(403)
      expect(requirePayment).not.toHaveBeenCalled()
      expect(generate).not.toHaveBeenCalled()
    })

    it("only an explicit MCP_AGENT_API_KEY turns the hosted model on (503 otherwise, before charging)", async () => {
      const ok = signOwnerAttestation({ agentId: "researcher", task: "hola", ownerTag: null, rail: "solana" })
      delete process.env.MCP_AGENT_API_KEY
      process.env.AI_GATEWAY_API_KEY = "gw-key-12345678"
      process.env.MCP_HOSTED_ENABLED = "true"
      expect((await hosted({ task: "hola", agent: { hosted: true } }, ok)).status).toBe(503)
      expect(requirePayment).not.toHaveBeenCalled()
    })
  })
})
