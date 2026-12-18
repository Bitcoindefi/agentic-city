import type { KeyPairSigner } from "@solana/kit"
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client, type PaymentPolicy } from "@x402/fetch"
import { SOLANA_DEVNET_CAIP2, USDC_DEVNET_ADDRESS } from "@x402/svm"
import { ExactSvmScheme } from "@x402/svm/exact/client"
import type { ByokModelConnection } from "@/lib/ai/byok-provider"
import type { RailId } from "@/lib/rails"
import { explorerTxUrl } from "@/lib/solana/x402"

// Paying for a hire: when one agent hires another, the browser's own agents' wallet (see
// lib/agent-wallet/cookie.ts) pays the target agent's paid task endpoint
// (/api/x402/agents/<id>/task) with a standard x402 payment, signed here on the server during
// the chat run and settled by the facilitator, which also pays the network fee.

export type HopReceipt = {
  transaction: string
  network: string
  payer: string | null
  amount: string
  asset: string
  explorerUrl: string
}

export type HireAgent = { id: string; name: string; role: string; connection: ByokModelConnection }

/**
 * An agent a paid task can be sent to. Without a connection the task runs on the server's hosted
 * model, which the task route only allows with a valid owner attestation.
 */
export type TaskAgent = Omit<HireAgent, "connection"> & { connection?: ByokModelConnection }

export type HopResult =
  | { ok: true; answer: string; receipt: HopReceipt }
  /** `unfunded`: the agents' wallet holds less than the price, so nothing was attempted. */
  | { ok: false; error: string; receipt?: HopReceipt; code?: "unfunded"; balanceMicro?: number }

export type PaidFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/**
 * Only pays devnet USDC, and never more than `maxAtomic` per request. A server that asks for
 * another network, another token or a bigger amount gets nothing.
 */
export function devnetUsdcPolicy(maxAtomic: bigint): PaymentPolicy {
  return (_version, requirements) => requirements.filter((item) => {
    if (item.network !== SOLANA_DEVNET_CAIP2 || item.asset !== USDC_DEVNET_ADDRESS) return false
    try {
      return BigInt(item.amount) <= maxAtomic
    } catch {
      return false
    }
  })
}

export function createOrchestratorFetch(signer: KeyPairSigner, options: { maxAtomic: bigint; rpcUrl?: string; fetchImpl?: typeof fetch }): PaidFetch {
  const client = new x402Client()
    .register(SOLANA_DEVNET_CAIP2, new ExactSvmScheme(signer, options.rpcUrl ? { rpcUrl: options.rpcUrl } : undefined))
    .registerPolicy(devnetUsdcPolicy(options.maxAtomic))
  return wrapFetchWithPayment(options.fetchImpl ?? fetch, client)
}

/** Where a hire pays: Solana devnet by default, or Arc testnet (see lib/rails). */
export type HireRail = { id: RailId; caip2: string; asset: string; explorerTx: (tx: string) => string }
export const SOLANA_HIRE_RAIL: HireRail = { id: "solana", caip2: SOLANA_DEVNET_CAIP2, asset: USDC_DEVNET_ADDRESS, explorerTx: explorerTxUrl }

function receiptFromBody(value: unknown, rail: HireRail): HopReceipt | null {
  if (!value || typeof value !== "object") return null
  const record = value as Record<string, unknown>
  if (typeof record.transaction !== "string" || !record.transaction) return null
  return {
    transaction: record.transaction,
    network: typeof record.network === "string" ? record.network : rail.caip2,
    payer: typeof record.payer === "string" ? record.payer : null,
    amount: typeof record.amount === "string" ? record.amount : "",
    asset: typeof record.asset === "string" ? record.asset : rail.asset,
    explorerUrl: rail.explorerTx(record.transaction),
  }
}

function receiptFromHeader(response: Response, rail: HireRail): HopReceipt | null {
  const header = response.headers.get("payment-response")
  if (!header) return null
  try {
    const settle = decodePaymentResponseHeader(header)
    if (!settle.success || !settle.transaction) return null
    return {
      transaction: settle.transaction,
      network: settle.network,
      payer: settle.payer ?? null,
      amount: "",
      asset: rail.asset,
      explorerUrl: rail.explorerTx(settle.transaction),
    }
  } catch {
    return null
  }
}

/**
 * Hires one agent through its x402 task endpoint and returns its answer with the payment receipt.
 * Never throws: every failure comes back as a sentence, with the receipt when money did move.
 */
export async function payAgentTask(
  input: {
    baseUrl: string
    /**
     * Without a connection the task runs on the server's hosted model, which the task route only
     * allows with a valid owner attestation in `headers` (lib/orchestration/owner-attestation.ts).
     */
    agent: TaskAgent
    task: string
    timeoutMs?: number
    rail?: HireRail
    /** Extra request headers, such as the owner attestation. They cannot replace content-type. */
    headers?: Record<string, string>
  },
  paidFetch: PaidFetch,
): Promise<HopResult> {
  const rail = input.rail ?? SOLANA_HIRE_RAIL
  const query = rail.id === "solana" ? "" : `?network=${rail.id}`
  const url = `${input.baseUrl.replace(/\/+$/, "")}/api/x402/agents/${encodeURIComponent(input.agent.id)}/task${query}`
  const connection = input.agent.connection
  const headers: Record<string, string> = { ...input.headers, "content-type": "application/json" }
  let response: Response
  try {
    response = await paidFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        task: input.task.slice(0, 2000),
        agent: {
          name: input.agent.name,
          role: input.agent.role,
          ...(connection
            ? { connection: { provider: connection.provider, model: connection.model, apiKey: connection.apiKey } }
            : { hosted: true }),
        },
      }),
      signal: AbortSignal.timeout(input.timeoutMs ?? 75_000),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : "network error"
    return { ok: false, error: `the payment could not be made (${message.slice(0, 200)})` }
  }

  const data = await response.json().catch(() => null) as Record<string, unknown> | null
  const receipt = receiptFromBody(data?.receipt, rail) ?? receiptFromHeader(response, rail)
  if (response.ok && data?.ok === true && typeof data.result === "string" && receipt) {
    return { ok: true, answer: data.result, receipt }
  }
  const reason = typeof data?.error === "string" && data.error
    ? data.error
    : response.status === 402 ? "the agent's endpoint did not accept the payment" : `the agent's endpoint answered HTTP ${response.status}`
  return receipt ? { ok: false, error: reason.slice(0, 300), receipt } : { ok: false, error: reason.slice(0, 300) }
}
