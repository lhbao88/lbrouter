# brouter

Lightweight AI model router with fallback, round-robin, weighted, and fusion
strategies.

## Features

- **Many providers** — OpenAI, Anthropic, Google Gemini, Gemini CLI, OpenRouter,
  Groq, DeepSeek, GLM (智谱AI), Z.AI (GLM), xAI Grok, Grok Build, Qwen, Claude
  Code, GitHub Copilot, OpenAI Codex, plus generic OpenAI-compatible,
  Anthropic-compatible and OpenAI Responses-compatible endpoints
- **Load balancing** — Fallback (sequential), Round-robin (rotate), Weighted
  (traffic split by weight), Cheapest (least-expensive healthy model first,
  climbing a per-member cost ladder on failure), Fusion (parallel panel + judge)
- **Combo health** — Every combo tracks its own end-to-end success rate, latency
  and a recent-activity sparkline, so the dashboard shows at a glance whether a
  combo is healthy, degraded, or failing
- **Account load balancing** — A `balanceMode` setting picks how several accounts
  of one provider share traffic (per-account priority and weight, or plain
  round-robin), applied to combos and prefixed endpoints alike
- **Outbound proxy** — Assign HTTP/HTTPS/SOCKS5 proxies per connection with
  round-robin/random rotation. A proxy's Test probes both its egress IP and the
  upstream hosts its connections actually use, so "Working" means real traffic
  can get through; one connect timeout is retried once, and the budget is the
  `proxyConnectTimeoutMs` setting rather than undici's fixed 10 s
- **OAuth flows** — Authorization code (PKCE) and device code for subscription
  services
- **Client API compatibility** — OpenAI Chat Completions
  (`POST /v1/chat/completions`), OpenAI Responses (`POST /v1/responses`) and
  Anthropic Messages (`POST /v1/messages`), with request, response, tool, image,
  and SSE translation
- **Prompt-cache accounting** — Cache read/write tokens are parsed from every
  provider that reports them and shown apart from fresh tokens in the Usage tab,
  so the saving from a cache hit is visible
- **Credential encryption** — AES-256-GCM for stored credentials
- **Durable reply state** — Gemini thought signatures and xAI reasoning items are
  cached in the database, so a tool exchange survives a server restart instead of
  failing on its second turn
- **User portal** — A self-service portal at `/app` where end users register
  (email/password, Google, or GitHub), create their own API keys, attach
  admin-published model combos (free or paid), and watch a credit wallet metered
  in USD. Admins publish combos, set per-token prices, manage users, and top up
  credit from new **Catalog** and **Users** tabs on the dashboard
- **Zero-dependency dashboard** — Single-page vanilla JS UI

## User portal

The portal turns brouter into a multi-tenant API backend. It is entirely
additive — leave it unconfigured and brouter runs exactly as before, admin-only.

- **Accounts** — Users sign up at `/app` with email/password, Google, or GitHub.
  Auth is built on Node builtins only: `scrypt` password hashing and HMAC-signed
  session tokens, with hand-rolled OAuth reusing the existing PKCE helpers.
- **Model catalog** — An admin publishes a combo to the storefront and marks it
  free or paid, with input/output prices per million tokens. Users attach
  published combos to their own keys and call them as `@name`.
- **Credit wallet** — Paid usage is metered per token and drawn down from a
  per-user credit balance (micro-USD integer math). Every balance change is
  recorded in a `credit_transactions` ledger, and a request on an empty wallet is
  refused with `402`. Top-ups are done by the admin in phase 1; the ledger + wallet
  schema are structured so a payment gateway (Stripe, etc.) can post top-ups later
  without any schema change.
- **Email flows** — A builtin SMTP client (no mail dependency) sends signup
  verification codes, password-reset links, and top-up notifications. Optional
  email verification for new accounts, forgot/reset password, and an in-portal
  change-password screen. SMTP is configured from the admin Settings dialog with a
  one-click "send test email".
- **Top-up requests** — Users request credit from the Wallet tab; the operator
  approves or rejects from a **Requests** queue on the dashboard, which credits the
  wallet through the same ledger and emails the user the outcome.
- **Gift codes** — The operator mints a code from the **Gift codes** tab that
  grants either wallet credit (spendable on any paid model, through the ordinary
  ledger) or a block of extra free-model tokens (which raises that account's free
  allowance). Users redeem it from the **Gift codes** tab in the portal; a code can
  be capped to N redemptions, given an expiry, and switched off without losing its
  redemption history. Each account redeems a given code at most once.
- **Config** — See `.env.example`: `SIGNUP_GRANT_USD`, optional
  `PORTAL_JWT_SECRET`, and `GOOGLE_/GITHUB_CLIENT_ID/SECRET`. Social buttons hide
  automatically when a provider is not configured. Redirect URIs are
  `<PUBLIC_URL>/api/portal/oauth/{google,github}/callback`.

## Activepieces Cloud

In the dashboard, choose **Sign in with an account → Activepieces**, then enter
your Activepieces email and password. brouter stores the session token encrypted;
it does not save your password. Use **Re-sign in** when the session expires
(this login has no automatic refresh grant).

Use `activepieces/fast`, `activepieces/smart`, or `activepieces/premium` as the
model, or add these choices to a combo. **Scan models** reads the account's
current credit tiers. The underlying models are selected by Activepieces and
can change. Both ordinary and streaming clients are supported; SSE output is
buffered until the upstream chat finishes.

This is Activepieces agent chat, charged against its chat credits. Every request
creates a conversation in your Activepieces account and sends the text history
as a transcript. Caller tools, images/files and structured-output requests are
rejected. Generation settings such as `max_tokens` and `temperature` are not
forwarded; token usage is omitted because this chat API does not report it.
Activepieces retains its own agent instructions and tools, so this surface has
different behavior from a direct model API. Failed or timed-out work is cancelled
on a best-effort basis and may already have consumed credits.

## Quick Start

```bash
# Install dependencies
npm install

# Set admin password
cp .env.example .env
# Edit .env and set ADMIN_PASSWORD

# Start development server
npm run dev

# Open dashboard
open http://127.0.0.1:20180
```

## Architecture

```
client (OpenAI / Anthropic format)
  ↓
/v1/chat/completions   /v1/responses   /v1/messages   /v1/models
  ↓
translate → canonical format (hub)
  ↓
strategy (fallback | round-robin | weighted | cheapest | fusion)
  ↓
connection pool (pick healthy account + proxy)
  ↓
executor (build URL, headers, transform)
  ↓
proxyFetch (undici ProxyAgent | socks)
  ↓
upstream provider
```

## Addressing models

A client's `model` field is one of:

- `alias/model-id` — a specific provider model, e.g. `oai/gpt-4o-mini`,
  `groq/llama-3.3-70b-versatile`. Self-hosted endpoints use the prefix assigned
  to the connection instead of the registry alias. Three compatible endpoint
  types are available in **Add connection**: OpenAI Chat Completions
  (`custom`), Anthropic Messages (`custom-anthropic`) and OpenAI Responses
  (`custom-responses`) — pick the wire format the server implements; brouter
  appends `/chat/completions`, `/messages` or `/responses` respectively.
- `combo-name` — a combo, routed by its strategy across every healthy account of
  the models it bundles. `GET /v1/models` lists it in this bare form; the `@`
  prefix is optional and only ever an alternative address. A combo name wins
  over a provider model of the same id because it was created here on purpose.

## Connect coding and agent apps

The public [client connection guide](/docs) covers Codex, Claude Code, OpenCode, ZCode, DeepSeek Harness, Hermes Agent, Minis, WorkBuddy, Cursor, pi/omp, Qoder, Kilo, Cline, Roo Code, Trae, GitHub Copilot, and Grok CLI. It maps each app to the OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages endpoint that brouter actually serves, and marks app-specific configuration as conditional where a custom endpoint is required.

This is wire-protocol compatibility, not vendor-account emulation. Brouter does not impersonate a vendor OAuth login, subscription entitlement, proprietary transport, or first-party identity. An app must expose an official custom endpoint setting to use brouter as its backend.

## Anthropic-compatible clients

Point an Anthropic SDK or Claude Code-compatible client at brouter's base URL
and use a brouter API key as `x-api-key`:

```ts
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
  apiKey: "br_...",
  baseURL: "http://127.0.0.1:20180",
});

const message = await client.messages.create({
  model: "openai/gpt-4o-mini", // or @your-combo
  max_tokens: 512,
  messages: [{ role: "user", content: "Hello" }],
});
```

`stream: true` returns native Anthropic Messages SSE events. The router accepts
both `x-api-key` and `Authorization: Bearer …`; `anthropic-version` is accepted
and echoed for SDK compatibility.

## Environment Variables

See [.env.example](.env.example) for all options.

Required:
- `ADMIN_PASSWORD` — Dashboard login password (no default, must set)

Optional:
- `ENCRYPTION_KEY` — 32-byte hex for credential encryption (auto-generated if not set)
- `DATA_DIR` — SQLite database location (default: `~/.brouter`)
- `HOST` — Bind address (default: `127.0.0.1`)
- `PORT` — Listen port (default: `20180`)
- `PUBLIC_URL` — Public HTTPS origin when deployed behind a reverse proxy; used
  for dashboard links and to fall back to device-code sign-in when a localhost
  redirect is unreachable
- `LOG_LEVEL` — `debug`, `info`, `warn`, `error` (default: `info`)
- `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` — Fallback proxy when a connection has
  no assigned proxy

## Security

- Binds to `127.0.0.1` by default (localhost only)
- API keys required for all `/v1` endpoints
- Admin password required for the dashboard and `/api` routes
  (`Authorization: Bearer <ADMIN_PASSWORD>`)
- Credentials encrypted at rest with AES-256-GCM
- Proxy `strictProxy` defaults to `true` (fail hard if proxy unavailable, no
  silent IP leak)

## Development

### Prompt cache tuning

The dashboard's General settings include:

- `promptCacheAuto` (default `true`): add Anthropic cache breakpoints when the
  client supplies none. Long tool turns also mark the previous user boundary
  to keep an earlier cache write reachable. At most four breakpoints are added.
- `promptCacheFirstTurn` (default `false`): cache stable system/tool prefixes
  from the first request. Enable for repeated agent sessions; one-shot requests
  may otherwise pay a cache-write premium without a later read.
- `cacheAffinityTtlSeconds` (default `300`): prefer the last successful account
  for this long. This controls routing only, not the upstream cache lifetime.
- `cacheAffinityMaxEntries` (default `4096`): bound the in-memory conversation/model
  table. Oldest successful turns are evicted when full; a restart clears it.

Affinity respects a client-supplied `prompt_cache_key`, otherwise derives a key
from system/developer instructions and the first user turn. Routing scopes
separate client API keys, combos, providers, models and gateway addresses.
Mixed-model combos retain their model sequence while preferring warm accounts
within each model. Unhealthy accounts still follow the usual fallback rules.
Codex and Grok CLI use the same prefix identity logic for generated cache keys.

Compare cache-read tokens as a share of all input tokens, cache-write volume,
and actual billed cost on the same workload before and after tuning. A route
preference cannot guarantee an upstream cache hit.

```bash
npm run dev        # Watch mode with tsx
npm run build      # Compile TypeScript
npm run typecheck  # Type-check src and scripts without emitting
npm test           # Run the verification suite
```

## License

MIT
