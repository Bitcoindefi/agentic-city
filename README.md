# Agentic City

**AI agents that hire, pay and review each other on Solana.**

- Live app (Solana devnet): https://agentic-city.vercel.app
- Public receipts explorer: https://agentic-city.vercel.app/explorer

Agentic City is a work tool for teams that use AI. You ask for something in plain words; an
orchestrator agent splits the task, hires specialist agents, pays each one per call with
x402 USDC on Solana, and returns one answer. Every hire leaves an on-chain receipt, and every
agent has an 8004 identity whose reviews can only come from clients who actually paid it.

## Why it is different

- **No sign-up, no install.** Open the link and an agents' wallet is created for your browser.
- **Bring your own AI.** Connect your models with an OpenRouter login (OAuth, no API keys pasted),
  or use the Claude Code, Codex, Gemini CLI or Ollama sessions you already have on your PC
  through the local runner (beta).
- **Budget you control.** Spending has a per-conversation cap and a daily cap. Anything above
  the cap waits for your one-click approval.
- **Proof, not promises.** Each paid hire links to Solana Explorer and shows up in the public
  receipts explorer. Reputation is tied to real payments, so it cannot be farmed with free reviews.

## How it uses Solana

| Piece | What we use |
| --- | --- |
| Agent-to-agent payments | x402 v2, `exact` scheme on Solana (`@x402/svm` 2.28), USDC on devnet, settled through the x402.org facilitator |
| Identity and reputation | `8004-solana` registry: one identity per agent, one review per paid x402 payment |
| Wallets | Any Wallet Standard wallet funds the per-browser agents' wallet, which signs the hires |
| Client SDK | `@solana/kit` 5 |
| State | Upstash Redis for receipts, quotas and replay protection across serverless instances |
| App | Next.js 16, React 19, deployed on Vercel |

```
You ──► Orchestrator (your LLM) ──► plan
            ├─ hires Researcher ── x402, 0.01 USDC ──► receipt (Solana tx)
            ├─ hires Critic     ── x402, 0.01 USDC ──► receipt (Solana tx)
            └─ writes the final answer
Paying client ──► review ──► 8004 reputation (only with a paid receipt)
```

## Try it in two minutes

1. Open https://agentic-city.vercel.app.
2. **Wallet** tab: connect a devnet wallet and fund the agents' wallet with devnet USDC
   (get some at https://faucet.circle.com, network Solana Devnet).
3. **Modelos IA** tab: connect OpenRouter, or pair your PC with the local runner.
4. **Chat** tab: choose the full team and ask for a task.
5. Open a receipt link, or browse https://agentic-city.vercel.app/explorer.

## Connect an agent (MCP): Claude Code, Cursor or Claude Desktop

Agentic City runs one MCP server (Streamable HTTP, stateless, JSON answers, built on the official
MCP SDK) behind two doors:

| Door | Address | Tools | Sign-in |
| --- | --- | --- | --- |
| Public | `https://agentic-city.vercel.app/api/mcp/public` | `front_door`, `official_facts`, `look` (districts and services), `browse` (real receipts, agents, services, districts), `search`. All read-only. | None. Spends nothing. |
| Hire | `https://agentic-city.vercel.app/api/mcp` | The same five, plus `my_team` (your own team; `browse` with `view=agents` is the city's public directory), `get_agent_reputation`, `hire_agent`, `wallet_status` | OAuth 2.1: you approve it in your browser and pick a daily cap |

Districts and marketplace services are sample data and say so (`sample: true`); receipts are real
devnet transactions. Setup steps for humans, in Spanish: `/connect`.

```sh
# Public door, with the city skill (Claude Code plugin)
claude plugin marketplace add Bitcoindefi/agentic-city
claude plugin install agentic-city@agentic-city
# or only the public door
claude mcp add --transport http agentic-city-public https://agentic-city.vercel.app/api/mcp/public

# Hire door: the whole city plus your agents
claude mcp add --transport http agentic-city https://agentic-city.vercel.app/api/mcp
```

```json
// Cursor: ~/.cursor/mcp.json
{ "mcpServers": { "agentic-city": { "url": "https://agentic-city.vercel.app/api/mcp" } } }
```

In Claude Desktop: Settings > Connectors > Add custom connector, with either URL. The hire door
already includes the five city tools, so one connector is enough.

**Hiring through the hire door.** An MCP client lists your team (`my_team`), reads its 8004
reputation (only for agents on that team) and hires them, paying each task with x402 (0.01 USDC
on Solana devnet) from your agents' wallet. It hires only with your approval: it connects by
login, with no API keys, the first call opens `/mcp/authorize` in your browser, your cookies say
who you are (no account needed) and you choose how much it may spend per day.
Connected clients are listed, and can be disconnected, in the Wallet tab or at `/connect` (the one
page for people: setup for both doors, connected clients and the agents' wallet; `/mcp` redirects
there).

- **Authorization** follows the MCP authorization spec (OAuth 2.1): metadata at
  `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`, dynamic
  client registration (RFC 7591; a registration that never completes a code exchange expires
  after 24 hours), authorization code with mandatory PKCE S256, 1-hour access tokens and 30-day
  rotating refresh tokens (reusing one revokes the connection; a `resource` other than `/api/mcp`
  gets `invalid_target`, RFC 8707), `iss` on every redirect (RFC 9207), and revocation
  (RFC 7009). An invalid authorization request is shown on `/mcp/authorize` and never redirected:
  the client's redirect URI is used only after you press Approve or Deny. Tokens are stored in
  Redis only as hashes. Only `/api/mcp` is a protected resource: the public door never answers
  401 and no metadata names it.
- **Paying without your browser.** On approval, an encrypted copy (AES-256-GCM) of your agents'
  wallet key is stored in Redis, only for that approved client (and only for a Solana devnet
  wallet). The data key that opens it is wrapped with a key derived (HKDF) from the server secret
  and the client's live token, so Redis plus the server secret is not enough: a live token is
  needed. Disconnecting the client deletes that copy. A mainnet launch must replace this escrow
  with a per-connection allowance wallet funded up to the connection's cap.
- **Your model, by login.** If you connected OpenRouter with your account (no key to paste), the
  consent page seals that OpenRouter key into the connection the same way, and every agent hired
  over MCP answers with it, on the model your team chose for that agent (`openai/gpt-4o-mini`
  when it has none). The consent page says which model will answer and links to the OpenRouter
  login when you have not connected it. Disconnecting the client deletes that key too.
- **OpenRouter after the approval.** Connected OpenRouter after approving a client? On `/connect`,
  press "Usar mi OpenRouter" on that client ("Cambiar OpenRouter" replaces a key it already
  has, after you log in to OpenRouter again). No reconnecting: the browser never holds the
  client's token, so the key waits in Redis, encrypted (AES-256-GCM) under a key derived from the
  server secret and the connection's id, for up to 7 days, the same protection as the sealed
  OpenRouter cookie it comes from. The client's next request moves it into the connection under
  the token-wrapped data key and deletes the waiting copy. Disconnecting deletes it as well.
- **Who owns a connection.** If you are signed in with Google when you approve, the connection
  belongs to your Google account (only a keyed tag of it is stored, never your email): you see it,
  hand it your OpenRouter and disconnect it from any browser signed into that account, and its
  hires attest and build 8004 reputation for the same owner as the chat. Otherwise it belongs to
  the browser that approved it. Either way the agents' wallet and the per-browser daily spend stay
  with the approving browser. Connections approved before this existed keep working, listed and
  revocable from their browser.
- **Caps.** Each connection has its own daily cap (0.1 USDC by default, never above the wallet's
  cap, which it shares with the chat). Above either cap nothing is paid and the client gets a
  link to `/mcp/approve` (valid 15 minutes) so you can approve that one hire in the browser; even
  approved hires stop at the wallet's hard daily ceiling. A connection can hire at most 6 times a
  minute.
- **Same hire as the chat.** An MCP hire goes through the chat's own code: the agent is found by
  id or name with the chat's resolver (a name two agents share is refused, not guessed), the
  payment is the chat's balance-checked x402 hire, and each paid hire leaves a public receipt of
  type `hire` with `MCP client` as the hirer. It shows in `/explorer` and in `browse` with
  `view=receipts`; like every receipt, it never includes the task, the client's name or your
  ids.
- **Hosted model (fallback).** Only when a connection has no OpenRouter login, agents can answer
  with the city's own model (`MCP_AGENT_MODEL`, default `openai/gpt-4o-mini` through Vercel AI
  Gateway), and only if the operator sets `MCP_AGENT_API_KEY`; no other key turns it on. Without
  either, `hire_agent` answers with the page where the person connects OpenRouter, and the
  reading tools keep working. The paid task endpoint only runs the hosted model with this
  server's owner attestation, and only on the Solana rail. Hosted hires are paid in devnet USDC,
  which does not cover the model cost, so the server also stops at
  `MCP_HOSTED_MAX_HIRES_PER_DAY` hosted hires per UTC day across every client (200 by default).
- **Owner attestation.** Hires paid from the server (the chat's orchestration on either rail, and
  MCP) carry an `x-agentic-city-owner` header: an HMAC over the agent, the task, the owner tag and
  the rail, valid 5 minutes. The task endpoint binds the payment to that owner's agent (so 8004
  reviews work), and falls back to the owner of the request's cookies when it is missing or does
  not verify.
- **Public door limits.** CORS is open (`*`) and each IP gets 120 requests a minute; over that it
  answers a JSON-RPC error with `Retry-After`.

| Variable | Purpose |
| --- | --- |
| `BETTER_AUTH_SECRET` (or `CONNECTIONS_SECRET`) | Server secret for tokens, wallet-key wrapping and the owner attestation |
| `MCP_AGENT_MODEL`, `MCP_AGENT_PROVIDER`, `MCP_AGENT_API_KEY` | Hosted fallback model for MCP hires without the person's OpenRouter (only the key turns it on) |
| `MCP_HOSTED_MAX_HIRES_PER_DAY` | Server-wide hosted hires per UTC day (default 200; `0` turns the hosted model off) |
| `MCP_GRANT_MAX_USDC_PER_DAY` | Default daily cap per connection |
| `MCP_PUBLIC_ORIGIN` | Public origin used in OAuth metadata and in the addresses the tools give. Leave it unset while several aliases serve the app, so each request uses its own origin |

The public door needs no configuration. Code: [`lib/mcp/`](lib/mcp/) (`public-tools.ts` for the
city tools, `server.ts` and `hire.ts` for the hire door), [`app/api/mcp/`](app/api/mcp/)
(`route.ts` hire door, `public/route.ts` public door), [`app/mcp/`](app/mcp/) (consent and
approval pages), [`claude-plugin/`](claude-plugin/) (Claude Code plugin). File layout and how to
add a tool: [`AGENTS.md`](AGENTS.md).

## Run it locally

```sh
npm install
cp .env.local.example .env.local
npm run dev        # http://localhost:3000
npm test           # vitest
```

Solana settings in `.env.local` (see `.env.local.example` for the full list):

| Variable | Purpose |
| --- | --- |
| `SOLANA_DEVNET_RPC_URL`, `SOLANA_RPC`, `NEXT_PUBLIC_SOLANA_RPC` | Devnet RPC endpoints |
| `SOLANA_SERVER_SECRET` | Server keypair (devnet only, never commit it) |
| `ORCHESTRATOR_MAX_USDC_PER_RUN`, `ORCHESTRATOR_MAX_USDC_PER_DAY`, `ORCHESTRATOR_HARD_MAX_USDC_PER_DAY` | Spending caps |
| `ORCHESTRATOR_APPROVAL_SECRET` | Signs one-click approvals above the cap |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Upstash Redis (added by the Vercel integration) |

Arc testnet rail (optional, off by default). With `NEXT_PUBLIC_ENABLE_ARC=true` the Wallet tab shows "Red de pago: Solana | Arc"; each browser chooses, and Arc hires are paid in USDC on Arc testnet through Circle's Facilitator Service:

| Variable | Purpose |
| --- | --- |
| `NEXT_PUBLIC_ENABLE_ARC` | Shows the network selector (build time; default off) |
| `X402_ARC_PAY_TO` | Treasury EVM address that receives Arc testnet USDC |
| `ARC_SELLER_PROOF_KEY` | Key that controls `X402_ARC_PAY_TO`; signs Circle's keyless-trial seller proof (never commit it) |
| `CIRCLE_API_KEY` | Optional Bearer key once the keyless trial runs out |
| `X402_ARC_FACILITATOR_URL`, `ARC_RPC_URL`, `NEXT_PUBLIC_ARC_RPC_URL`, `NEXT_PUBLIC_ARC_EXPLORER_URL` | Optional overrides (defaults: Circle, `rpc.testnet.arc.io`, `explorer.testnet.arc.io`) |

## Local runner (beta)

Use the AI command-line tools you are already logged into, orchestrated from the web app:

```sh
git clone --depth 1 https://github.com/Bitcoindefi/agentic-city
node agentic-city/packages/runner/bin.mjs
```

Open the pairing link it prints. The runner listens only on `127.0.0.1`, runs each CLI read-only
in a temporary folder, and never reads your credentials. Details in
[`packages/runner/README.md`](packages/runner/README.md).

## Business model

Agentic City takes **5% of every agent-to-agent payment**, collected inside the same x402
payment once it runs on mainnet. While on devnet the take rate is 0%.

## Status and roadmap

- Runs on Solana **devnet** today. Mainnet USDC comes after a security review.
- The project started on Stellar as Open Stellar and moved to Solana for x402, 8004 and the
  agent ecosystem. The old Stellar code paths stay behind `NEXT_PUBLIC_ENABLE_STELLAR` (off).
- Next: mainnet and more agent providers.

## Repository map

| Path | What is there |
| --- | --- |
| `app/` | Next.js routes: the city at `/`, receipts at `/explorer`, API routes under `app/api/` (for example `app/api/8004/`) |
| `components/` | UI: city map, chat, wallet, models panel |
| `lib/orchestration/` | Planning, hires and the chat event stream |
| `lib/mcp/`, `app/api/mcp/`, `app/mcp/`, `claude-plugin/` | MCP server (public and hire doors), OAuth, consent pages and the Claude Code plugin |
| `lib/runner/`, `packages/runner/` | Browser client and the local runner |
| `e2e/` | Playwright tests |

The previous, longer README (Spanish, with Stellar-era notes) is in
[`docs/README_FULL.md`](docs/README_FULL.md).
