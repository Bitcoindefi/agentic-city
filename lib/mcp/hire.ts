import { createKeyPairSignerFromPrivateKeyBytes, type KeyPairSigner } from "@solana/kit"
import { getUsdcBalance, type WalletRpc } from "@/lib/agent-wallet/chain"
import { takeLimits } from "@/lib/agent-wallet/limits"
import { createApproval, releaseApproval, redeemApproval, type ApprovalReason } from "@/lib/mcp/approvals"
import { CONNECT_HIRE_SECTION_PATH, CONNECT_PATH, DEFAULT_HOSTED_MAX_HIRES_PER_DAY, HIRES_PER_GRANT_PER_MINUTE, SCOPES } from "@/lib/mcp/config"
import { openGrantOpenRouterKey, openGrantSeed, type AuthenticatedGrant } from "@/lib/mcp/oauth"
import { agentModel, rosterFor, type McpAgent } from "@/lib/mcp/roster"
import { LEDGER_STEP_MICRO, microToUsdc, releaseDaily, reserveDaily, spentToday, type OrchestratorCaps, type Reservation } from "@/lib/orchestration/budget"
import { createBalanceCheckedHire } from "@/lib/orchestration/deps"
import { recordHireReceipt, resolveTarget } from "@/lib/orchestration/handoff"
import { SOLANA_HIRE_RAIL, type HopReceipt, type HopResult, type PaidFetch, type TaskAgent } from "@/lib/orchestration/wallet"
import { addressExplorerUrl } from "@/lib/receipts/explorer-links"
import type { KvStore } from "@/lib/security/kv-store"

// Hiring one agent from an MCP client. Same money path as the chat (an x402 payment on Solana
// devnet, signed with the browser's agents' wallet), with two ledgers checked first: the
// client's own daily cap (set on the consent page) and the browser's daily cap, which the chat
// shares. Over either cap nothing is paid: the person gets a link to approve that one hire.
//
// Grants are Solana-only: the hire always pays on the Solana rail, from the seed sealed in the
// grant, and never reads the Arc wallet cookie.
//
// The payment itself is main's balance-checked hire (createBalanceCheckedHire in
// lib/orchestration/deps.ts), the agent is found with the chat's resolveTarget (a name two agents
// share is refused, not guessed), and every paid hire leaves the same public "hire" receipt as a
// chat handoff, with the person's MCP client as the hirer (MCP_HIRER).
//
// Which model answers: the person's own OpenRouter login, sealed into the grant at consent, sent
// as a normal connection so the task route takes its ordinary BYOK path. Only when the grant has
// none does the city's hosted model answer, if the operator turned it on (MCP_AGENT_API_KEY);
// those hires count against the server-wide daily ceiling. With neither, hire_agent explains how
// to connect OpenRouter and the reading tools keep working.

export type McpHireDeps = {
  store: KvStore
  /** Public origin, for the links the person opens. */
  origin: string
  /** Where the x402 task endpoints live (see hireBaseUrl). */
  baseUrl: string
  caps: OrchestratorCaps
  priceMicro: number
  rpc: WalletRpc
  paidFetchFor: (signer: KeyPairSigner) => PaidFetch
  /** True when the city's hosted model is configured: the fallback for grants without OpenRouter. */
  hostedReady: boolean
  /** The 8004 owner tag of the browser that approved the client. */
  ownerTag: string | null
  /** Server-wide hosted hires per UTC day (default DEFAULT_HOSTED_MAX_HIRES_PER_DAY). */
  hostedHiresPerDay?: number
  now?: () => Date
}

/** Who answers a hire: the person's OpenRouter (with that model id) or the city's hosted model. */
export type HireModel = { source: "openrouter"; model: string } | { source: "hosted" }

export type HireOutcome =
  | { ok: true; agent: McpAgent; answer: string; receipt: HopReceipt; model: HireModel }
  | { ok: false; message: string; approvalId?: string; approveUrl?: string; receipt?: HopReceipt }

/** The hirer named on the public receipt of an MCP hire: the person's MCP client, never its name or id. */
export const MCP_HIRER = { id: "mcp-client", name: "MCP client" } as const

/** The ledger owner of one MCP grant (kept apart from the browser's ledger). */
export function grantLedger(grantId: string): string {
  return `mcp:${grantId}`
}

/** The server-wide ledger of hosted hires, counted one ledger step per hire. */
export const HOSTED_LEDGER = "mcp:hosted"

export function approveUrl(origin: string, approvalId: string): string {
  return `${origin}/mcp/approve?id=${approvalId}`
}

/** Where the person funds the agents' wallet and sees their connected clients: the hire section of /connect. */
export function walletPageUrl(origin: string): string {
  return `${origin}${CONNECT_HIRE_SECTION_PATH}`
}

export function connectPageUrl(origin: string): string {
  return `${origin}${CONNECT_PATH}`
}

/** The answer when a grant has no model to hire with. */
export function noModelMessage(origin: string): string {
  return "No model is connected to this MCP connection, so nothing was paid. " +
    `Ask the person to connect OpenRouter with their own login (no API key to paste) at ${connectPageUrl(origin)}, ` +
    "and hand it to this client from the connected clients there; this client uses it from its next request. The reading tools (my_team, wallet_status and the city tools) keep working."
}

/** The signer of a grant's agents' wallet, checked against the address it was approved with. */
export async function grantSigner(auth: AuthenticatedGrant): Promise<KeyPairSigner | null> {
  const seed = openGrantSeed(auth)
  if (!seed) return null
  try {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(seed)
    return signer.address === auth.grant.address ? signer : null
  } finally {
    seed.fill(0)
  }
}

async function release(store: KvStore, reservations: Reservation[]): Promise<void> {
  for (const reservation of reservations) {
    if (reservation.ok) await releaseDaily(store, reservation).catch(() => undefined)
  }
}

async function overCap(deps: McpHireDeps, auth: AuthenticatedGrant, agent: McpAgent, task: string, reason: ApprovalReason): Promise<HireOutcome> {
  const { grant } = auth
  const cap = reason === "grant" ? grant.capMicro : deps.caps.perDayMicro
  const approval = await createApproval(deps.store, {
    grantId: grant.id,
    uid: grant.uid,
    clientName: grant.clientName,
    agentId: agent.id,
    agentName: agent.name,
    amountMicro: deps.priceMicro,
    reason,
    capMicro: cap,
    task,
  }, deps.now?.())
  const url = approveUrl(deps.origin, approval.id)
  const which = reason === "grant" ? `this MCP client's daily cap of ${microToUsdc(cap)} USDC` : `the agents' wallet daily cap of ${microToUsdc(cap)} USDC (shared with the chat)`
  return {
    ok: false,
    approvalId: approval.id,
    approveUrl: url,
    message: `Hiring ${agent.name} costs ${microToUsdc(deps.priceMicro)} USDC and would go over ${which}, so nothing was paid. ` +
      `Ask the person to approve this one hire in their browser: ${url} (valid 15 minutes). ` +
      `After they approve, call hire_agent again with the same agentId and task and approvalId "${approval.id}".`,
  }
}

export async function hireOverMcp(deps: McpHireDeps, auth: AuthenticatedGrant, input: { agentId: string; task: string; approvalId?: string }): Promise<HireOutcome> {
  const { grant } = auth
  if (!auth.scopes.includes(SCOPES.hire)) return { ok: false, message: "This connection was approved without permission to hire (scope agents:hire). Reconnect the client to ask for it." }
  const task = input.task.trim()
  if (!task || task.length > 2000) return { ok: false, message: "Describe the task in 1 to 2000 characters." }

  // The person's OpenRouter first; the hosted model only as the operator's opt-in fallback.
  const ownKey = openGrantOpenRouterKey(auth)
  if (grant.openrouter && !ownKey) {
    return { ok: false, message: "The OpenRouter login of this connection could not be opened. Reconnect the client from the browser. Nothing was paid." }
  }
  const hosted = !ownKey && deps.hostedReady
  if (!ownKey && !hosted) return { ok: false, message: noModelMessage(deps.origin) }

  const roster = rosterFor(grant.team)
  const resolved = resolveTarget(roster, input.agentId, null)
  if (!resolved.ok) return { ok: false, message: `${resolved.refusal} Available: ${roster.map((item) => item.id).join(", ")}. Nothing was paid.` }
  const agent = resolved.agent
  const model: HireModel = ownKey ? { source: "openrouter", model: agentModel(agent) } : { source: "hosted" }

  const minute = Math.floor((deps.now?.() ?? new Date()).getTime() / 60_000)
  const reservations: Reservation[] = []
  let approvalId: string | null = null
  try {
    const limited = await takeLimits(deps.store, [{ key: `mcp:hire:${grant.id}:${minute}`, max: HIRES_PER_GRANT_PER_MINUTE, windowSeconds: 90 }])
    if (!limited.ok) return { ok: false, message: `Too many hires in a minute (the limit is ${HIRES_PER_GRANT_PER_MINUTE}). Wait a moment and try again; nothing was paid.` }

    if (input.approvalId) {
      const used = await redeemApproval(deps.store, input.approvalId, { grantId: grant.id, agentId: agent.id, task }, approveUrl(deps.origin, input.approvalId))
      if (!used.ok) return { ok: false, message: used.message }
      approvalId = used.approval.id
      // Approved: the soft caps are lifted for this hire, the browser's hard ceiling is not.
      const hard = await reserveDaily(deps.store, grant.uid, deps.priceMicro, deps.caps.hardDayMicro, deps.now?.())
      if (!hard.ok) {
        await releaseApproval(deps.store, approvalId)
        return { ok: false, message: `The agents' wallet reached its hard daily limit of ${microToUsdc(deps.caps.hardDayMicro)} USDC, so even approved hires wait until tomorrow (UTC). Nothing was paid.` }
      }
      reservations.push(hard)
      reservations.push(await reserveDaily(deps.store, grantLedger(grant.id), deps.priceMicro, Number.MAX_SAFE_INTEGER, deps.now?.()))
    } else {
      const own = await reserveDaily(deps.store, grantLedger(grant.id), deps.priceMicro, grant.capMicro, deps.now?.())
      if (!own.ok) return overCap(deps, auth, agent, task, "grant")
      reservations.push(own)
      const shared = await reserveDaily(deps.store, grant.uid, deps.priceMicro, deps.caps.perDayMicro, deps.now?.())
      if (!shared.ok) {
        await release(deps.store, reservations)
        return overCap(deps, auth, agent, task, "browser")
      }
      reservations.push(shared)
    }
    if (hosted) {
      // The server's own ceiling on hosted model spend, which no approval lifts.
      const maxHosted = deps.hostedHiresPerDay ?? DEFAULT_HOSTED_MAX_HIRES_PER_DAY
      const ceiling = await reserveDaily(deps.store, HOSTED_LEDGER, LEDGER_STEP_MICRO, maxHosted * LEDGER_STEP_MICRO, deps.now?.())
      if (!ceiling.ok) {
        await release(deps.store, reservations)
        if (approvalId) await releaseApproval(deps.store, approvalId).catch(() => undefined)
        return {
          ok: false,
          message: `This server reached its limit of ${maxHosted} hires on the city's hosted model for today (UTC); it runs on the operator's key. ` +
            `Try again tomorrow, or ask the person to connect their own OpenRouter at ${connectPageUrl(deps.origin)} and hand it to this client there. Nothing was paid.`,
        }
      }
      reservations.push(ceiling)
    }
  } catch {
    await release(deps.store, reservations)
    if (approvalId) await releaseApproval(deps.store, approvalId).catch(() => undefined)
    return { ok: false, message: "The spending ledger could not be checked just now, so nothing was paid. Try again in a moment." }
  }

  const undo = async () => {
    await release(deps.store, reservations)
    if (approvalId) await releaseApproval(deps.store, approvalId).catch(() => undefined)
  }

  const signer = await grantSigner(auth)
  if (!signer) {
    await undo()
    return { ok: false, message: "The agents' wallet of this connection could not be opened. Reconnect the client from the browser. Nothing was paid." }
  }

  // Main's hire: balance check, owner attestation (always for the hosted model, which refuses
  // before paying when it cannot be signed), then the x402 payment on the Solana rail.
  const hired: TaskAgent = ownKey
    ? { id: agent.id, name: agent.name, role: agent.role, connection: { provider: "openrouter", model: agentModel(agent), apiKey: ownKey } }
    : { id: agent.id, name: agent.name, role: agent.role }
  let result: HopResult
  try {
    const hire = createBalanceCheckedHire({
      readBalance: () => getUsdcBalance(deps.rpc, signer.address),
      paidFetch: deps.paidFetchFor(signer),
      baseUrl: deps.baseUrl,
      priceMicro: deps.priceMicro,
      rail: SOLANA_HIRE_RAIL,
      ownerTag: deps.ownerTag,
      now: () => (deps.now?.() ?? new Date()).getTime(),
    })
    result = await hire(hired, task)
  } catch (error) {
    await undo()
    throw error
  }

  if (!result.ok && result.code === "unfunded") {
    await undo()
    return {
      ok: false,
      message: `The agents' wallet (${signer.address}) holds ${microToUsdc(result.balanceMicro ?? 0)} USDC and a hire costs ${microToUsdc(deps.priceMicro)} USDC, so nothing was paid. ` +
        `Ask the person to fund it with devnet USDC at ${walletPageUrl(deps.origin)}.`,
    }
  }
  if (!result.receipt) {
    await undo()
    const reason = result.ok ? "no payment receipt came back" : result.error.replace(/\.+$/, "")
    return { ok: false, message: `Hiring ${agent.name} did not go through: ${reason}. Nothing was charged.` }
  }
  // Money moved: the same public receipt as a chat handoff, with the MCP client as the hirer.
  await recordHireReceipt({ receipt: result.receipt, hired: agent, hirer: MCP_HIRER, priceMicro: deps.priceMicro, payer: signer.address })
  if (!result.ok) {
    return { ok: false, receipt: result.receipt, message: `Paid ${microToUsdc(deps.priceMicro)} USDC to hire ${agent.name} (tx ${result.receipt.transaction}) but it could not finish: ${result.error.replace(/\.+$/, "")}.` }
  }
  return { ok: true, agent, answer: result.answer, receipt: result.receipt, model }
}

export type WalletStatus = {
  address: string
  balanceUsdc: string | null
  priceUsdc: string
  spentToday: { thisClientUsdc: string; agentsWalletUsdc: string }
  caps: { thisClientPerDayUsdc: string; agentsWalletPerDayUsdc: string; hardPerDayUsdc: string }
  fundUrl: string
  explorerUrl: string
  /** Who answers hires on this connection; "none" means hire_agent asks to connect OpenRouter. */
  model: "openrouter" | "hosted" | "none"
}

export async function walletStatus(deps: Pick<McpHireDeps, "store" | "rpc" | "caps" | "priceMicro" | "origin" | "now" | "hostedReady">, auth: AuthenticatedGrant): Promise<WalletStatus> {
  const { grant } = auth
  let balance: bigint | null = null
  try {
    balance = await getUsdcBalance(deps.rpc, grant.address)
  } catch {
    balance = null
  }
  const now = deps.now?.()
  const mine = await spentToday(deps.store, grantLedger(grant.id), now).catch(() => 0)
  const shared = await spentToday(deps.store, grant.uid, now).catch(() => 0)
  return {
    address: grant.address,
    balanceUsdc: balance === null ? null : microToUsdc(Number(balance)),
    priceUsdc: microToUsdc(deps.priceMicro),
    spentToday: { thisClientUsdc: microToUsdc(mine), agentsWalletUsdc: microToUsdc(shared) },
    caps: { thisClientPerDayUsdc: microToUsdc(grant.capMicro), agentsWalletPerDayUsdc: microToUsdc(deps.caps.perDayMicro), hardPerDayUsdc: microToUsdc(deps.caps.hardDayMicro) },
    fundUrl: walletPageUrl(deps.origin),
    explorerUrl: addressExplorerUrl(grant.address),
    model: grant.openrouter ? "openrouter" : deps.hostedReady ? "hosted" : "none",
  }
}
