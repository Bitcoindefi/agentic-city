import { NextResponse } from "next/server"
import { isGoogleConfigured } from "@/lib/auth/user-auth"
import { isSameOrigin, isStrictSameOrigin } from "@/lib/connections/hydrate"
import { readBrowserId } from "@/lib/identity/browser-id"
import { listGrants, revokeGrant, type GrantViewer } from "@/lib/mcp/oauth"
import { microToUsdc } from "@/lib/orchestration/budget"
import { getKvStore } from "@/lib/security/kv-store"
import { resolveAgentOwner } from "@/lib/solana/agent-owner"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } })
}

/** This browser and, when the person is signed in with Google, the account's owner tag. */
async function readViewer(req: Request): Promise<GrantViewer> {
  const owner = await resolveAgentOwner(req).catch(() => null)
  return { uid: readBrowserId(req)?.id ?? null, googleTag: owner?.kind === "google" ? owner.tag : null }
}

/**
 * Whether a Google sign-in could own connections here: Google and sessions configured, and an
 * owner secret to derive the account's tag with (lib/solana/agent-owner.ts).
 */
function googleOwnersEnabled(): boolean {
  return isGoogleConfigured() && Boolean(process.env.BETTER_AUTH_SECRET) && Boolean(process.env.SOLANA_SERVER_SECRET?.trim())
}

// "Clientes MCP conectados": the MCP clients this browser approved, plus those owned by the
// Google account the person is signed into (approved from any browser), and revoking one.
export async function GET(req: Request) {
  if (!isSameOrigin(req)) return json({ ok: false, error: "Cross-site requests are not allowed." }, 403)
  const viewer = await readViewer(req)
  const google = { enabled: googleOwnersEnabled(), signedIn: Boolean(viewer.googleTag) }
  if (!viewer.uid && !viewer.googleTag) return json({ ok: true, clients: [], google })
  try {
    const grants = await listGrants(getKvStore(), viewer)
    return json({
      ok: true,
      clients: grants.map((grant) => ({ ...grant, capUsdc: microToUsdc(grant.capMicro) })),
      google,
    })
  } catch {
    return json({ ok: false, error: "No pudimos leer los clientes conectados ahora." }, 503)
  }
}

export async function DELETE(req: Request) {
  if (!isStrictSameOrigin(req)) return json({ ok: false, error: "Cross-site requests are not allowed." }, 403)
  const viewer = await readViewer(req)
  if (!viewer.uid && !viewer.googleTag) return json({ ok: false, error: "Este navegador no tiene clientes conectados." }, 404)
  const body = await req.json().catch(() => null) as { id?: unknown } | null
  const id = typeof body?.id === "string" ? body.id : ""
  try {
    const removed = await revokeGrant(getKvStore(), id, viewer)
    return removed ? json({ ok: true }) : json({ ok: false, error: "Ese cliente ya no está conectado." }, 404)
  } catch {
    return json({ ok: false, error: "No pudimos desconectarlo ahora. Probá de nuevo." }, 503)
  }
}
