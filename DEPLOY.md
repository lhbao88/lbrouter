# Deploying brouter behind CyberPanel (api.trolygv.com)

brouter is a Node.js service, not a PHP site. It runs as a background process on
`127.0.0.1:20180` and CyberPanel's OpenLiteSpeed reverse-proxies your domain to
it and terminates SSL. Nothing goes in `public_html`.

```
client ──HTTPS──▶ api.trolygv.com (OpenLiteSpeed: SSL + proxy) ──HTTP──▶ 127.0.0.1:20180 (Node/PM2)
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

Keep it out of `/home/api.trolygv.com/public_html` so no source or database is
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
PUBLIC_URL=https://api.trolygv.com
DATA_DIR=/opt/brouter/data
```

- `HOST=127.0.0.1` keeps the port private — only OpenLiteSpeed can reach it.
- `PUBLIC_URL` is required behind a proxy: it's the origin used to build links
  and the base URL shown in the dashboard. Gemini CLI and ChatGPT/Codex account
  sign-ins automatically use device-code authorization on this public URL,
  avoiding their localhost-only OAuth redirects.
- `DATA_DIR` holds `brouter.sqlite` and `encryption.key`. **Never delete
  `encryption.key`** — losing it means re-entering every stored credential.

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

In the OpenLiteSpeed WebAdmin (port 7080) → **Virtual Hosts → api.trolygv.com**:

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
}
context / {
  type                    proxy
  handler                 brouter
  addDefaultCharset       off
}
```

### 6. Issue SSL

CyberPanel → **SSL → Manage SSL → api.trolygv.com → Issue SSL** (Let's Encrypt).
After this, `https://api.trolygv.com` matches `PUBLIC_URL` and streaming (SSE)
works through the proxy.

## Using it

- API base URL: `https://api.trolygv.com/v1`
- Dashboard: `https://api.trolygv.com/dashboard` (log in with `ADMIN_PASSWORD`)
- Create a `br_...` key in the dashboard, then send `Authorization: Bearer br_...`

```bash
curl https://api.trolygv.com/v1/models -H "Authorization: Bearer br_..."
```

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

- **Firewall:** only 80/443 should be public. Because `HOST=127.0.0.1`, port
  20180 is already unreachable from outside — don't open it.
- **Account logins:** device-code flows (Gemini CLI, Grok) work fine on a
  headless VPS. Loopback-redirect flows (e.g. Codex to `127.0.0.1:1455`) expect a
  browser on the same machine, so prefer the device fallback for those.
- **Backups:** back up `DATA_DIR` — that one directory is the whole state.
