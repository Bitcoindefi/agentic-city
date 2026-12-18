import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { decideApproval, getApproval } from "@/lib/mcp/approvals"
import { HIRES_PER_GRANT_PER_MINUTE } from "@/lib/mcp/config"
import { newDataKey } from "@/lib/mcp/crypto"
import { grantLedger, grantSigner, hireOverMcp, HOSTED_LEDGER, MCP_HIRER, walletStatus, type McpHireDeps } from "@/lib/mcp/hire"
import { authenticateAccessToken, openGrantOpenRouterKey, type AuthenticatedGrant } from "@/lib/mcp/oauth"
import { DEFAULT_OPENROUTER_MODEL, type McpAgent } from "@/lib/mcp/roster"
import { LEDGER_STEP_MICRO, spentToday } from "@/lib/orchestration/budget"
import { OWNER_HEADER, verifyOwnerAttestation } from "@/lib/orchestration/owner-attestation"
import type { PaidFetch } from "@/lib/orchestration/wallet"
import { createMemoryReceiptBackend, readReceiptLog, setReceiptBackendForTests, type ReceiptLogBackend } from "@/lib/receipts/log"
import { createMemoryStore, type KvStore } from "@/lib/security/kv-store"
import { fakeWalletRpc } from "@/__tests__/helpers/fake-wallet-rpc"
import { ORIGIN, UID, connectGrant } from "@/__tests__/helpers/mcp"

const PERSON_KEY = "sk-or-v1-person-key-1234"
const TX = "5Xh1tTnL3qBGvzaZcvzPUVGuSkBH5YPbR1v4TRwMSiG1YpQ8GuRnrfV5K4vQ1gZb4E2xJ9qJXdT3Vd1fM8uEoW2"

function okFetch(answer = "La respuesta del agente") {
  return vi.fn<PaidFetch>(async () => new Response(JSON.stringify({ ok: true, result: answer, receipt: { transaction: TX, network: "solana:devnet", payer: "payer", amount: "10000", asset: "usdc" } }), { status: 200 }))
}

describe("hiring over MCP", () => {
  const env = { ...process.env }
  let store: KvStore
  let auth: AuthenticatedGrant
  let paidFetch: ReturnType<typeof okFetch>
  let deps: McpHireDeps

  /** `model`: "own" (the person's OpenRouter sealed in the grant), "hosted" (only the city's model), "both" or "none". */
  async function setup(options: { capMicro?: number; balance?: bigint | null; perDayMicro?: number; hardDayMicro?: number; scope?: string; model?: "own" | "hosted" | "both" | "none"; team?: McpAgent[] } = {}) {
    store = createMemoryStore()
    const model = options.model ?? "own"
    const { tokens, wallet } = await connectGrant(store, {
      capMicro: options.capMicro ?? 20_000,
      scope: options.scope,
      team: options.team ?? [{ id: "researcher", name: "Investigadora", role: "Research", model: "anthropic/claude-sonnet-4" }, { id: "writer", name: "Redactor", role: "Write" }],
      openrouterKey: model === "own" || model === "both" ? PERSON_KEY : null,
    })
    const result = await authenticateAccessToken(store, tokens.access_token, ORIGIN)
    if (!result.ok) throw new Error("auth failed")
    auth = result.value
    const { rpc } = await fakeWalletRpc({ balances: { [wallet.address]: options.balance === undefined ? BigInt(50_000) : options.balance } })
    paidFetch = okFetch()
    deps = {
      store,
      origin: ORIGIN,
      baseUrl: ORIGIN,
      caps: { perRunMicro: 30_000, perDayMicro: options.perDayMicro ?? 500_000, hardDayMicro: options.hardDayMicro ?? 2_000_000 },
      priceMicro: 10_000,
      rpc,
      paidFetchFor: () => paidFetch,
      hostedReady: model === "hosted" || model === "both",
      ownerTag: "0123456789abcdef0123",
    }
    return wallet
  }

  let receipts: ReceiptLogBackend

  beforeEach(() => {
    delete process.env.CONNECTIONS_SECRET
    process.env.BETTER_AUTH_SECRET = "mcp-hire-secret"
    receipts = createMemoryReceiptBackend()
    setReceiptBackendForTests(receipts)
  })
  afterEach(() => {
    process.env = { ...env }
    setReceiptBackendForTests(null)
    vi.restoreAllMocks()
  })

  it("leaves a public hire receipt like a chat handoff: the hired agent, the MCP client as hirer, never the task", async () => {
    const wallet = await setup()
    expect((await hireOverMcp(deps, auth, { agentId: "researcher", task: "Mis planes secretos" })).ok).toBe(true)
    const [record] = await readReceiptLog(receipts)
    expect(record).toMatchObject({
      type: "hire",
      tx: TX,
      network: "solana:devnet",
      amount: "10000",
      asset: "USDC",
      agentId: "researcher",
      agentName: "Investigadora",
      counterpartId: MCP_HIRER.id,
      counterpartName: "MCP client",
    })
    // At most a short payer address: never the grant, the client or the full wallet address.
    expect(record.payer).toBeNull() // this fake receipt's payer is not an address
    const text = JSON.stringify(record)
    expect(text).not.toContain("secretos")
    expect(text).not.toContain(auth.grant.id)
    expect(text).not.toContain(auth.grant.clientName)
    expect(text).not.toContain(wallet.address)
  })

  it("records the receipt when the payment went through but the agent failed, and none when nothing was paid", async () => {
    const wallet = await setup()
    paidFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: "facilitator down" }), { status: 402 }))
    expect((await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })).ok).toBe(false)
    expect(await readReceiptLog(receipts)).toEqual([])

    paidFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: "model failed", receipt: { transaction: TX } }), { status: 502 }))
    expect(await hireOverMcp(deps, auth, { agentId: "writer", task: "dos" })).toMatchObject({ ok: false, receipt: { transaction: TX } })
    const [record] = await readReceiptLog(receipts)
    // No payer in the receipt: the grant's wallet, shortened, stands in (as in the chat).
    expect(record).toMatchObject({ type: "hire", agentId: "writer", counterpartId: "mcp-client", payer: `${wallet.address.slice(0, 4)}…${wallet.address.slice(-4)}` })
  })

  it("refuses a name two agents share instead of taking the first, and an id still works", async () => {
    await setup({ team: [{ id: "ana-1", name: "Ana", role: "Research" }, { id: "ana-2", name: "ana", role: "Write" }] })
    expect(await hireOverMcp(deps, auth, { agentId: "Ana", task: "uno" })).toMatchObject({ ok: false, message: expect.stringContaining("More than one agent is called") })
    expect(paidFetch).not.toHaveBeenCalled()
    expect(await spentToday(store, UID)).toBe(0)
    expect(await hireOverMcp(deps, auth, { agentId: "ANA-2", task: "uno" })).toMatchObject({ ok: true, agent: { id: "ana-2" } })
  })

  it("pays the agent's x402 task on Solana from the grant's wallet, answering with the person's OpenRouter", async () => {
    await setup()
    const outcome = await hireOverMcp(deps, auth, { agentId: "Investigadora", task: "  Resumí x402  " })
    expect(outcome).toMatchObject({
      ok: true,
      agent: { id: "researcher" },
      answer: "La respuesta del agente",
      receipt: { transaction: TX, explorerUrl: `https://explorer.solana.com/tx/${TX}?cluster=devnet` },
      model: { source: "openrouter", model: "anthropic/claude-sonnet-4" },
    })
    const [url, init] = paidFetch.mock.calls[0]
    // The Solana rail: no ?network query, whatever the browser chose for the chat.
    expect(url).toBe(`${ORIGIN}/api/x402/agents/researcher/task`)
    const body = JSON.parse(String(init?.body))
    // A normal BYOK connection, so the task route takes its ordinary path.
    expect(body).toEqual({ task: "Resumí x402", agent: { name: "Investigadora", role: "Research", connection: { provider: "openrouter", model: "anthropic/claude-sonnet-4", apiKey: PERSON_KEY } } })
    const header = (init?.headers as Record<string, string>)[OWNER_HEADER]
    expect(verifyOwnerAttestation(header, { agentId: "researcher", task: "Resumí x402", rail: "solana" })).toEqual({ ownerTag: "0123456789abcdef0123" })
    expect(verifyOwnerAttestation(header, { agentId: "researcher", task: "Resumí x402", rail: "arc" })).toBeNull()
    expect(await spentToday(store, grantLedger(auth.grant.id))).toBe(10_000)
    expect(await spentToday(store, UID)).toBe(10_000)
    // The person's own model does not count against the hosted ceiling.
    expect(await spentToday(store, HOSTED_LEDGER)).toBe(0)
  })

  it("an agent without a model id answers with the default OpenRouter model", async () => {
    await setup()
    await hireOverMcp(deps, auth, { agentId: "writer", task: "Escribí" })
    expect(JSON.parse(String(paidFetch.mock.calls[0][1]?.body)).agent.connection).toEqual({ provider: "openrouter", model: DEFAULT_OPENROUTER_MODEL, apiKey: PERSON_KEY })
  })

  it("prefers the person's OpenRouter over the hosted model when both exist", async () => {
    await setup({ model: "both" })
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })).toMatchObject({ ok: true, model: { source: "openrouter" } })
    expect(JSON.parse(String(paidFetch.mock.calls[0][1]?.body)).agent.hosted).toBeUndefined()
    expect(await spentToday(store, HOSTED_LEDGER)).toBe(0)
  })

  it("falls back to the hosted model, which requires the signed owner attestation", async () => {
    await setup({ model: "hosted" })
    expect(openGrantOpenRouterKey(auth)).toBeNull()
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })).toMatchObject({ ok: true, model: { source: "hosted" } })
    const [, init] = paidFetch.mock.calls[0]
    expect(JSON.parse(String(init?.body))).toEqual({ task: "uno", agent: { name: "Investigadora", role: "Research", hosted: true } })
    expect(verifyOwnerAttestation((init?.headers as Record<string, string>)[OWNER_HEADER], { agentId: "researcher", task: "uno", rail: "solana" })).toEqual({ ownerTag: "0123456789abcdef0123" })
    expect(await spentToday(store, HOSTED_LEDGER)).toBe(LEDGER_STEP_MICRO)
  })

  it("without the person's OpenRouter or a hosted model: a readable refusal pointing to /connect, and reading still works", async () => {
    await setup({ model: "none" })
    const outcome = await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })
    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining(`${ORIGIN}/connect`) })
    expect(outcome.ok ? "" : outcome.message).toContain("nothing was paid")
    expect(paidFetch).not.toHaveBeenCalled()
    expect(await spentToday(store, UID)).toBe(0)
    expect(await spentToday(store, grantLedger(auth.grant.id))).toBe(0)
    expect((await walletStatus(deps, auth)).model).toBe("none")
  })

  it("refuses before spending: no hire scope, bad task, unknown agent", async () => {
    await setup({ scope: "agents:read" })
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "x" })).toMatchObject({ ok: false, message: expect.stringContaining("agents:hire") })
    await setup()
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "   " })).toMatchObject({ ok: false })
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "x".repeat(2001) })).toMatchObject({ ok: false })
    expect(await hireOverMcp(deps, auth, { agentId: "nobody", task: "x" })).toMatchObject({ ok: false, message: expect.stringContaining("researcher, writer") })
    expect(paidFetch).not.toHaveBeenCalled()
  })

  it("over the client's cap: nothing paid, an approval link, and the approved hire runs once", async () => {
    await setup({ capMicro: 10_000 })
    expect((await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })).ok).toBe(true)
    const over = await hireOverMcp(deps, auth, { agentId: "researcher", task: "dos" })
    expect(over.ok).toBe(false)
    if (over.ok) return
    expect(over.approveUrl).toBe(`${ORIGIN}/mcp/approve?id=${over.approvalId}`)
    expect(over.message).toContain("client's daily cap of 0.01 USDC")
    expect(paidFetch).toHaveBeenCalledTimes(1)
    expect(await spentToday(store, grantLedger(auth.grant.id))).toBe(10_000)

    const id = over.approvalId as string
    // Every attempt counts against the per-minute limit, so this test moves the clock along.
    let clock = Date.now()
    deps.now = () => new Date((clock += 30_000))
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "dos", approvalId: id })).toMatchObject({ ok: false, message: expect.stringContaining("has not approved") })
    expect(await decideApproval(store, id, "c".repeat(32), "approve")).toMatchObject({ ok: false })
    expect(await decideApproval(store, id, UID, "approve")).toMatchObject({ ok: true })
    expect(await decideApproval(store, id, UID, "approve")).toMatchObject({ ok: false })
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "otra", approvalId: id })).toMatchObject({ ok: false, message: expect.stringContaining("different agent or task") })
    expect((await hireOverMcp(deps, auth, { agentId: "researcher", task: "dos", approvalId: id })).ok).toBe(true)
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "dos", approvalId: id })).toMatchObject({ ok: false, message: expect.stringContaining("already used") })
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "dos", approvalId: "f".repeat(32) })).toMatchObject({ ok: false, message: expect.stringContaining("does not exist") })
    expect(paidFetch).toHaveBeenCalledTimes(2)
  })

  it("a rejected approval is final", async () => {
    await setup({ capMicro: 10_000 })
    await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })
    const over = await hireOverMcp(deps, auth, { agentId: "researcher", task: "dos" })
    const id = over.ok ? "" : over.approvalId as string
    await decideApproval(store, id, UID, "reject")
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "dos", approvalId: id })).toMatchObject({ ok: false, message: expect.stringContaining("rejected") })
    expect((await getApproval(store, id))?.status).toBe("rejected")
  })

  it("over the browser's shared cap: releases the client's reservation and asks for approval", async () => {
    await setup({ perDayMicro: 10_000 })
    expect((await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })).ok).toBe(true)
    const over = await hireOverMcp(deps, auth, { agentId: "researcher", task: "dos" })
    expect(over).toMatchObject({ ok: false, message: expect.stringContaining("shared with the chat") })
    expect(await spentToday(store, grantLedger(auth.grant.id))).toBe(10_000)
  })

  it("even an approved hire stops at the hard daily ceiling", async () => {
    await setup({ capMicro: 10_000, hardDayMicro: 10_000 })
    await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })
    const over = await hireOverMcp(deps, auth, { agentId: "researcher", task: "dos" })
    const id = over.ok ? "" : over.approvalId as string
    await decideApproval(store, id, UID, "approve")
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "dos", approvalId: id })).toMatchObject({ ok: false, message: expect.stringContaining("hard daily limit") })
    expect(paidFetch).toHaveBeenCalledTimes(1)
  })

  it("an empty wallet gets the funding link and nothing is reserved", async () => {
    await setup({ balance: BigInt(5_000) })
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })).toMatchObject({ ok: false, message: expect.stringContaining(`${ORIGIN}/connect#contratar`) })
    expect(paidFetch).not.toHaveBeenCalled()
    expect(await spentToday(store, grantLedger(auth.grant.id))).toBe(0)
    expect(await spentToday(store, UID)).toBe(0)
  })

  it("a balance that cannot be read does not block the hire", async () => {
    await setup()
    deps.rpc = (await fakeWalletRpc({ failRead: new Error("rpc down") })).rpc
    expect((await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })).ok).toBe(true)
  })

  it("a failed payment releases the reservations; a paid failure keeps them and returns the receipt", async () => {
    await setup()
    paidFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: "facilitator down" }), { status: 402 }))
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })).toMatchObject({ ok: false, message: expect.stringContaining("Nothing was charged") })
    expect(await spentToday(store, UID)).toBe(0)

    paidFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: "model failed", receipt: { transaction: TX } }), { status: 502 }))
    const paid = await hireOverMcp(deps, auth, { agentId: "researcher", task: "dos" })
    expect(paid).toMatchObject({ ok: false, receipt: { transaction: TX }, message: expect.stringContaining("could not finish") })
    expect(await spentToday(store, UID)).toBe(10_000)
  })

  it("stops at the server-wide daily ceiling on hosted hires, which an approval does not lift", async () => {
    await setup({ capMicro: 10_000, model: "hosted" })
    deps.hostedHiresPerDay = 1
    expect((await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })).ok).toBe(true)
    expect(await spentToday(store, HOSTED_LEDGER)).toBe(LEDGER_STEP_MICRO)
    const over = await hireOverMcp(deps, auth, { agentId: "researcher", task: "dos" })
    const id = over.ok ? "" : over.approvalId as string
    expect(id).not.toBe("")
    await decideApproval(store, id, UID, "approve")
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "dos", approvalId: id })).toMatchObject({ ok: false, message: expect.stringContaining("limit of 1 hires on the city's hosted model") })
    // Refused before paying: the browser and client ledgers got their reservations back.
    expect(paidFetch).toHaveBeenCalledTimes(1)
    expect(await spentToday(store, UID)).toBe(10_000)
    expect(await spentToday(store, grantLedger(auth.grant.id))).toBe(10_000)
    expect(await spentToday(store, HOSTED_LEDGER)).toBe(LEDGER_STEP_MICRO)
    // The approval was given back, so it can be used once the ceiling allows.
    expect((await getApproval(store, id))?.status).toBe("approved")

    await setup({ model: "hosted" })
    deps.hostedHiresPerDay = 0
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })).toMatchObject({ ok: false, message: expect.stringContaining("Nothing was paid") })
    expect(paidFetch).not.toHaveBeenCalled()
    expect(await spentToday(store, UID)).toBe(0)
    expect(await spentToday(store, grantLedger(auth.grant.id))).toBe(0)
  })

  it("a failed payment gives the hosted ceiling its hire back", async () => {
    await setup({ model: "hosted" })
    paidFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: "facilitator down" }), { status: 402 }))
    expect((await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })).ok).toBe(false)
    expect(await spentToday(store, HOSTED_LEDGER)).toBe(0)
  })

  it("limits hires per minute", async () => {
    await setup({ capMicro: 1_000_000 })
    for (let i = 0; i < HIRES_PER_GRANT_PER_MINUTE; i++) expect((await hireOverMcp(deps, auth, { agentId: "writer", task: `t${i}` })).ok).toBe(true)
    expect(await hireOverMcp(deps, auth, { agentId: "writer", task: "one more" })).toMatchObject({ ok: false, message: expect.stringContaining("Too many hires") })
  })

  it("fails closed when the ledger is unavailable", async () => {
    await setup()
    deps.store = { ...store, incr: vi.fn().mockRejectedValue(new Error("KV down")) }
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })).toMatchObject({ ok: false, message: expect.stringContaining("ledger") })
    expect(paidFetch).not.toHaveBeenCalled()
  })

  it("refuses when the grant's wallet cannot be opened", async () => {
    await setup({ model: "hosted" })
    const broken: AuthenticatedGrant = { ...auth, dataKey: newDataKey() }
    expect(await grantSigner(broken)).toBeNull()
    expect(await hireOverMcp(deps, broken, { agentId: "researcher", task: "uno" })).toMatchObject({ ok: false, message: expect.stringContaining("agents' wallet of this connection could not be opened") })
    expect(await spentToday(store, UID)).toBe(0)
    expect(await spentToday(store, HOSTED_LEDGER)).toBe(0)
  })

  it("refuses when the grant's sealed OpenRouter login cannot be opened, instead of falling back", async () => {
    await setup({ model: "both" })
    const broken: AuthenticatedGrant = { ...auth, dataKey: newDataKey() }
    expect(await hireOverMcp(deps, broken, { agentId: "researcher", task: "uno" })).toMatchObject({ ok: false, message: expect.stringContaining("OpenRouter login of this connection could not be opened") })
    expect(paidFetch).not.toHaveBeenCalled()
    expect(await spentToday(store, UID)).toBe(0)
  })

  it("refuses a hosted hire when the server cannot sign the owner attestation", async () => {
    await setup({ model: "hosted" })
    delete process.env.BETTER_AUTH_SECRET
    expect(await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })).toMatchObject({ ok: false, message: expect.stringContaining("not configured") })
    expect(await spentToday(store, UID)).toBe(0)
    expect(await spentToday(store, HOSTED_LEDGER)).toBe(0)
  })

  it("with the person's own model, a missing attestation does not block the hire", async () => {
    await setup()
    delete process.env.BETTER_AUTH_SECRET
    expect((await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })).ok).toBe(true)
    expect((paidFetch.mock.calls[0][1]?.headers as Record<string, string>)[OWNER_HEADER]).toBeUndefined()
  })

  it("reports the wallet status with both ledgers and caps", async () => {
    const wallet = await setup()
    await hireOverMcp(deps, auth, { agentId: "researcher", task: "uno" })
    expect(await walletStatus(deps, auth)).toEqual({
      address: wallet.address,
      balanceUsdc: "0.05",
      priceUsdc: "0.01",
      spentToday: { thisClientUsdc: "0.01", agentsWalletUsdc: "0.01" },
      caps: { thisClientPerDayUsdc: "0.02", agentsWalletPerDayUsdc: "0.5", hardPerDayUsdc: "2" },
      fundUrl: `${ORIGIN}/connect#contratar`,
      explorerUrl: `https://explorer.solana.com/address/${wallet.address}?cluster=devnet`,
      model: "openrouter",
    })
    deps.rpc = (await fakeWalletRpc({ failRead: new Error("rpc down") })).rpc
    expect((await walletStatus(deps, auth)).balanceUsdc).toBeNull()
  })
})
