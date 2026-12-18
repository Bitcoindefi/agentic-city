import { describe, expect, it } from "vitest"
import { createArcAgentWallet } from "@/lib/rails/arc/agent-wallet"
import { createArcChatRunDeps } from "@/lib/rails/arc/deps"
import type { ArcChain } from "@/lib/rails/arc/chain"
import type { PaidFetch } from "@/lib/orchestration/wallet"
import { OWNER_HEADER, verifyOwnerAttestation } from "@/lib/orchestration/owner-attestation"

const UID = "7".repeat(32)
const TX = `0x${"ab".repeat(32)}`
const agent = { id: "nexus", name: "Nexus-7", role: "Research", connection: { provider: "openai" as const, model: "gpt-test", apiKey: "sk-test-123456" } }

function chain(balance: bigint): ArcChain {
  return { usdcBalance: async () => balance, transferUsdc: async () => TX as `0x${string}`, waitForReceipt: async () => null }
}

describe("Arc chat run dependencies", () => {
  it("says Arc testnet and pays the task endpoint with ?network=arc", async () => {
    const wallet = createArcAgentWallet(UID)
    const urls: string[] = []
    const paidFetch: PaidFetch = async (input) => {
      urls.push(String(input))
      return Response.json({ ok: true, result: "answer", receipt: { transaction: TX, network: "eip155:5042002", payer: wallet.address, amount: "10000" } })
    }
    const deps = createArcChatRunDeps("https://agentic-city.test/api/connections/chat", { uid: UID, wallet }, {}, { chain: chain(BigInt(50_000)), paidFetchFor: () => paidFetch })
    expect(deps.network).toEqual({ caip2: "eip155:5042002", receiptNetwork: "arc-testnet", label: "Arc testnet" })
    expect(deps.wallet).toEqual({ address: wallet.address })
    const result = await deps.hire!(agent, "do it")
    expect(urls).toEqual(["https://agentic-city.test/api/x402/agents/nexus/task?network=arc"])
    expect(result).toMatchObject({ ok: true, receipt: { transaction: TX, explorerUrl: `https://explorer.testnet.arc.io/tx/${TX}` } })
  })

  it("attests the browser's owner for the Arc rail on each payment", async () => {
    const env = { BETTER_AUTH_SECRET: "arc-deps-attestation-secret" }
    const wallet = createArcAgentWallet(UID)
    const seen: Array<Record<string, string>> = []
    const paidFetch: PaidFetch = async (_input, init) => {
      seen.push(init?.headers as Record<string, string>)
      return Response.json({ ok: true, result: "answer", receipt: { transaction: TX } })
    }
    const deps = createArcChatRunDeps("https://agentic-city.test/x", { uid: UID, wallet, ownerTag: "0123456789abcdef0123" }, env, { chain: chain(BigInt(50_000)), paidFetchFor: () => paidFetch })
    await deps.hire!(agent, "do it")
    expect(verifyOwnerAttestation(seen[0][OWNER_HEADER], { agentId: "nexus", task: "do it", rail: "arc" }, Date.now(), env)).toEqual({ ownerTag: "0123456789abcdef0123" })
    // Bound to the rail: the same header does not vouch for a Solana payment.
    expect(verifyOwnerAttestation(seen[0][OWNER_HEADER], { agentId: "nexus", task: "do it", rail: "solana" }, Date.now(), env)).toBeNull()
  })

  it("does not pay from an Arc wallet that holds less than the price", async () => {
    const wallet = createArcAgentWallet(UID)
    let called = false
    const deps = createArcChatRunDeps("https://agentic-city.test/x", { uid: UID, wallet }, {}, { chain: chain(BigInt(5_000)), paidFetchFor: () => async () => { called = true; return new Response() } })
    expect(await deps.hire!(agent, "do it")).toMatchObject({ ok: false, code: "unfunded", balanceMicro: 5000 })
    expect(called).toBe(false)
  })

  it("cannot hire without a wallet", () => {
    expect(createArcChatRunDeps("https://agentic-city.test/x", { uid: "anonymous", wallet: null }, {}).hire).toBeNull()
  })
})
