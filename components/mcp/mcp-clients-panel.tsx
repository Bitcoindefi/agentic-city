"use client"

import { useCallback, useEffect, useState } from "react"
import { Check, Copy, KeyRound, LogIn, Plug, Unplug } from "lucide-react"

// "Conectar Claude Code / Cursor" and "Clientes MCP conectados": how to point an MCP client at
// this server, and the clients this browser approved (plus, when signed in with Google, those the
// account owns from any browser), each one revocable. Each client can also take this browser's
// OpenRouter login after it was approved ("Usar mi OpenRouter"): the key waits, sealed, and the
// client starts using it on its next request. On /connect the setup steps are already on the page,
// so it shows only the list (showSetup false).

type ConnectedClient = {
  id: string
  clientName: string
  redirectHost: string
  scopes: string[]
  capUsdc: string
  ownModel?: boolean
  /** An OpenRouter key handed over from here waits for the client's next request. */
  pendingOwnModel?: boolean
  createdAt: string
  lastRefreshAt: string
  /** Owned by the viewer's Google account (absent from servers before Google owners existed). */
  google?: boolean
  /** Owned by a Google account that is not the viewer's (signed out, or another account). */
  otherAccount?: boolean
  /** Approved from this browser. */
  thisBrowser?: boolean
}

type GoogleState = { enabled: boolean; signedIn: boolean }

/** The action running on one client's row, so only the pressed button shows it. */
type Busy = { id: string; action: "revoke" | "openrouter" } | null

/** The OpenRouter login, coming back to the connected clients on /connect. */
const OPENROUTER_LOGIN_HREF = `/api/connections/openrouter/start?returnTo=${encodeURIComponent("/connect#contratar")}`

function modelLabel(client: ConnectedClient): string {
  if (client.pendingOwnModel) return "tu OpenRouter, pendiente"
  return client.ownModel ? "responde tu OpenRouter" : "sin tu OpenRouter"
}

/** Who owns a connected client, as the viewer sees it (signedIn: the viewer is signed into Google). */
export function ownerLabel(client: Pick<ConnectedClient, "google" | "otherAccount" | "thisBrowser">, signedIn: boolean): string {
  if (client.otherAccount) return signedIn ? "Otra cuenta de Google · aprobado en este navegador" : "Cuenta de Google · aprobado en este navegador"
  if (!client.google) return "Solo este navegador"
  return client.thisBrowser === false ? "Tu cuenta de Google · otro dispositivo" : "Tu cuenta de Google"
}

/** Where the person signs in with Google and comes back to this same spot. */
async function signInWithGoogle(): Promise<void> {
  const { authClient } = await import("@/lib/auth/user-auth-client")
  await authClient.signIn.social({ provider: "google", callbackURL: `${window.location.pathname}${window.location.search}${window.location.hash}` })
}

function CopyLine({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
    }
  }
  return (
    <div className="mt-2">
      <p className="text-[10px] uppercase tracking-[.16em] text-slate-500">{label}</p>
      <div className="mt-1 flex items-start gap-2 rounded-lg border border-slate-800 bg-[#050a12] px-3 py-2">
        <pre className="min-w-0 flex-1 overflow-x-auto whitespace-pre font-mono text-[11px] leading-5 text-cyan-100">{value}</pre>
        <button type="button" onClick={() => void copy()} aria-label={`Copiar: ${label}`} className="shrink-0 text-slate-400 hover:text-cyan-100">
          {copied ? <Check className="h-3.5 w-3.5 text-emerald-200" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
      </div>
    </div>
  )
}

export function McpClientsPanel({ showSetup = true }: { showSetup?: boolean }) {
  const [origin, setOrigin] = useState("https://agentic-city.vercel.app")
  const [clients, setClients] = useState<ConnectedClient[] | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState<Busy>(null)
  const [signingIn, setSigningIn] = useState(false)
  const [google, setGoogle] = useState<GoogleState>({ enabled: false, signedIn: false })
  const [openrouterConnected, setOpenrouterConnected] = useState(false)

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/mcp/grants", { cache: "no-store" })
      const data = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; clients?: ConnectedClient[]; google?: GoogleState; openrouterConnected?: boolean }
      if (!response.ok || !data.ok) throw new Error(data.error || "No pudimos leer los clientes conectados.")
      setClients(data.clients ?? [])
      setGoogle({ enabled: Boolean(data.google?.enabled), signedIn: Boolean(data.google?.signedIn) })
      setOpenrouterConnected(Boolean(data.openrouterConnected))
      setError("")
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "No pudimos leer los clientes conectados.")
    }
  }, [])

  useEffect(() => {
    setOrigin(window.location.origin)
    void load()
  }, [load])

  const revoke = async (id: string) => {
    setBusy({ id, action: "revoke" })
    try {
      const response = await fetch("/api/mcp/grants", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) })
      const data = await response.json().catch(() => ({})) as { ok?: boolean; error?: string }
      if (!response.ok || !data.ok) throw new Error(data.error || "No pudimos desconectarlo.")
      await load()
    } catch (revokeError) {
      setError(revokeError instanceof Error ? revokeError.message : "No pudimos desconectarlo.")
    } finally {
      setBusy(null)
    }
  }

  const handOpenRouter = async (id: string) => {
    setBusy({ id, action: "openrouter" })
    try {
      const response = await fetch(`/api/mcp/grants/${encodeURIComponent(id)}/openrouter`, { method: "POST" })
      const data = await response.json().catch(() => ({})) as { ok?: boolean; error?: string }
      if (!response.ok || !data.ok) throw new Error(data.error || "No pudimos pasarle tu OpenRouter.")
      await load()
    } catch (handError) {
      setError(handError instanceof Error ? handError.message : "No pudimos pasarle tu OpenRouter.")
    } finally {
      setBusy(null)
    }
  }

  const signIn = async () => {
    setSigningIn(true)
    try {
      await signInWithGoogle()
    } catch {
      setError("No se pudo iniciar sesión con Google.")
      setSigningIn(false)
    }
  }

  const isBusy = (id: string, action: NonNullable<Busy>["action"]) => busy?.id === id && busy.action === action

  const url =`${origin}/api/mcp`
  const cursor = JSON.stringify({ mcpServers: { "agentic-city": { url } } }, null, 2)

  return (
    <section className="rounded-lg border border-cyan-300/20 bg-cyan-300/[.035] p-3">
      {showSetup ? (
        <>
          <div className="flex items-center gap-3">
            <div className="rounded-xl border border-cyan-300/20 bg-cyan-300/10 p-2.5 text-cyan-200"><Plug className="h-4 w-4" /></div>
            <div className="min-w-0">
              <p className="text-[9px] uppercase tracking-[.28em] text-slate-500">MCP · sin API keys</p>
              <h3 className="mt-1 font-pixel text-sm uppercase text-slate-100">Conectar Claude Code / Cursor</h3>
            </div>
          </div>
          <p className="mt-2 text-[11px] leading-5 text-slate-400">
            La primera vez, tu cliente MCP abre en este navegador la página de autorización (/mcp/authorize), donde aprobás la conexión con tus cookies, sin cuenta, y elegís un tope diario. Después puede contratar a tus agentes pagando con la wallet de tus agentes dentro de ese tope; si una contratación lo pasa, te llega un link a la página de aprobación (/mcp/approve) para aprobar esa sola contratación.
          </p>
          <CopyLine label="Claude Code" value={`claude mcp add --transport http agentic-city ${url}`} />
          <CopyLine label="Cursor (~/.cursor/mcp.json)" value={cursor} />
          <CopyLine label="Claude Desktop (Ajustes > Conectores > Agregar conector personalizado)" value={url} />
        </>
      ) : null}

      <h4 className={`${showSetup ? "mt-4" : ""} text-[10px] uppercase tracking-[.2em] text-slate-400`}>Clientes MCP conectados</h4>
      {clients === null && !error ? <p className="mt-2 text-xs text-slate-500">Cargando…</p> : null}
      {clients && clients.length === 0 ? <p className="mt-2 text-xs text-slate-500">Ninguno todavía.</p> : null}
      <ul className="mt-2 space-y-2">
        {(clients ?? []).map((client) => (
          <li key={client.id} className="rounded-lg border border-slate-800 bg-[#050a12] px-3 py-2">
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs text-slate-100">{client.clientName}</p>
                <p className={`truncate text-[10px] ${client.google ? "text-cyan-200" : "text-slate-400"}`}>{ownerLabel(client, google.signedIn)}</p>
                <p className="truncate font-mono text-[10px] text-slate-500">{client.capUsdc} USDC/día · {modelLabel(client)} · desde {new Date(client.createdAt).toLocaleDateString()} · {client.redirectHost}</p>
              </div>
              <button type="button" onClick={() => void revoke(client.id)} disabled={busy !== null} className="inline-flex items-center gap-1.5 rounded-lg border border-rose-300/30 px-2.5 py-1.5 text-[10px] uppercase tracking-wider text-rose-200 disabled:opacity-50">
                <Unplug className="h-3 w-3" />{isBusy(client.id, "revoke") ? "…" : "Desconectar"}
              </button>
            </div>
            {client.thisBrowser === false ? (
              <p className="mt-1.5 text-[11px] leading-5 text-slate-400">Paga con la billetera del navegador donde lo aprobaste, no con la de este.</p>
            ) : null}
            {client.pendingOwnModel ? (
              <p className="mt-1.5 text-[11px] leading-5 text-emerald-200">Se aplica la próxima vez que el cliente se conecte.</p>
            ) : openrouterConnected ? (
              <button type="button" onClick={() => void handOpenRouter(client.id)} disabled={busy !== null} className="mt-1.5 inline-flex items-center gap-1.5 rounded-lg border border-cyan-300/30 px-2.5 py-1 text-[10px] uppercase tracking-wider text-cyan-100 disabled:opacity-50">
                <KeyRound className="h-3 w-3" />{isBusy(client.id, "openrouter") ? "…" : client.ownModel ? "Cambiar OpenRouter" : "Usar mi OpenRouter"}
              </button>
            ) : client.ownModel ? null : (
              <a href={OPENROUTER_LOGIN_HREF} className="mt-1.5 inline-flex text-[11px] text-cyan-300 underline-offset-2 hover:underline">Conectá OpenRouter para que responda con tu cuenta</a>
            )}
          </li>
        ))}
      </ul>
      {google.enabled && !google.signedIn ? (
        <div className="mt-2 space-y-1.5">
          <p className="text-[11px] leading-5 text-slate-400">Entrá con Google antes de aprobar y vas a poder ver y desconectar los clientes que apruebes desde cualquier dispositivo.</p>
          <button type="button" onClick={() => void signIn()} disabled={signingIn} className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-300/30 px-2.5 py-1 text-[10px] uppercase tracking-wider text-cyan-100 disabled:opacity-50">
            <LogIn className="h-3 w-3" />{signingIn ? "Abriendo Google…" : "Entrar con Google"}
          </button>
        </div>
      ) : null}
      {error ? <p role="alert" className="mt-2 text-xs text-rose-200">{error}</p> : null}
    </section>
  )
}
