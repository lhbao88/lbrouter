# brouter

Lightweight AI model router with fallback, round-robin, and fusion strategies.

## Features

- **Multiple providers** — OpenAI, Anthropic, Gemini, OpenRouter, Groq, DeepSeek, GLM, Claude Code, Copilot, Codex
- **Load balancing** — Fallback (sequential), Round-robin (rotate), Fusion (parallel + judge)
- **Outbound proxy** — Assign HTTP/HTTPS/SOCKS5 proxies per connection with round-robin/random rotation
- **OAuth flows** — Authorization code (PKCE) and device code for subscription services
- **Format translation** — OpenAI ↔ Claude ↔ Gemini via canonical hub format
- **Credential encryption** — AES-256-GCM for stored credentials
- **Zero dependencies dashboard** — Single-page vanilla JS UI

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
client (OpenAI/Claude/Gemini format)
  ↓
/v1/chat/completions  /v1/messages  /v1beta/...
  ↓
translate → canonical format (hub)
  ↓
strategy (fallback | round-robin | fusion)
  ↓
connection pool (pick healthy account + proxy)
  ↓
executor (build URL, headers, transform)
  ↓
proxyFetch (undici ProxyAgent | socks)
  ↓
upstream provider
```

## Environment Variables

See [.env.example](.env.example) for all options.

Required:
- `ADMIN_PASSWORD` — Dashboard login password (no default, must set)

Optional:
- `ENCRYPTION_KEY` — 32-byte hex for credential encryption (auto-generated if not set)
- `DATA_DIR` — SQLite database location (default: `~/.brouter`)
- `HOST` — Bind address (default: `127.0.0.1`)
- `PORT` — Listen port (default: `20180`)
- `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` — Fallback proxy when connection has no assigned proxy

## Security

- Binds to `127.0.0.1` by default (localhost only)
- API keys required for all `/v1` endpoints
- Admin password required for dashboard
- Credentials encrypted at rest with AES-256-GCM
- Proxy `strictProxy` defaults to `true` (fail hard if proxy unavailable, no silent IP leak)

## Development

```bash
npm run dev     # Watch mode with tsx
npm run build   # Compile TypeScript
npm test        # Run vitest
```

## License

MIT
