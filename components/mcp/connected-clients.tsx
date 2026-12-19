"use client"

import dynamic from "next/dynamic"
import { McpClientsPanel } from "@/components/mcp/mcp-clients-panel"

const AgentWalletPanel = dynamic(() => import("@/components/x402/agent-wallet-panel").then((mod) => mod.AgentWalletPanel), { ssr: false })

// The browser's side of the hire door on /connect: the MCP clients it approved, plus those owned
// by the signed-in Google account, each marked as tied to the account or only to this browser
// and with Desconectar (see McpClientsPanel), and the agents' wallet that pays their hires. The MCP tools link here (#contratar)
// when the wallet needs funds. The setup steps are on the page itself, so the panel skips them.
export function ConnectedClients() {
  return (
    <div className="space-y-3">
      <McpClientsPanel showSetup={false} />
      <AgentWalletPanel compact />
    </div>
  )
}
