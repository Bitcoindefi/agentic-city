import { BYOK_PROVIDERS, type ByokModelConnection, type ByokProviderId } from "@/lib/ai/byok-provider"

// The city's hosted model: the operator's own model key, used only as a fallback for agents hired
// from an MCP client whose person has not connected OpenRouter. It is off unless the operator sets
// MCP_AGENT_API_KEY explicitly; no other key (AI_GATEWAY_API_KEY belongs to jev) turns it on.
// Hosted hires are paid in devnet USDC, which does not cover the model cost, so they also stop
// at the server-wide daily ceiling MCP_HOSTED_MAX_HIRES_PER_DAY (lib/mcp/config.ts).

export const DEFAULT_HOSTED_MODEL = "openai/gpt-4o-mini"

/**
 * MCP_AGENT_PROVIDER (default vercel-ai-gateway), MCP_AGENT_MODEL (default openai/gpt-4o-mini)
 * and MCP_AGENT_API_KEY (required). Null means there is no hosted model.
 */
export function hostedConnection(env: Record<string, string | undefined> = process.env): ByokModelConnection | null {
  const apiKey = env.MCP_AGENT_API_KEY?.trim() ?? ""
  if (apiKey.length < 8) return null
  const provider = (env.MCP_AGENT_PROVIDER?.trim() || "vercel-ai-gateway") as ByokProviderId
  if (!(provider in BYOK_PROVIDERS)) return null
  const model = env.MCP_AGENT_MODEL?.trim() || DEFAULT_HOSTED_MODEL
  return { provider, model, apiKey }
}
