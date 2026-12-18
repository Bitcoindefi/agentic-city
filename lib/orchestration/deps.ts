import type { KeyPairSigner } from "@solana/kit"
import { createWalletRpc, getUsdcBalance, serverRpcUrl, type WalletRpc } from "@/lib/agent-wallet/chain"
import { signerFor, type AgentWalletRecord } from "@/lib/agent-wallet/cookie"
import { createChatModel } from "@/lib/ai/stream"
import { approvalKeyFromEnv, createApprovalSigner } from "@/lib/orchestration/approval"
import { readCaps, usdcToMicro } from "@/lib/orchestration/budget"
import type { ChatRunDeps } from "@/lib/orchestration/chat-run"
import { DEFAULT_HANDOFF_CAPS } from "@/lib/orchestration/handoff"
import { OWNER_HEADER, ownerAttestationHeaders, signOwnerAttestation } from "@/lib/orchestration/owner-attestation"
import { createOrchestratorFetch, payAgentTask, type HireRail, type HopResult, type PaidFetch, type TaskAgent } from "@/lib/orchestration/wallet"
import { getKvStore } from "@/lib/security/kv-store"
import { AGENT_TASK_PRICE } from "@/lib/solana/x402"

/**
 * Where hired agents' x402 endpoints live. ORCHESTRATOR_X402_BASE_URL when set (for example the
 * production URL while developing locally); otherwise this deployment's own origin.
 */
export function hireBaseUrl(requestUrl: string, env: Record<string, string | undefined> = process.env): string {
  const configured = env.ORCHESTRATOR_X402_BASE_URL?.trim()
  if (configured && /^https?:\/\//.test(configured)) return configured.replace(/\/+$/, "")
  return new URL(requestUrl).origin
}

/**
 * The hire function for one browser: checks the agents' wallet balance first (an empty wallet
 * gets the Fund button, not a failed payment), then pays the task over x402 from that wallet.
 * A balance that cannot be read does not block the hire: the payment itself is the real check.
 */
export function createWalletHire(input: { signer: KeyPairSigner; rpc: WalletRpc; paidFetch: PaidFetch; baseUrl: string; priceMicro: number; ownerTag?: string | null; env?: Record<string, string | undefined> }): BalanceCheckedHire {
  return createBalanceCheckedHire({
    readBalance: () => getUsdcBalance(input.rpc, input.signer.address),
    paidFetch: input.paidFetch,
    baseUrl: input.baseUrl,
    priceMicro: input.priceMicro,
    ownerTag: input.ownerTag,
    env: input.env,
  })
}

/** A balance-checked hire. It also takes an agent without a connection (the hosted model). */
export type BalanceCheckedHire = (agent: TaskAgent, task: string) => Promise<HopResult>

/** Why a hosted-model task was refused before paying: the server cannot attest it. */
export const HOSTED_UNSIGNED_ERROR = "hiring on the city's hosted model is not configured on this server (no secret to sign the task)"

/**
 * The chain-neutral part of a hire: balance check (in USDC micro units), then the x402 payment.
 * With the browser's 8004 owner tag, each payment carries this server's owner attestation, so the
 * task route binds it to that owner's agent instead of legacy/<agentId> (the server-side request
 * has no browser cookies). Without a server secret the hire still goes, unattested.
 *
 * An agent without a connection answers with the server's hosted model, which the task route
 * only runs with a valid attestation: such a task is always attested (with "no owner" when there
 * is no tag), and refused before paying when it cannot be signed.
 */
export function createBalanceCheckedHire(input: {
  readBalance: () => Promise<bigint>
  paidFetch: PaidFetch
  baseUrl: string
  priceMicro: number
  rail?: HireRail
  ownerTag?: string | null
  env?: Record<string, string | undefined>
  /** Clock for the attestation timestamp (milliseconds). */
  now?: () => number
}): BalanceCheckedHire {
  return async (agent, task) => {
    let balance: bigint | null = null
    try {
      balance = await input.readBalance()
    } catch {
      balance = null
    }
    if (balance !== null && balance < BigInt(input.priceMicro)) {
      return { ok: false, code: "unfunded", balanceMicro: Number(balance), error: "the agents' wallet does not hold enough USDC" }
    }
    const parts = { agentId: agent.id, task, ownerTag: input.ownerTag ?? null, rail: input.rail?.id ?? "solana" as const }
    const now = input.now?.() ?? Date.now()
    let headers: Record<string, string> = {}
    if (!agent.connection) {
      try {
        headers = { [OWNER_HEADER]: signOwnerAttestation(parts, now, input.env) }
      } catch {
        return { ok: false, error: HOSTED_UNSIGNED_ERROR }
      }
    } else if (input.ownerTag) {
      headers = ownerAttestationHeaders(parts, now, input.env)
    }
    return payAgentTask({ baseUrl: input.baseUrl, agent, task, headers, ...(input.rail ? { rail: input.rail } : {}) }, input.paidFetch)
  }
}

export async function createChatRunDeps(
  requestUrl: string,
  /** `ownerTag`: the browser's 8004 owner tag, attested on each hire's payment. */
  browser: { uid: string; wallet: AgentWalletRecord | null; ownerTag?: string | null },
  env: Record<string, string | undefined> = process.env,
  rpc: WalletRpc = createWalletRpc(serverRpcUrl(env)),
): Promise<ChatRunDeps> {
  const priceMicro = usdcToMicro(AGENT_TASK_PRICE) ?? 10_000
  const key = approvalKeyFromEnv(env)
  const baseUrl = hireBaseUrl(requestUrl, env)
  let hire: ChatRunDeps["hire"] = null
  if (browser.wallet) {
    const signer = await signerFor(browser.wallet)
    const paidFetch = createOrchestratorFetch(signer, { maxAtomic: BigInt(priceMicro), rpcUrl: serverRpcUrl(env) })
    hire = createWalletHire({ signer, rpc, paidFetch, baseUrl, priceMicro, ownerTag: browser.ownerTag ?? null, env })
  }

  return {
    modelFor: (connection) => createChatModel(connection),
    hire,
    owner: browser.uid,
    wallet: browser.wallet ? { address: browser.wallet.address } : null,
    store: getKvStore(),
    budget: readCaps(env),
    caps: DEFAULT_HANDOFF_CAPS,
    priceMicro,
    approvals: key ? createApprovalSigner(key) : null,
  }
}
