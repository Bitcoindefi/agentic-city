import { NextResponse } from "next/server"
import { isStrictSameOrigin } from "@/lib/connections/hydrate"
import { readOpenRouterConnection } from "@/lib/connections/openrouter"
import { setPendingOpenRouterKey } from "@/lib/mcp/oauth"
import { readGrantViewer } from "@/lib/mcp/viewer"
import { getKvStore } from "@/lib/security/kv-store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type RouteContext = { params: Promise<{ id: string }> }

function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } })
}

// "Usar mi OpenRouter" on /connect: hands this browser's OpenRouter login to a client the person
// already approved (or replaces the one it has). The key waits, sealed, until the client's next
// request moves it into the grant (setPendingOpenRouterKey in lib/mcp/oauth.ts). Same rules as
// Desconectar: strict same-origin, and only the approving browser or the grant's Google owner.
export async function POST(req: Request, context: RouteContext) {
  if (!isStrictSameOrigin(req)) return json({ ok: false, error: "Cross-site requests are not allowed." }, 403)
  const viewer = await readGrantViewer(req)
  if (!viewer.uid && !viewer.googleTag) return json({ ok: false, error: "Este navegador no tiene clientes conectados." }, 404)
  const connection = readOpenRouterConnection(req)
  if (!connection) return json({ ok: false, error: "Primero conectá OpenRouter con tu cuenta." }, 409)
  const { id } = await context.params
  try {
    const stored = await setPendingOpenRouterKey(getKvStore(), id, viewer, connection.key)
    return stored ? json({ ok: true, pending: true }) : json({ ok: false, error: "Ese cliente ya no está conectado." }, 404)
  } catch {
    return json({ ok: false, error: "No pudimos guardarlo ahora. Probá de nuevo." }, 503)
  }
}
