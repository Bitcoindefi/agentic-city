import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const generate = vi.hoisted(() => vi.fn())
const requirePayment = vi.hoisted(() => vi.fn())
const requireArcPayment = vi.hoisted(() => vi.fn())
vi.mock("@/lib/ai/byok-provider", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/ai/byok-provider")>()), generateWithByokProvider: generate }))
vi.mock("@/lib/solana/x402", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/solana/x402")>()), requirePayment }))
vi.mock("@/lib/rails/arc/x402", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/rails/arc/x402")>()), requireArcPayment }))

import { POST } from "@/app/api/x402/agents/[id]/task/route"
import { OWNER_HEADER, signOwnerAttestation } from "@/lib/orchestration/owner-attestation"
import { browserIdCookie } from "@/lib/identity/browser-id"
import { browserOwner } from "@/lib/solana/agent-owner"
import { ARC_RECEIPTS_KEY, RECEIPTS_KEY, createMemoryReceiptBackend, readReceiptLog, setReceiptBackendForTests } from "@/lib/receipts/log"
import { createMemoryStore, getKvStore, setKvStoreForTests } from "@/lib/security/kv-store"

const TX = "0x9c5da2f5a1338bcd3fd5673beb22e1ef8f62690185cfb3196712a66128d5df3b"
const PAYER = "0x459E57c355b455Ef5544200B521e9b8994D8a451"
const settle = { success: true, transaction: TX, network: "eip155:5042002", payer: PAYER }
const paid = { ok: true, settle, payer: PAYER, paymentId: "ac_0cd1", requirements: { amount: "10000", asset: "0x3600000000000000000000000000000000000000" } }
const agent = { name: "Investigador", role: "Research", connection: { provider: "openrouter", model: "x-ai/grok-4", apiKey: "or-key-123456" } }

function post(body: unknown, query = "?network=arc", id = "agent-1") {
  return POST(new Request(`https://agentic-city.test/api/x402/agents/${id}/task${query}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) })
}

describe("POST /api/x402/agents/[id]/task?network=arc", () => {
  const env = { ...process.env }
  beforeEach(() => {
    generate.mockReset().mockResolvedValue("respuesta")
    requirePayment.mockReset()
    requireArcPayment.mockReset().mockResolvedValue(paid)
  })
  afterEach(() => {
    process.env = { ...env }
    vi.restoreAllMocks()
  })

  it("refuses Arc while NEXT_PUBLIC_ENABLE_ARC is off, before charging", async () => {
    delete process.env.NEXT_PUBLIC_ENABLE_ARC
    const res = await post({ task: "hola", agent })
    expect(res.status).toBe(400)
    expect(requireArcPayment).not.toHaveBeenCalled()
    expect(requirePayment).not.toHaveBeenCalled()
  })

  it("charges on Arc, records an arc-testnet receipt in its own list and links the Arc explorer", async () => {
    process.env.NEXT_PUBLIC_ENABLE_ARC = "true"
    const backend = createMemoryReceiptBackend()
    setReceiptBackendForTests(backend)
    setKvStoreForTests(createMemoryStore())
    try {
      const res = await post({ task: "resumí x402", agent })
      const data = await res.json()
      expect(res.status).toBe(200)
      expect(requirePayment).not.toHaveBeenCalled()
      expect(data.receipt).toMatchObject({ transaction: TX, network: "eip155:5042002", explorerUrl: `https://explorer.testnet.arc.io/tx/${TX}` })
      expect(res.headers.get("PAYMENT-RESPONSE")).toBeTruthy()
      // The agent is told where it was paid.
      expect(generate.mock.calls[0][1]).toContain("USDC on Arc testnet")
      const [record] = await readReceiptLog(backend, ARC_RECEIPTS_KEY)
      expect(record).toMatchObject({ type: "payment", tx: TX, network: "arc-testnet", amount: "10000", asset: "USDC", payer: "0x459E…a451" })
      expect(await readReceiptLog(backend, RECEIPTS_KEY)).toEqual([])
      expect(await getKvStore().get(`ac:arc:x402:paid:${TX}`)).toBe("legacy/agent-1")
    } finally {
      setReceiptBackendForTests(null)
      setKvStoreForTests(null)
    }
  })

  it("passes the payment's own answer through when it is not settled (402 or 409 pending)", async () => {
    process.env.NEXT_PUBLIC_ENABLE_ARC = "true"
    requireArcPayment.mockResolvedValue({ ok: false, response: Response.json({ ok: false, pending: true }, { status: 409 }) })
    const res = await post({ task: "hola", agent })
    expect(res.status).toBe(409)
    expect(generate).not.toHaveBeenCalled()
  })

  it("refuses a hosted (MCP) task on Arc with 400 before charging, attested or not: hosted mode pays on Solana only", async () => {
    process.env.NEXT_PUBLIC_ENABLE_ARC = "true"
    process.env.BETTER_AUTH_SECRET = "hosted-task-secret"
    process.env.MCP_AGENT_API_KEY = "mcp-key-12345678"
    for (const rail of ["arc", "solana"] as const) {
      const header = signOwnerAttestation({ agentId: "researcher", task: "hola", ownerTag: null, rail })
      const res = await POST(new Request("https://agentic-city.test/api/x402/agents/researcher/task?network=arc", {
        method: "POST",
        headers: { "content-type": "application/json", [OWNER_HEADER]: header },
        body: JSON.stringify({ task: "hola", agent: { name: "Investigadora", role: "Research", hosted: true } }),
      }), { params: Promise.resolve({ id: "researcher" }) })
      expect(res.status).toBe(400)
    }
    expect((await post({ task: "hola", agent: { hosted: true } })).status).toBe(400)
    expect(requireArcPayment).not.toHaveBeenCalled()
    expect(requirePayment).not.toHaveBeenCalled()
    expect(generate).not.toHaveBeenCalled()
  })

  describe("owner attestation on Arc", () => {
    const OWNER = "0123456789abcdef0123"
    const UID = "d".repeat(32)
    beforeEach(() => {
      process.env.NEXT_PUBLIC_ENABLE_ARC = "true"
      delete process.env.CONNECTIONS_SECRET
      delete process.env.CONNECTIONS_SECRET_PREVIOUS
      process.env.BETTER_AUTH_SECRET = "owner-attestation-arc-secret"
      process.env.SOLANA_SERVER_SECRET = "owner-tag-test-secret"
      setKvStoreForTests(createMemoryStore())
    })
    afterEach(() => setKvStoreForTests(null))

    function attested(header: string, cookie?: string) {
      const headers: Record<string, string> = { "content-type": "application/json", [OWNER_HEADER]: header }
      if (cookie) headers.cookie = cookie
      return POST(new Request("https://agentic-city.test/api/x402/agents/agent-1/task?network=arc", { method: "POST", headers, body: JSON.stringify({ task: "hola", agent }) }), { params: Promise.resolve({ id: "agent-1" }) })
    }

    it("binds an Arc payment to the attested owner", async () => {
      const header = signOwnerAttestation({ agentId: "agent-1", task: "hola", ownerTag: OWNER, rail: "arc" })
      expect((await attested(header)).status).toBe(200)
      expect(await getKvStore().get(`ac:arc:x402:paid:${TX}`)).toBe(`${OWNER}/agent-1`)
    })

    it("an attestation signed for Solana or another task falls back to the cookie owner on Arc", async () => {
      const cookie = browserIdCookie(UID)
      const header = `${cookie.name}=${encodeURIComponent(cookie.value)}`
      const tag = browserOwner(UID)?.tag as string
      expect((await attested(signOwnerAttestation({ agentId: "agent-1", task: "hola", ownerTag: OWNER, rail: "solana" }), header)).status).toBe(200)
      expect(await getKvStore().get(`ac:arc:x402:paid:${TX}`)).toBe(`${tag}/agent-1`)
      setKvStoreForTests(createMemoryStore())
      expect((await attested(signOwnerAttestation({ agentId: "agent-1", task: "otra", ownerTag: OWNER, rail: "arc" }), header)).status).toBe(200)
      expect(await getKvStore().get(`ac:arc:x402:paid:${TX}`)).toBe(`${tag}/agent-1`)
    })
  })
})
