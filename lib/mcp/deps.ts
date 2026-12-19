import { createWalletRpc, serverRpcUrl } from "@/lib/agent-wallet/chain"
import { hostedHiresPerDay, hostedModelOffered, publicOrigin } from "@/lib/mcp/config"
import { grantOwner, type Grant } from "@/lib/mcp/oauth"
import { createPublicToolDeps } from "@/lib/mcp/public-deps"
import type { McpToolDeps } from "@/lib/mcp/server"
import { readCaps, usdcToMicro } from "@/lib/orchestration/budget"
import { hireBaseUrl } from "@/lib/orchestration/deps"
import { createOrchestratorFetch } from "@/lib/orchestration/wallet"
import { getKvStore } from "@/lib/security/kv-store"
import { getIdentityStatus } from "@/lib/solana/agent-identity"
import { AGENT_TASK_PRICE } from "@/lib/solana/x402"

/**
 * Production wiring of the MCP tools for one request and its grant. The owner tag is the grant's
 * owner (the Google account when the person was signed in at consent), so MCP hires attest and
 * scope reputation like the chat does for the same person; old grants fall back to their browser.
 */
export function createMcpDeps(requestUrl: string, grant: Pick<Grant, "uid" | "owner">, env: Record<string, string | undefined> = process.env): McpToolDeps {
  const priceMicro = usdcToMicro(AGENT_TASK_PRICE) ?? 10_000
  const rpcUrl = serverRpcUrl(env)
  return {
    store: getKvStore(),
    origin: publicOrigin(requestUrl, env),
    baseUrl: hireBaseUrl(requestUrl, env),
    caps: readCaps(env),
    priceMicro,
    rpc: createWalletRpc(rpcUrl),
    paidFetchFor: (signer) => createOrchestratorFetch(signer, { maxAtomic: BigInt(priceMicro), rpcUrl }),
    // A ceiling of 0 means no hosted model at all, not one that is "full until tomorrow".
    hostedReady: hostedModelOffered(env),
    hostedHiresPerDay: hostedHiresPerDay(env),
    ownerTag: grantOwner(grant)?.tag ?? null,
    reputation: (agentId, ownerTag) => getIdentityStatus({ id: agentId, ownerTag }),
    city: createPublicToolDeps(requestUrl, env),
  }
}
