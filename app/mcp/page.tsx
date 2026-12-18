import { permanentRedirect } from "next/navigation"
import { CONNECT_HIRE_SECTION_PATH } from "@/lib/mcp/config"

export const metadata = { robots: { index: false } }

// /connect is the one page for people: setup for both MCP doors, the connected clients (with
// Desconectar) and the agents' wallet. /mcp only sends old links there. The OAuth pages stay
// where clients expect them: /mcp/authorize (consent) and /mcp/approve (a hire over the cap).
export default function McpPage(): never {
  permanentRedirect(CONNECT_HIRE_SECTION_PATH)
}
