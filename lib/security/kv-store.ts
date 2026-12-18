/**
 * Small key/value store for security state that must be shared across serverless instances
 * (payment bindings, review claims, registration quotas).
 *
 * Backend, in order:
 *   1. Upstash Redis REST (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN, or the
 *      KV_REST_API_URL + KV_REST_API_TOKEN pair that the Vercel KV integration sets).
 *      Same plain-fetch approach as lib/auth/storage.ts, so no new dependency.
 *   2. In-memory Map kept on globalThis. Fine for tests and local development; in production
 *      it only holds per instance, so configure Redis there.
 *
 * Redis errors are thrown on purpose: callers guarding money must fail closed.
 */

export interface KvStore {
  get(key: string): Promise<string | null>
  /** Sets the value with a TTL. With `onlyIfAbsent`, returns false when the key already exists. */
  set(key: string, value: string, ttlSeconds: number, options?: { onlyIfAbsent?: boolean }): Promise<boolean>
  del(key: string): Promise<void>
  /** Atomically increments a counter; the TTL is set when the counter is created. */
  incr(key: string, ttlSeconds: number): Promise<number>
  decr(key: string): Promise<number>
  /**
   * Adds a member to a set and refreshes the set's TTL, in one atomic step. A key that holds a
   * plain string (set by `set`) cannot become a set: Redis answers WRONGTYPE, so use a new key.
   */
  sadd(key: string, member: string, ttlSeconds: number): Promise<void>
  /** Removes a member from a set; the set disappears with its last member. */
  srem(key: string, member: string): Promise<void>
  /** Every member of a set, in no particular order; empty when the set does not exist. */
  smembers(key: string): Promise<string[]>
}

type RedisConfig = { url: string; token: string }

export function getRedisConfig(): RedisConfig | null {
  const url = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL)?.trim()
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN)?.trim()
  return url && token ? { url: url.replace(/\/+$/, ""), token } : null
}

export function createRedisStore(config: RedisConfig, fetchImpl: typeof fetch = fetch): KvStore {
  async function command(args: Array<string | number>): Promise<unknown> {
    const response = await fetchImpl(config.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(args.map(String)),
      cache: "no-store",
    })
    const data = await response.json().catch(() => null) as { result?: unknown; error?: string } | null
    if (!response.ok || !data || data.error) throw new Error(`KV ${String(args[0])} failed (HTTP ${response.status}).`)
    return data.result ?? null
  }

  /** Runs the commands as one MULTI/EXEC transaction (Upstash REST /multi-exec). */
  async function transaction(commands: Array<Array<string | number>>): Promise<unknown[]> {
    const name = commands.map((args) => String(args[0])).join("+")
    const response = await fetchImpl(`${config.url}/multi-exec`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(commands.map((args) => args.map(String))),
      cache: "no-store",
    })
    const data = await response.json().catch(() => null) as Array<{ result?: unknown; error?: string }> | { error?: string } | null
    if (!response.ok || !Array.isArray(data) || data.length !== commands.length || data.some((entry) => !entry || entry.error)) {
      throw new Error(`KV ${name} failed (HTTP ${response.status}).`)
    }
    return data.map((entry) => entry.result ?? null)
  }

  return {
    async get(key) {
      const result = await command(["GET", key])
      return typeof result === "string" ? result : null
    },
    async set(key, value, ttlSeconds, options = {}) {
      const args: Array<string | number> = ["SET", key, value, "EX", Math.max(1, Math.ceil(ttlSeconds))]
      if (options.onlyIfAbsent) args.push("NX")
      return (await command(args)) === "OK"
    },
    async del(key) {
      await command(["DEL", key])
    },
    async incr(key, ttlSeconds) {
      const value = Number(await command(["INCR", key]))
      if (value === 1) await command(["EXPIRE", key, Math.max(1, Math.ceil(ttlSeconds))])
      return value
    },
    async decr(key) {
      return Number(await command(["DECR", key]))
    },
    async sadd(key, member, ttlSeconds) {
      await transaction([["SADD", key, member], ["EXPIRE", key, Math.max(1, Math.ceil(ttlSeconds))]])
    },
    async srem(key, member) {
      await command(["SREM", key, member])
    },
    async smembers(key) {
      const result = await command(["SMEMBERS", key])
      return Array.isArray(result) ? result.filter((member): member is string => typeof member === "string") : []
    },
  }
}

/** A plain value or a set. Like Redis, a key holds one kind or the other (WRONGTYPE otherwise). */
type Entry = { value: string | Set<string>; expiresAt: number }

function wrongType(command: string): Error {
  return new Error(`KV ${command} failed (WRONGTYPE).`)
}

export function createMemoryStore(now: () => number = Date.now): KvStore {
  const entries = new Map<string, Entry>()
  const read = (key: string): Entry | null => {
    const entry = entries.get(key)
    if (!entry) return null
    if (entry.expiresAt <= now()) {
      entries.delete(key)
      return null
    }
    return entry
  }
  const write = (key: string, value: string | Set<string>, ttlSeconds: number) => {
    entries.set(key, { value, expiresAt: now() + Math.max(1, ttlSeconds) * 1000 })
  }
  const readString = (key: string, command: string): Entry & { value: string } | null => {
    const entry = read(key)
    if (entry && typeof entry.value !== "string") throw wrongType(command)
    return entry as Entry & { value: string } | null
  }
  const readSet = (key: string, command: string): Entry & { value: Set<string> } | null => {
    const entry = read(key)
    if (entry && typeof entry.value === "string") throw wrongType(command)
    return entry as Entry & { value: Set<string> } | null
  }

  return {
    async get(key) {
      return readString(key, "GET")?.value ?? null
    },
    async set(key, value, ttlSeconds, options = {}) {
      if (options.onlyIfAbsent && read(key)) return false
      write(key, value, ttlSeconds)
      return true
    },
    async del(key) {
      entries.delete(key)
    },
    async incr(key, ttlSeconds) {
      const entry = readString(key, "INCR")
      const value = (entry ? Number(entry.value) : 0) + 1
      if (entry) entry.value = String(value)
      else write(key, String(value), ttlSeconds)
      return value
    },
    async decr(key) {
      const entry = readString(key, "DECR")
      const value = (entry ? Number(entry.value) : 0) - 1
      if (entry) entry.value = String(value)
      else write(key, String(value), 60)
      return value
    },
    async sadd(key, member, ttlSeconds) {
      const members = readSet(key, "SADD")?.value ?? new Set<string>()
      members.add(member)
      write(key, members, ttlSeconds)
    },
    async srem(key, member) {
      const entry = readSet(key, "SREM")
      if (!entry) return
      entry.value.delete(member)
      if (entry.value.size === 0) entries.delete(key)
    },
    async smembers(key) {
      return [...(readSet(key, "SMEMBERS")?.value ?? [])]
    },
  }
}

const globalState = globalThis as typeof globalThis & { __agenticCityKvStore__?: KvStore }
let override: KvStore | null = null
let warned = false

export function getKvStore(): KvStore {
  if (override) return override
  const redis = getRedisConfig()
  if (redis) return createRedisStore(redis)
  if (process.env.NODE_ENV === "production" && !warned) {
    warned = true
    console.warn("[agentic-city] Redis is not configured: payment bindings and quotas are kept per instance.")
  }
  globalState.__agenticCityKvStore__ ??= createMemoryStore()
  return globalState.__agenticCityKvStore__
}

/** Test seam: force a store (null restores the default and clears the in-memory one). */
export function setKvStoreForTests(store: KvStore | null) {
  override = store
  if (!store) delete globalState.__agenticCityKvStore__
}
