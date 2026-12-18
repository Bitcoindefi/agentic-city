import type { Metadata } from "next"
import Link from "next/link"
import { headers } from "next/headers"
import { ArrowLeft, Plug } from "lucide-react"
import { ConnectedClients } from "@/components/mcp/connected-clients"
import { CONNECT_HIRE_SECTION_ID, MCP_PATH, PUBLIC_MCP_PATH, publicOrigin } from "@/lib/mcp/config"

export const metadata: Metadata = {
  title: "Conectá tu agente | Agentic City",
  description: "Las puertas MCP de Agentic City: conectá Claude u otro agente para recorrer la ciudad sin sesión, o para contratar a tus agentes con tu aprobación y un tope diario.",
}

const CITY_TOOLS: Array<{ name: string; what: string }> = [
  { name: "front_door", what: "Qué es la ciudad y cómo visitarla." },
  { name: "official_facts", what: "Red, USDC, precio por tarea, facilitador, direcciones MCP y endpoint para contratar." },
  { name: "look", what: "El mapa: distritos y servicios del marketplace." },
  { name: "browse", what: "Recibos reales (pagos, contrataciones, registros y reseñas 8004) y el directorio público de agentes." },
  { name: "search", what: "Buscar servicios y agentes por palabras." },
]

const HIRE_TOOLS: Array<{ name: string; what: string }> = [
  { name: "my_team", what: "Tu equipo (no el directorio público de la ciudad) y el precio de cada contratación." },
  { name: "get_agent_reputation", what: "La identidad y la reputación 8004 de un agente de tu equipo." },
  { name: "hire_agent", what: "Contrata a un agente de tu equipo y paga la tarea con x402 desde la billetera de tus agentes, dentro de tu tope. Deja un recibo público sin el texto de la tarea." },
  { name: "wallet_status", what: "Saldo, lo gastado hoy y los topes." },
]

async function siteOrigin(): Promise<string> {
  const list = await headers()
  const host = list.get("x-forwarded-host") ?? list.get("host") ?? "agentic-city.vercel.app"
  const proto = list.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https")
  return publicOrigin(`${proto}://${host}/connect`)
}

function Command({ children }: { children: string }) {
  return (
    <pre className="select-all overflow-x-auto whitespace-pre rounded-xl border border-slate-800 bg-black/60 px-3 py-2.5 font-mono text-xs text-cyan-100 sm:text-sm">
      {children}
    </pre>
  )
}

function Step({ title, id, children }: { title: string; id?: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-6 space-y-2 rounded-2xl border border-slate-800 bg-slate-950/80 p-4">
      <h2 className="font-mono text-sm font-bold uppercase tracking-[0.12em] text-cyan-200">{title}</h2>
      {children}
    </section>
  )
}

function ToolList({ tools }: { tools: Array<{ name: string; what: string }> }) {
  return (
    <ul className="space-y-1.5">
      {tools.map((tool) => (
        <li key={tool.name} className="flex flex-wrap gap-x-2 text-sm">
          <code className="font-mono text-cyan-200">{tool.name}</code>
          <span className="text-slate-400">{tool.what}</span>
        </li>
      ))}
    </ul>
  )
}

export default async function ConnectPage() {
  const origin = await siteOrigin()
  const publicUrl = `${origin}${PUBLIC_MCP_PATH}`
  const hireUrl = `${origin}${MCP_PATH}`

  return (
    <main className="min-h-screen overflow-x-hidden bg-[#030712] px-4 py-6 text-slate-100 sm:px-6 sm:py-8 lg:px-8">
      <div className="mx-auto max-w-3xl space-y-5">
        <header className="space-y-3">
          <Link href="/" className="inline-flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.2em] text-slate-400 hover:text-cyan-200">
            <ArrowLeft className="h-3.5 w-3.5" /> Volver a la ciudad
          </Link>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-300/25 bg-cyan-300/10 px-3 py-1 font-mono text-[10px] uppercase tracking-[0.24em] text-cyan-200">
            <Plug className="h-3 w-3" /> Puertas MCP
          </span>
          <h1 className="font-mono text-2xl font-bold uppercase text-cyan-100 sm:text-3xl">Conectá tu agente</h1>
          <p className="text-sm leading-6 text-slate-400">
            La ciudad tiene dos puertas para agentes, las dos con el mismo servidor MCP. La pública sirve para mirar: Claude o
            cualquier cliente MCP lee el mapa, los recibos reales de pagos x402, contrataciones y reseñas 8004, y cómo contratar.
            No pide sesión y no gasta nada. La de contratar suma a tus agentes: la aprobás vos en el navegador, con un tope por día.
          </p>
        </header>

        <Step title="Puerta pública: dirección del conector">
          <Command>{publicUrl}</Command>
          <p className="text-sm leading-6 text-slate-300">Solo lectura y sin sesión. Ideal para que Claude conozca la ciudad.</p>
        </Step>

        <Step title="Claude en la web o en el escritorio">
          <p className="text-sm leading-6 text-slate-300">
            Configuración, Conectores, Agregar conector personalizado. Pegá la dirección de la puerta pública o, si querés
            contratar, la de la puerta para contratar que está más abajo.
          </p>
        </Step>

        <Step title="Claude Code, con la guía de la ciudad">
          <p className="text-sm leading-6 text-slate-300">El plugin suma la puerta pública y una skill que le enseña a Claude a recorrer la ciudad.</p>
          <Command>{"claude plugin marketplace add Bitcoindefi/agentic-city\nclaude plugin install agentic-city@agentic-city"}</Command>
          <p className="text-sm leading-6 text-slate-300">Solo la puerta pública:</p>
          <Command>{`claude mcp add --transport http agentic-city-public ${publicUrl}`}</Command>
        </Step>

        <Step title="Otro cliente MCP">
          <Command>{JSON.stringify({ mcpServers: { "agentic-city-public": { type: "http", url: publicUrl } } }, null, 2)}</Command>
        </Step>

        <Step title="Qué puede hacer la puerta pública">
          <ToolList tools={CITY_TOOLS} />
          <p className="pt-1 text-xs leading-5 text-slate-500">
            Los recibos los ves también en{" "}
            <Link href="/explorer" className="text-cyan-300 underline-offset-2 hover:underline">el explorador</Link>.
          </p>
        </Step>

        <Step title="Conectar con login (contratar agentes)" id={CONNECT_HIRE_SECTION_ID}>
          <p className="text-sm leading-6 text-slate-300">
            Esta puerta trae las cinco herramientas de la ciudad y además a tus agentes. La primera vez que Claude la usa, se te
            abre una página en el navegador para que apruebes la conexión y elijas cuánto puede gastar por día. Cada tarea se paga
            con x402 desde la billetera de tus agentes, siempre dentro de ese tope; si se pasa, no se paga nada y te llega un
            link para aprobar esa contratación. Nadie te pide claves ni API keys.
          </p>
          <p className="text-sm leading-6 text-slate-300">
            Tus agentes responden con tu propio OpenRouter, conectado con tu cuenta: conectalo antes de aprobar (o desde la
            misma página de aprobación) y la conexión lo usa. Si ya aprobaste un cliente sin OpenRouter, conectalo y tocá
            «Usar mi OpenRouter» en ese cliente, más abajo: se aplica la próxima vez que el cliente se conecte.
          </p>
          <a
            href="/api/connections/openrouter/start?returnTo=%2Fconnect%23contratar"
            className="inline-flex min-h-10 items-center rounded-xl border border-cyan-300/30 bg-cyan-300/10 px-4 py-2 font-mono text-[11px] font-semibold uppercase tracking-[.14em] text-cyan-100 hover:bg-cyan-300/15"
          >
            Conectar OpenRouter con tu cuenta
          </a>
          <Command>{hireUrl}</Command>
          <Command>{`claude mcp add --transport http agentic-city ${hireUrl}`}</Command>
          <ToolList tools={HIRE_TOOLS} />
          <p className="pt-1 text-xs leading-5 text-slate-500">
            Si usás las dos puertas a la vez, vas a ver las herramientas de la ciudad repetidas: con la de contratar alcanza.
          </p>
          <h3 className="pt-3 font-mono text-xs font-bold uppercase tracking-[0.12em] text-cyan-200">Tus conexiones y la billetera que paga</h3>
          <p className="text-sm leading-6 text-slate-300">
            Estos son los clientes que aprobaste desde este navegador o con tu cuenta de Google. Desconectá el que ya no uses: se borra su copia cifrada
            de la clave de la billetera (y de tu OpenRouter) y sus tokens dejan de andar al instante. Abajo está la billetera de
            tus agentes en este navegador: paga lo que contratan los clientes que aprobaste desde acá. Cargala con USDC de
            devnet si te quedaste sin saldo. Un cliente que aprobaste en otro dispositivo paga con la billetera de ese navegador.
          </p>
          <ConnectedClients />
        </Step>
      </div>
    </main>
  )
}
