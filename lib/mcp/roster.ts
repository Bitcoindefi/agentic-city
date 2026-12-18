// Which agents an MCP client can hire. The person's team lives in their browser (localStorage),
// and an MCP request carries no browser state, so the consent page sends a snapshot of the team:
// ids, names, roles and, for agents on OpenRouter, the model id they use (never a key). The grant
// keeps it. Without a team, a small default roster stands in.
// Which model answers: the person's own OpenRouter login, sealed into the grant at consent (see
// lib/mcp/hire.ts), with each agent's model id; the city's hosted model only as the operator's
// opt-in fallback (lib/orchestration/hosted-model.ts).

export type McpAgent = {
  id: string
  name: string
  role: string
  /** OpenRouter model id this agent answers with (older grants may lack it). */
  model?: string
}

/** The model an agent answers with on the person's OpenRouter when its team did not name one. */
export const DEFAULT_OPENROUTER_MODEL = "openai/gpt-4o-mini"

export const DEFAULT_ROSTER: McpAgent[] = [
  { id: "researcher", name: "Investigadora", role: "Research a topic and report the evidence, with sources when it has them", model: DEFAULT_OPENROUTER_MODEL },
  { id: "analyst", name: "Analista", role: "Analyze options, numbers and risks, and give a reasoned recommendation", model: DEFAULT_OPENROUTER_MODEL },
  { id: "writer", name: "Redactor", role: "Write clear copy, summaries and short documents in Spanish or English", model: DEFAULT_OPENROUTER_MODEL },
]

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/
/** An OpenRouter model id such as "anthropic/claude-sonnet-4" or "meta-llama/llama-3.1-8b-instruct:free". */
const OPENROUTER_MODEL = /^[a-z0-9][a-z0-9._-]{0,59}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/
const MAX_TEAM = 5

function clean(value: unknown, max: number): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : ""
}

export function isOpenRouterModelId(value: unknown): value is string {
  return typeof value === "string" && OPENROUTER_MODEL.test(value)
}

/**
 * A team snapshot from the consent page: ids, names, roles and OpenRouter model ids only.
 * Invalid entries are dropped; an agent without a valid model id gets DEFAULT_OPENROUTER_MODEL.
 */
export function normalizeTeam(value: unknown): McpAgent[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const team: McpAgent[] = []
  for (const item of value.slice(0, MAX_TEAM * 2)) {
    if (!item || typeof item !== "object") continue
    const record = item as Record<string, unknown>
    const id = clean(record.id, 80)
    if (!AGENT_ID.test(id) || seen.has(id.toLowerCase())) continue
    seen.add(id.toLowerCase())
    const model = typeof record.model === "string" ? record.model.trim() : ""
    team.push({
      id,
      name: clean(record.name, 60) || id,
      role: clean(record.role, 180) || "General assistant",
      model: isOpenRouterModelId(model) ? model : DEFAULT_OPENROUTER_MODEL,
    })
    if (team.length >= MAX_TEAM) break
  }
  return team
}

export function rosterFor(team: McpAgent[] | null | undefined): McpAgent[] {
  return team && team.length > 0 ? team : DEFAULT_ROSTER
}

/** The OpenRouter model an agent answers with. */
export function agentModel(agent: McpAgent): string {
  return isOpenRouterModelId(agent.model) ? agent.model : DEFAULT_OPENROUTER_MODEL
}

export function findAgent(roster: McpAgent[], wanted: string): McpAgent | null {
  const lowered = wanted.trim().toLowerCase()
  if (!lowered) return null
  return roster.find((agent) => agent.id.toLowerCase() === lowered)
    ?? roster.find((agent) => agent.name.toLowerCase() === lowered)
    ?? null
}
