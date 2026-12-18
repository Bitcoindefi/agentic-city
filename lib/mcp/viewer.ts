import { readBrowserId } from "@/lib/identity/browser-id"
import type { GrantViewer } from "@/lib/mcp/oauth"
import { resolveAgentOwner } from "@/lib/solana/agent-owner"

/**
 * Who is looking at the connected clients: this browser's id and, when the person is signed in
 * with Google, the account's owner tag. Shared by the routes that list, revoke and hand
 * OpenRouter to a connected client, so all of them apply the same ownership rule.
 */
export async function readGrantViewer(req: Request): Promise<GrantViewer> {
  const owner = await resolveAgentOwner(req).catch(() => null)
  return { uid: readBrowserId(req)?.id ?? null, googleTag: owner?.kind === "google" ? owner.tag : null }
}
