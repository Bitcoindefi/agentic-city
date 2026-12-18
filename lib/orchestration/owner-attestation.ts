import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import { serverSecrets } from "@/lib/connections/sealed-cookie"
import type { RailId } from "@/lib/rails"

// Owner attestation: this server's own word, on a paid task request it makes itself, about whose
// agent the task is for. A hire paid from the server (the chat orchestration, or an MCP client)
// reaches /api/x402/agents/<id>/task without the browser's cookies, so the task route could not
// tell the owner and bound the payment to legacy/<agentId>. The header carries the 8004 owner
// tag, bound by HMAC to the agent, the task, the rail and a timestamp (valid 300 seconds).
//
// An invalid or missing attestation is never an error by itself: the task route then falls back
// to the owner of the request's cookies. Only hosted mode (the server's own model) requires a
// valid one, so the paid endpoint never becomes a free proxy to the server model.

export const OWNER_HEADER = "x-agentic-city-owner"
export const OWNER_ATTESTATION_MAX_AGE_SECONDS = 300

const OWNER_TAG = /^[0-9a-f]{20}$/
const HEADER = /^v1\.(\d{1,12})\.([0-9a-f]{20}|-)\.([A-Za-z0-9_-]{43})$/

export type AttestedTask = { agentId: string; task: string; rail: RailId }

/** The task text as the task route sees it: what payAgentTask sends (2000 chars), trimmed. */
export function attestedTaskText(task: string): string {
  return task.slice(0, 2000).trim()
}

function mac(secret: string, parts: AttestedTask & { ownerTag: string; ts: number }): string {
  const taskHash = createHash("sha256").update(attestedTaskText(parts.task)).digest("hex")
  return createHmac("sha256", `agentic-city:owner-attestation:v1:${secret}`)
    .update(`${parts.rail}\n${parts.agentId}\n${taskHash}\n${parts.ownerTag}\n${parts.ts}`)
    .digest("base64url")
}

/**
 * Signs an attestation for one paid task. A null (or malformed) owner tag is signed as "no owner".
 * Throws when the server has no secret.
 */
export function signOwnerAttestation(
  parts: AttestedTask & { ownerTag: string | null | undefined },
  now: number = Date.now(),
  env: Record<string, string | undefined> = process.env,
): string {
  const [secret] = serverSecrets(env)
  if (!secret) throw new Error("Set BETTER_AUTH_SECRET (or CONNECTIONS_SECRET) to sign paid tasks.")
  const ts = Math.floor(now / 1000)
  const ownerTag = typeof parts.ownerTag === "string" && OWNER_TAG.test(parts.ownerTag) ? parts.ownerTag : "-"
  return `v1.${ts}.${ownerTag}.${mac(secret, { agentId: parts.agentId, task: parts.task, rail: parts.rail, ownerTag, ts })}`
}

/** The attestation as request headers, or no headers when it cannot be signed here. */
export function ownerAttestationHeaders(
  parts: AttestedTask & { ownerTag: string | null | undefined },
  now: number = Date.now(),
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  try {
    return { [OWNER_HEADER]: signOwnerAttestation(parts, now, env) }
  } catch {
    return {}
  }
}

/**
 * Checks an attestation against the agent, task and rail of the request it came with. Returns the
 * owner tag it vouches for (null for "no owner"), or null when it is missing, stale or forged.
 */
export function verifyOwnerAttestation(
  header: string | null | undefined,
  parts: AttestedTask,
  now: number = Date.now(),
  env: Record<string, string | undefined> = process.env,
): { ownerTag: string | null } | null {
  if (!header) return null
  const match = HEADER.exec(header)
  if (!match) return null
  const ts = Number(match[1])
  if (Math.abs(Math.floor(now / 1000) - ts) > OWNER_ATTESTATION_MAX_AGE_SECONDS) return null
  const given = Buffer.from(match[3])
  for (const secret of serverSecrets(env)) {
    const expected = Buffer.from(mac(secret, { ...parts, ownerTag: match[2], ts }))
    if (expected.length === given.length && timingSafeEqual(expected, given)) return { ownerTag: match[2] === "-" ? null : match[2] }
  }
  return null
}
