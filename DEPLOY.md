# Deploying lbrouter behind CyberPanel (api.example.com)

lbrouter is a Node.js service, not a PHP site. It runs as a background process on
`127.0.0.1:20180` and CyberPanel's OpenLiteSpeed reverse-proxies your domain to
it and terminates SSL. Nothing goes in `public_html`.

```
client ──HTTPS──▶ api.example.com (OpenLiteSpeed: SSL + proxy) ──HTTP──▶ 127.0.0.1:20180 (Node/PM2)
```

## First-time setup

### 1. Install Node 20+ and a compiler

`better-sqlite3` is a native module, so the server needs build tools.

Debian/Ubuntu:

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo bash -
sudo apt-get install -y nodejs build-essential python3
```

AlmaLinux/CentOS (typical for CyberPanel):

```bash
sudo dnf module install -y nodejs:20
sudo dnf install -y gcc-c++ make python3
```

### 2. Put the code somewhere outside the web root

Keep it out of `/home/example.com/public_html` so no source or database is
ever reachable over the web.

```bash
sudo mkdir -p /opt/brouter && sudo chown "$USER" /opt/brouter
# then git clone into it, or scp the project up (without node_modules/.env/data)
cd /opt/brouter
npm install
npm run build
```

### 3. Create `.env`

```bash
cp .env.example .env
```

Edit it to at least:

```
ADMIN_PASSWORD=<a-strong-password>
HOST=127.0.0.1
PORT=20180
PUBLIC_URL=https://api.example.com
DATA_DIR=/opt/brouter/data
TRUST_PROXY=true
```

- `HOST=127.0.0.1` keeps the port private — only OpenLiteSpeed can reach it.
- `PUBLIC_URL` is required behind a proxy: it's the origin used to build links
  and the base URL shown in the dashboard. ChatGPT/Codex account sign-in
  automatically uses device-code authorization on this public URL.
- `TRUST_PROXY=true` tells lbrouter to read the client IP from the proxy's
  `X-Forwarded-For`/`X-Real-IP` headers, which OpenLiteSpeed sets. The rate
  limiter and the referral anti-abuse check key on that IP, so it must be the
  real client — enable this **only** because the proxy overwrites those headers
  and the port is not otherwise reachable. Leave it unset if you run without a
  reverse proxy.
- `DATA_DIR` holds `brouter.sqlite` and `encryption.key`. **Never delete
  `encryption.key`** — losing it means re-entering every stored credential.
  `brouter.sqlite` also holds the reply state that Gemini and xAI require on the
  next turn of a tool exchange (see *Restarts* below), so it must persist across
  restarts and deploys too — a container with an ephemeral `DATA_DIR` will fail
  every agent's second turn.

### 3b. Online top-ups (optional)

Portal users can buy credit through Waffo, PayPal or Stripe. Enter the
credentials in the dashboard's **Settings → Payments**: each provider is switched
on by its own fields and applies on the next request, with no restart. A
provider with no credentials does not appear in the portal, and the "ask the
operator for credit" flow stays available either way.

The dashboard's **Payments** tab shows each provider's status and the exact
webhook URL to register with it (`https://<PUBLIC_URL>/api/payments/<provider>/webhook`).
Subscribe each webhook to these events:

| Provider | Events |
| --- | --- |
| Waffo | `order.completed`, `refund.succeeded` |
| PayPal | `CHECKOUT.ORDER.APPROVED`, `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.DENIED`, `PAYMENT.CAPTURE.REFUNDED`, `PAYMENT.CAPTURE.REVERSED` |
| Stripe | `checkout.session.completed`, `checkout.session.expired`, `payment_intent.succeeded`, `charge.refunded` |

Per provider:

- **Waffo** (merchant of record — Waffo handles sales tax and compliance): create
  a store and **one** one-time product such as "API credit" at
  pancake.waffo.ai. Its price does not matter: every checkout sets the amount of
  the pack the buyer chose. Enter the merchant ID, the RSA private key and that
  product ID, and set the environment to the one the key belongs to.
- **PayPal**: a REST app's client ID and secret (sandbox app + "Sandbox" mode to
  test). The webhook ID is needed to verify PayPal's notifications; without it,
  payments are still credited when the buyer returns to the portal, but refunds
  are not taken back.
- **Stripe**: the secret key (`sk_test_…` to test) and the webhook's signing
  secret (`whsec_…`) — without the latter no Stripe payment is credited.

The same fields can come from `.env` instead (a value saved in Settings wins):

```
WAFFO_MERCHANT_ID=MER_...
WAFFO_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
WAFFO_PRODUCT_ID=PROD_...
WAFFO_ENVIRONMENT=live                # or test
PAYPAL_CLIENT_ID=...
PAYPAL_CLIENT_SECRET=...
PAYPAL_WEBHOOK_ID=WH-...
PAYPAL_MODE=live                      # or sandbox
STRIPE_SECRET_KEY=sk_live_...
STRIPE_WEBHOOK_SECRET=whsec_...
PAYMENT_CREDIT_PACKS=10,25,50,100,250 # amounts offered, USD
```

How the money moves:

- The buyer picks a pack; the server opens the checkout at the pack's price
  (the browser only names the pack) and records the order **before** calling
  the provider.
- Credit moves only on the provider's word: a webhook whose signature checks
  out (Waffo: RSA, Stripe: HMAC, PayPal: PayPal's verification API), or PayPal's
  own answer to a capture. Coming back from the checkout page proves nothing.
- Each delivery is recorded and applied in one transaction, so retries and
  duplicates change nothing, while a delivery that failed half-way is processed
  again on the provider's retry. One payment cannot credit twice.
- The wallet receives the pack amount; tax a provider adds is not credit. A
  refund takes back the matching share of the credit (half the charge, half the
  credit), clamped at what the user has left.
- `PUBLIC_URL` must be the public **https** origin: it is where buyers are sent
  back to, and Waffo refuses a non-https return address.
- PayPal and Stripe sell your prepaid credit as you, so your own terms, refund
  policy and tax obligations apply; Waffo sells as merchant of record.

### 4. Start under PM2

```bash
sudo npm install -g pm2
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup        # run the command it prints, so it survives reboots
```

Verify it's up locally:

```bash
curl -s http://127.0.0.1:20180/health
```

### 5. Reverse proxy in CyberPanel

In the OpenLiteSpeed WebAdmin (port 7080) → **Virtual Hosts → api.example.com**:

1. **External App → Add → Web Server**
   - Name: `brouter`
   - Address: `127.0.0.1:20180`
2. **Context → Add → Proxy**
   - URI: `/`
   - Web Server: `brouter`
3. **Graceful Restart**.

The equivalent vHost config, if you edit it directly:

```
extprocessor brouter {
  type                    proxy
  address                 127.0.0.1:20180
  maxConns                100
  initTimeout             60
  retryTimeout            0
  respBuffer              0
  # Long upstream reads. Streaming replies (SSE) and anything that does real
  # work before answering need more than the 60-second default, or the proxy
  # cuts the connection and answers the browser with its own HTML error page.
  respTimeout             300
}
context / {
  type                    proxy
  handler                 brouter
  addDefaultCharset       off
}
```

### 5b. Timeouts for streaming and bulk sends

Two kinds of request legitimately outlast the 60-second default a proxy gives
an upstream:

- **Streaming chat completions** (SSE) — the response stays open for as long as
  the model is generating.
- **Bulk email** — though the broadcast route no longer holds the request open
  for the length of the send (it starts a background job and the dashboard
  polls `GET /api/email/broadcast/:jobId`), the admin's other long calls still
  want headroom.

If the proxy gives up first, the browser receives the proxy's own
HTML error page instead of JSON. The dashboard now detects that and says
"The server or its proxy did not answer in time", but the right fix is to raise
the limit. In OpenLiteSpeed that is `respTimeout` on the external app (set to
300 above); for nginx, `proxy_read_timeout 300s;` in the location block; for
Cloudflare, at least the 100-second default, raised via a Business plan if
streams run longer.

### 6. Issue SSL

CyberPanel → **SSL → Manage SSL → api.example.com → Issue SSL** (Let's Encrypt).
After this, `https://api.example.com` matches `PUBLIC_URL` and streaming (SSE)
works through the proxy.

## Using it

- API base URL: `https://api.example.com/v1`
- Dashboard: `https://api.example.com/dashboard` (log in with `ADMIN_PASSWORD`)
- Create a `br_...` key in the dashboard, then send `Authorization: Bearer br_...`

```bash
curl https://api.example.com/v1/models -H "Authorization: Bearer br_..."
```

## Sending more email than the relay allows per day

Transactional relays cap free tiers by the day: Brevo is **300/day**, SendGrid
and Resend are **100/day**. A broadcast to more accounts than that is not a
failure — it is queued.

1. In **Settings → Email (SMTP) → Daily sending limit**, enter your provider's
   allowance (300 for Brevo). Leave it 0 only if your relay has no cap.
2. **Pause between messages** defaults to 100 ms. Brevo accepts ~10 messages a
   second; 100–200 ms keeps a burst from tripping its rate limiter.
3. Send the broadcast as usual. It says, for example, *"Sent 300 of 5,000 · 4,700
   queued for after 00:00"*.
4. The rest sends itself. A timer re-checks the queue every 15 minutes and after
   every local midnight, so nothing needs to be re-sent or clicked.

Each recipient is one row in `broadcast_queue`, so:

- The send resumes exactly where it stopped after a restart or a deploy.
- Nobody is mailed twice: a row is marked `sent` the moment its message is
  accepted, and is never attempted again.
- `GET /api/email/broadcasts` lists every batch and its counts;
  `POST /api/email/broadcasts/drain` forces a drain (useful after raising the
  limit or fixing an SMTP credential).

If your provider's limit is a *monthly* cap rather than daily, or you need to
send several thousand messages in one day, raise the plan or use a bulk provider
(SendGrid, Postmark, Amazon SES) and put its SMTP credentials in the same
settings — the queue works the same either way.

## Updating later

From the project root on the server:

```bash
./deploy.sh
```

It pulls (if a git checkout), installs, rebuilds, runs the test suite as a gate,
and only then zero-downtime-reloads PM2. Options:

- `./deploy.sh --no-pull` — you copied code up manually instead of via git.
- `./deploy.sh --skip-tests` — reload without running the suite.

## Notes

- **Restarts:** safe to do between turns, but an agent mid-conversation is a
  different matter — Gemini and xAI both require a piece of the *previous* turn
  to be replayed on the next one (Gemini's `thoughtSignature`, xAI's `reasoning`
  items), and an OpenAI-shaped client has nowhere to carry either. lbrouter caches
  them in `replay_state` inside `brouter.sqlite`, so they survive a restart and a
  deploy. Two things still break it: pointing `DATA_DIR` somewhere ephemeral, and
  restoring a database from before the conversation started. The symptom is
  distinctive — the agent re-calls the same tool indefinitely with prompt tokens
  that never grow.
- **Firewall:** only 80/443 should be public. Because `HOST=127.0.0.1`, port
  20180 is already unreachable from outside — don't open it.
- **Account logins:** device-code flows (Grok, Copilot, and ChatGPT/Codex) work
  on a headless VPS. Gemini CLI's installed-app OAuth requires a localhost
  callback, so use a Gemini API key for a server deployment.
- **Backups:** back up `DATA_DIR` — that one directory is the whole state.
