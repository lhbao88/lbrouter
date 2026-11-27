# Security Policy

## Reporting a vulnerability

Please report security issues **privately** — do not open a public issue.

Use GitHub's [private vulnerability reporting](https://github.com/lhbao88/lbrouter/security/advisories/new)
("Report a vulnerability" under the Security tab). If that is unavailable, email
the address on the maintainer's GitHub profile.

Include what you need to make the issue reproducible: the affected endpoint or
component, the steps, and the impact you observed. You will get an
acknowledgement and, where the report is valid, a fix and disclosure timeline.

## Supported versions

The project is pre-1.0 and moves quickly; security fixes land on `main` only.
Run the latest `main`.

## Threat model — read before deploying

lbrouter is designed to be run by a single operator, trusted by the people who
reach it, and **not exposed to the public internet without hardening**. If you
are deploying it, understand these risks first.

- **It proxies paid and subscription-backed upstream accounts.** Anyone who
  holds a lbrouter API key (admin or a portal user) spends the upstream accounts
  you configured. Treat the admin password and every key as money.
- **Bind to localhost.** The default `HOST=127.0.0.1` is deliberate. Exposing
  the port directly puts the admin API and every stored credential one request
  away from the network. Put it behind a reverse proxy that terminates TLS
  (see `DEPLOY.md`) and set `PUBLIC_URL` and `TRUST_PROXY=true` only when that
  proxy is yours and overwrites `X-Forwarded-For`.
- **The operator dashboard is powerful.** `ADMIN_PASSWORD` is a bearer token;
  there is no second factor. Choose a long random value and do not reuse it.
- **Provider account sign-in may breach the provider's terms.** Several
  integrations sign in with a *third-party CLI's* OAuth client and headers so a
  consumer plan's quota is served to lbrouter. Each such provider carries a
  `tosWarning` in the dashboard, and using it can get the account limited or the
  client blocked. This is your account and your risk; prefer plain API-key
  providers when you do not want it. See the "Connect coding and agent apps"
  section of `README.md` for exactly what is and is not emulated.
- **Stored credentials are encrypted with `ENCRYPTION_KEY`.** Losing that key
  means re-entering every credential; leaking it means anyone with your database
  can decrypt them. It is auto-generated on first run into `DATA_DIR` and is
  git-ignored.

## History was rebuilt to remove a committed `.env` and database

An early version of this project shipped two whole-project archives (a source
zip and a backup zip) that carried a local `.env` (admin password + encryption
key) and a scratch SQLite database holding connected accounts. They were deleted
from the tree long ago but remained in history.

The published history of this repository was **rebuilt** to purge those blobs
before it went public, so a fresh clone contains neither the archives nor the
secrets inside them. If you obtained a copy from elsewhere — especially a fork
made before that rewrite — do **not** reuse the admin password or encryption key
from it, and treat any provider credentials the bundled database held as
compromised: rotate them.

## What this project does not protect against

- A malicious or compromised **upstream provider** — it sees the prompts you
  send it, exactly as any API would.
- A caller who already has a valid lbrouter API key and is allowed to spend.
  Per-key credit and rate limits exist, but they are limits on use, not a
  defence against a trusted key holder.