# Agent Instructions

Guidelines for AI agents working on this codebase.

## Project Overview

This is a Cloudflare Worker that runs [Moltbot](https://molt.bot/) in a Cloudflare Sandbox container. It provides:
- Proxying to the Moltbot gateway (web UI + WebSocket)
- Admin UI at `/_admin/` for device management
- API endpoints at `/api/*` for device pairing
- Debug endpoints at `/debug/*` for troubleshooting

**Note:** The CLI tool is still named `clawdbot` (upstream hasn't renamed yet), so CLI commands and internal config paths still use that name.

## Project Structure

```
src/
├── index.ts          # Main Hono app, route mounting
├── types.ts          # TypeScript type definitions
├── config.ts         # Constants (ports, timeouts, paths)
├── auth/             # Cloudflare Access authentication
│   ├── jwt.ts        # JWT verification
│   ├── jwks.ts       # JWKS fetching and caching
│   └── middleware.ts # Hono middleware for auth
├── gateway/          # Moltbot gateway management
│   ├── process.ts    # Process lifecycle (find, start)
│   ├── env.ts        # Environment variable building
│   ├── r2.ts         # R2 bucket mounting
│   ├── sync.ts       # R2 backup sync logic
│   └── utils.ts      # Shared utilities (waitForProcess)
├── routes/           # API route handlers
│   ├── api.ts        # /api/* endpoints (devices, gateway)
│   ├── admin.ts      # /_admin/* static file serving
│   └── debug.ts      # /debug/* endpoints
└── client/           # React admin UI (Vite)
    ├── App.tsx
    ├── api.ts        # API client
    └── pages/
```

## Key Patterns

### Environment Variables

- `DEV_MODE` - Skips CF Access auth AND bypasses device pairing (maps to `CLAWDBOT_DEV_MODE` for container)
- `DEBUG_ROUTES` - Enables `/debug/*` routes (disabled by default)
- See `src/types.ts` for full `MoltbotEnv` interface

### CLI Commands

When calling the moltbot CLI from the worker, always include `--url ws://localhost:18789`.
Note: The CLI is still named `clawdbot` until upstream renames it:
```typescript
sandbox.startProcess('clawdbot devices list --json --url ws://localhost:18789')
```

CLI commands take 10-15 seconds due to WebSocket connection overhead. Use `waitForProcess()` helper in `src/routes/api.ts`.

### Success Detection

The CLI outputs "Approved" (capital A). Use case-insensitive checks:
```typescript
stdout.toLowerCase().includes('approved')
```

## Commands

```bash
npm test              # Run tests (vitest)
npm run test:watch    # Run tests in watch mode
npm run build         # Build worker + client
npm run deploy        # Build and deploy to Cloudflare
npm run dev           # Vite dev server
npm run start         # wrangler dev (local worker)
npm run typecheck     # TypeScript check
```

## Testing

Tests use Vitest. Test files are colocated with source files (`*.test.ts`).

Current test coverage:
- `auth/jwt.test.ts` - JWT decoding and validation
- `auth/jwks.test.ts` - JWKS fetching and caching
- `auth/middleware.test.ts` - Auth middleware behavior
- `gateway/env.test.ts` - Environment variable building
- `gateway/process.test.ts` - Process finding logic
- `gateway/r2.test.ts` - R2 mounting logic

When adding new functionality, add corresponding tests.

## Code Style

- Use TypeScript strict mode
- Prefer explicit types over inference for function signatures
- Keep route handlers thin - extract logic to separate modules
- Use Hono's context methods (`c.json()`, `c.html()`) for responses

## Documentation

- `README.md` - User-facing documentation (setup, configuration, usage)
- `AGENTS.md` - This file, for AI agents

Development documentation goes in AGENTS.md, not README.md.

---

## Architecture

```
Browser
   │
   ▼
┌─────────────────────────────────────┐
│     Cloudflare Worker (index.ts)    │
│  - Starts Moltbot in sandbox        │
│  - Proxies HTTP/WebSocket requests  │
│  - Passes secrets as env vars       │
└──────────────┬──────────────────────┘
               │
               ▼
┌─────────────────────────────────────┐
│     Cloudflare Sandbox Container    │
│  ┌───────────────────────────────┐  │
│  │     Moltbot Gateway           │  │
│  │  - Control UI on port 18789   │  │
│  │  - WebSocket RPC protocol     │  │
│  │  - Agent runtime              │  │
│  └───────────────────────────────┘  │
└─────────────────────────────────────┘
```

### Key Files

| File | Purpose |
|------|---------|
| `src/index.ts` | Worker that manages sandbox lifecycle and proxies requests |
| `Dockerfile` | Container image based on `cloudflare/sandbox` with Node 22 + Moltbot |
| `start-moltbot.sh` | Startup script that configures moltbot from env vars and launches gateway |
| `moltbot.json.template` | Default Moltbot configuration template |
| `wrangler.jsonc` | Cloudflare Worker + Container configuration |

## Local Development

```bash
npm install
cp .dev.vars.example .dev.vars
# Edit .dev.vars with your ANTHROPIC_API_KEY
npm run start
```

### Environment Variables

For local development, create `.dev.vars`:

```bash
ANTHROPIC_API_KEY=sk-ant-...
DEV_MODE=true           # Skips CF Access auth + device pairing
DEBUG_ROUTES=true       # Enables /debug/* routes
```

### WebSocket Limitations

Local development with `wrangler dev` has issues proxying WebSocket connections through the sandbox. HTTP requests work but WebSocket connections may fail. Deploy to Cloudflare for full functionality.

## Docker Image Caching

The Dockerfile includes a cache bust comment. When changing `moltbot.json.template` or `start-moltbot.sh`, bump the version:

```dockerfile
# Build cache bust: 2026-01-26-v10
```

## Gateway Configuration

Moltbot configuration is built at container startup:

1. `moltbot.json.template` is copied to `~/.clawdbot/clawdbot.json` (internal path unchanged)
2. `start-moltbot.sh` updates the config with values from environment variables
3. Gateway starts with `--allow-unconfigured` flag (skips onboarding wizard)

### Container Environment Variables

These are the env vars passed TO the container (internal names):

| Variable | Config Path | Notes |
|----------|-------------|-------|
| `ANTHROPIC_API_KEY` | (env var) | Moltbot reads directly from env |
| `CLAWDBOT_GATEWAY_TOKEN` | `--token` flag | Mapped from `MOLTBOT_GATEWAY_TOKEN` |
| `CLAWDBOT_DEV_MODE` | `controlUi.allowInsecureAuth` | Mapped from `DEV_MODE` |
| `TELEGRAM_BOT_TOKEN` | `channels.telegram.botToken` | |
| `DISCORD_BOT_TOKEN` | `channels.discord.token` | |
| `SLACK_BOT_TOKEN` | `channels.slack.botToken` | |
| `SLACK_APP_TOKEN` | `channels.slack.appToken` | |

## Moltbot Config Schema

Moltbot has strict config validation. Common gotchas:

- `agents.defaults.model` must be `{ "primary": "model/name" }` not a string
- `gateway.mode` must be `"local"` for headless operation
- No `webchat` channel - the Control UI is served automatically
- `gateway.bind` is not a config option - use `--bind` CLI flag

See [Moltbot docs](https://docs.molt.bot/gateway/configuration) for full schema.

## Common Tasks

### Adding a New API Endpoint

1. Add route handler in `src/routes/api.ts`
2. Add types if needed in `src/types.ts`
3. Update client API in `src/client/api.ts` if frontend needs it
4. Add tests

### Adding a New Environment Variable

1. Add to `MoltbotEnv` interface in `src/types.ts`
2. If passed to container, add to `buildEnvVars()` in `src/gateway/env.ts`
3. Update `.dev.vars.example`
4. Document in README.md secrets table

### Adding a Tool to the MCP Door

There is one MCP implementation, the official `@modelcontextprotocol/sdk` (`McpServer` plus
`WebStandardStreamableHTTPServerTransport`, stateless, JSON answers, a new server per request).
Do not hand-roll JSON-RPC. It is served by two doors:

| Door | Route | Server | Tools |
| --- | --- | --- | --- |
| Public, anonymous | `app/api/mcp/public/route.ts` (POST `/api/mcp/public`) | `createPublicCityMcpServer()` in `lib/mcp/public-tools.ts` | the five city tools |
| Hire, OAuth 2.1 | `app/api/mcp/route.ts` (POST `/api/mcp`) | `createAgenticCityMcpServer()` in `lib/mcp/server.ts` | `my_team`, `get_agent_reputation`, `hire_agent`, `wallet_status`, plus the five city tools |

Both servers call `registerPublicCityTools()` from `lib/mcp/public-tools.ts`, so a city tool added
there shows up on both doors. Paths live in `lib/mcp/config.ts` (`MCP_PATH`, `PUBLIC_MCP_PATH`);
production wiring (receipts snapshot, origin) is `createPublicToolDeps()` in `lib/mcp/public-deps.ts`,
which stays free of wallet and OAuth code so the anonymous door never loads it.

File layout:

| File | What it holds |
| --- | --- |
| `lib/mcp/config.ts` | Paths (`MCP_PATH`, `PUBLIC_MCP_PATH`, `CONNECT_PATH`), scopes, TTLs, cap defaults, `publicOrigin()`, `hostedHiresPerDay()` |
| `lib/mcp/public-tools.ts` | The five city tools (`registerPublicCityTools()`), the public server, `CITY_INSTRUCTIONS` |
| `lib/mcp/public-deps.ts` | Production wiring of the city tools (no wallet, OAuth or payment imports) |
| `lib/mcp/server.ts` | The hire door's server: `my_team`, `get_agent_reputation`, `hire_agent`, `wallet_status`, plus the city tools; `guarded()` |
| `lib/mcp/deps.ts` | Production wiring of the hire door (`createMcpDeps()`) |
| `lib/mcp/hire.ts` | `hireOverMcp()` and `walletStatus()`: scopes, caps and approvals, model choice, then main's hire |
| `lib/mcp/roster.ts` | The team snapshot a grant keeps (`normalizeTeam()`, `rosterFor()`, `agentModel()`) |
| `lib/mcp/oauth.ts` | Clients, codes, tokens, grants; `authenticateAccessToken()`, `openGrantSeed()`, `openGrantOpenRouterKey()` |
| `lib/mcp/crypto.ts` | Custody envelope: per-grant data key wrapped with HKDF over the server secret and the raw token; `sealGrantSecret()` / `openGrantSecret()`; `sealPendingSecret()` / `openPendingSecret()` for a key waiting for a grant's next request |
| `lib/mcp/viewer.ts` | `readGrantViewer()`: the browser id and Google owner tag the grant routes check ownership with |
| `lib/mcp/approvals.ts` | Pending approvals for a hire over a cap |
| `lib/mcp/http.ts`, `lib/mcp/page-request.ts` | Response and CORS helpers; a Request built from a page's cookies |
| `app/api/mcp/oauth/*`, `app/.well-known/*` | OAuth endpoints (register, authorize, token, revoke) and discovery metadata |
| `app/api/mcp/grants`, `app/api/mcp/grants/[id]/openrouter`, `app/api/mcp/approvals` | Connected clients (list, disconnect, hand over OpenRouter) and approval decisions, for the browser |
| `app/mcp/authorize`, `app/mcp/approve`, `components/mcp/*` | Consent page and form, the over-cap approval page, the connected-clients panel |

Grant ownership: at consent the grant stores `owner` (`{ kind: "google" | "browser", tag }`), resolved
like the chat does (`resolveAgentOwner()`: the Google owner tag when signed in, else the approving
browser). Only the keyed tag is stored, never an email. `grant.uid` stays the approving browser: the
agents' wallet and the per-browser daily spend follow it. `grantOwner()` in `lib/mcp/oauth.ts`
returns the stored owner, or `browserOwner(grant.uid)` for grants approved before the field
existed; `createMcpDeps()` takes its owner tag from it (owner attestation and 8004 reputation). A
Google-owned grant is indexed under both `mcp:grantset:browser:<uid>` and
`mcp:grantset:google:<tag>`; `listGrants()`, `revokeGrant()` and `setPendingOpenRouterKey()` take
a `GrantViewer` (`{ uid, googleTag }`, built by `readGrantViewer()` in `lib/mcp/viewer.ts`) and
allow the approving browser or the grant's Google owner.

Redis keys of a grant (production may hold data from every version, so all of them stay readable):

| Key | Type | Notes |
| --- | --- | --- |
| `mcp:grant:<id>` | JSON string | The grant. Every write of an existing grant goes through `writeLiveGrant()` |
| `mcp:grant-revoked:<id>` | string | Tombstone, written before the grant is deleted (`eraseGrant()`); outlives any grant write, so a revocation sticks |
| `mcp:grantset:browser:<uid>`, `mcp:grantset:google:<tag>` | Redis set | Per-owner index (SADD is atomic, so concurrent exchanges never drop an id). Every token refresh SADDs the grant again (`relistGrant()`), so a set outlives every grant it lists |
| `mcp:grants:<uid>` | JSON array | Legacy index, the only one 54eb3b7 reads. Never deleted: read together with the browser's set, and kept as a mirror (`updateLegacyIndex()`: new grants appended, revoked and evicted ones removed) so a rollback to 54eb3b7 still lists and revokes every grant. Drop the mirror once no rollback target reads it. Do not SADD to it: WRONGTYPE |
| `mcp:grant-or-pending:<id>` | JSON string | An OpenRouter key handed over from `/connect`, waiting for the client's next request (7 days TTL) |

OpenRouter after consent: the data key that seals `grant.openrouter` opens only with a raw token,
which the browser never has. `POST /api/mcp/grants/<id>/openrouter` (strict same-origin, viewer
must own the grant, 409 without an OpenRouter cookie) stores the browser's key as
`mcp:grant-or-pending:<id>`, sealed with `sealPendingSecret()` (AES-256-GCM, HKDF over the server
secret with the grant id as domain separation, AAD `pending:openrouter:<id>`): the same at-rest
protection as the sealed cookie it came from. `authenticateAccessToken()` absorbs it with the
token's data key: seals it into `grant.openrouter` (replacing an older key), writes the grant via
`writeLiveGrant()` (a revoked grant never comes back) and deletes the pending record. A failure to
absorb never fails the request. `refreshTokens()` takes the pending key too: it reads the pending
record first and the grant second, right before its write, so a refresh that overlaps an absorb never
writes back a grant without the key. `eraseGrant()` deletes the pending record too, and a pending write
that lands after a tombstone deletes itself. `listGrants()` exposes `pendingOwnModel`, and `google`
(the viewer's own Google account owns it) apart from `otherAccount` (a Google account that is not the
viewer's: signed out, or another account on a shared browser); the panel
(`components/mcp/mcp-clients-panel.tsx`) shows "Usar mi OpenRouter" / "Cambiar OpenRouter" when
`GET /api/mcp/grants` reports `openrouterConnected`.

The hire path reuses main's modules rather than copies: `resolveTarget()` and `recordHireReceipt()`
from `lib/orchestration/handoff.ts`, `createBalanceCheckedHire()` from `lib/orchestration/deps.ts`
(it also attests a hosted-model task, and refuses it unpaid when it cannot be signed),
`SOLANA_HIRE_RAIL` and `payAgentTask()` from `lib/orchestration/wallet.ts`, the ledgers in
`lib/orchestration/budget.ts`, `hostedConnection()` from `lib/orchestration/hosted-model.ts` and
the owner attestation in `lib/orchestration/owner-attestation.ts`. `app/api/x402` never imports
`lib/mcp`.

A public city tool:

1. Register it in `registerPublicCityTools()` with a zod input shape (it is the JSON Schema clients
   see and the first validation, so give each check a readable message) and wrap the handler in
   `cityTool()`. Keep it read-only (`readOnlyHint: true`): it must not spend, write or read a
   person's data, because the public door has no sign-in.
2. Throw `McpToolError` for a refusal the caller can fix; it becomes a tool result with `isError`.
   Any other error becomes a generic `isError` answer without internals.
3. Mark sample data with `sample: true`; receipts are the only real data today.
4. Add it to `PUBLIC_TOOL_NAMES`, add a case to `lib/mcp/public-tools.test.ts` (an SDK client over
   `InMemoryTransport`), and update the tool lists in `app/api/mcp/public/route.test.ts`,
   `app/api/mcp/routes.test.ts`, `app/connect/page.tsx` and
   `claude-plugin/skills/agentic-city/SKILL.md`.

A hire-door tool (anything that pays or reads the person's agents or wallet) goes only in
`lib/mcp/server.ts`:

1. Register it in `createAgenticCityMcpServer()` with a zod input shape and annotations, and wrap
   the handler in `guarded()`, so an unexpected error says nothing was paid and shows no internals.
2. Check the grant's scopes first (`SCOPES.read`, `SCOPES.hire`) and answer a refusal with
   `failure()`. Accept only agent ids on the grant's roster (`rosterFor(grant.team)`).
3. Keep the logic in a module (`lib/mcp/hire.ts` or a new one) that takes `McpHireDeps`; anything
   that spends goes through `hireOverMcp()` (per-grant and per-browser daily caps, approvals, the
   hard ceiling, the hosted ceiling) and leaves a public `hire` receipt.
4. Test it in `lib/mcp/server.test.ts` (SDK client over `InMemoryTransport`) and the logic in its
   module's test; update the tool lists in `app/api/mcp/routes.test.ts`,
   `app/api/mcp/public/route.test.ts` (it must not appear there), `app/connect/page.tsx`,
   `lib/mcp/public-tools.ts` (the `front_door` connect section), the README MCP section,
   `claude-plugin/README.md` and `claude-plugin/skills/agentic-city/SKILL.md`.

`lib/auth/middleware.ts` lets every `/api/mcp*` route through without an API key: the hire door
and its OAuth endpoints share an `mcp:<ip>` bucket, and the public door (`isPublicMcpDoor`) skips
the middleware bucket and limits each IP itself (120 a minute, JSON-RPC 429 with CORS). Only
`/api/mcp` is an OAuth protected resource; the public door never answers 401.

Pages for people: `/connect` (`app/connect/page.tsx`) is the only one. It has the setup for both
doors and, in its `#contratar` section, the connected clients and the agents' wallet
(`components/mcp/connected-clients.tsx`). `/mcp` is a permanent redirect there; link to
`CONNECT_PATH` / `CONNECT_HIRE_SECTION_PATH` from `lib/mcp/config.ts`. The OAuth pages stay at
`/mcp/authorize` (consent) and `/mcp/approve` (a hire over the cap). `checkAuthorizeRequest`
never redirects: every error before consent is shown on the page, and the client's redirect URI
is used only by the POST after Approve or Deny.

The Claude plugin lives in `claude-plugin/` (its `.mcp.json` declares the public door) and its
marketplace in `.claude-plugin/marketplace.json`.

### Debugging

```bash
# View live logs
npx wrangler tail

# Check secrets
npx wrangler secret list
```

Enable debug routes with `DEBUG_ROUTES=true` and check `/debug/processes`.

## R2 Storage Notes

R2 is mounted via s3fs at `/data/moltbot`. Important gotchas:

- **rsync compatibility**: Use `rsync -r --no-times` instead of `rsync -a`. s3fs doesn't support setting timestamps, which causes rsync to fail with "Input/output error".

- **Mount checking**: Don't rely on `sandbox.mountBucket()` error messages to detect "already mounted" state. Instead, check `mount | grep s3fs` to verify the mount status.

- **Never delete R2 data**: The mount directory `/data/moltbot` IS the R2 bucket. Running `rm -rf /data/moltbot/*` will DELETE your backup data. Always check mount status before any destructive operations.

- **Process status**: The sandbox API's `proc.status` may not update immediately after a process completes. Instead of checking `proc.status === 'completed'`, verify success by checking for expected output (e.g., timestamp file exists after sync).
