import { publicOrigin } from "@/lib/mcp/config"
import type { PublicToolDeps } from "@/lib/mcp/public-tools"
import { getReceiptsSnapshot } from "@/lib/receipts/snapshot"

// Production wiring of the city's public tools, shared by both MCP doors. Kept apart from
// lib/mcp/deps.ts so the anonymous public door never loads wallet, OAuth or payment code.

export function createPublicToolDeps(requestUrl: string, env: Record<string, string | undefined> = process.env): PublicToolDeps {
  return {
    origin: publicOrigin(requestUrl, env),
    loadReceipts: async () => (await getReceiptsSnapshot()).records,
    env,
  }
}
