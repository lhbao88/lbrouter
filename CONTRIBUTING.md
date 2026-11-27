# Contributing

Thanks for your interest. This project has an unusual testing setup, so the
fastest way to a merged change is to follow it closely.

## Setup

Requires **Node 22+** (see `.nvmrc`). `better-sqlite3` is a native module; on
Windows install the Visual Studio Build Tools if `npm install` has to compile it.

```bash
npm install
cp .env.example .env      # set ADMIN_PASSWORD
npm run dev               # watch mode on http://127.0.0.1:20180
```

## The test suite is the contract

There is no test framework. `scripts/verify-*.ts` **are** the tests: each file is
a standalone script that exercises a subsystem and counts assertions. Run them
all with:

```bash
npm test                  # every verify-* script, one temp DATA_DIR each
npm run typecheck         # type-check src AND scripts (tsc twice)
```

A change is not done until `npm test` reports `0 failing` and `npm run
typecheck` is clean. Add or extend a `verify-*.ts` alongside the code you touch;
a bug fix without an assertion that would have caught it will be asked for one.

Every script runs against an isolated temp `DATA_DIR`, so tests never touch your
real database. If a test needs to change a setting, use `updateSetting` from
`src/settings.ts` (not `repos.setSetting`), or it will not be seen by the code
under test.

## Style

- TypeScript, ESM, no framework beyond Hono. Match the surrounding code.
- Comments explain *why*, not *what*; keep the ones that record a hard-won
  fact (a provider quirk, an ordering constraint) and drop narration.
- Keep a provider integration honest about its terms: if it signs in with a
  vendor CLI's client, say so in its `tosWarning` and in code comments.

## Providers

A new provider is one file under `src/providers/registry/` plus, if its wire
format is not one of the three the router already speaks, an executor under
`src/executors/`. Read an existing sibling first; the registry entry's shape and
its `transport`/`oauth`/`models` fields are what the router keys on. Add a
matching `scripts/verify-<name>.ts` that stubs the upstream with an undici
`MockAgent` — no live network in tests.

## Pull requests

- One concern per PR. Describe the bug or feature and how you verified it.
- Do not commit `.env`, `*.key`, `*.sqlite`, `node_modules/`, `dist/`, or any
  archive of the working tree (all are git-ignored; keep them that way).
- Commits are squashed on merge.

## Reporting security issues

Do **not** file a public issue. See [SECURITY.md](SECURITY.md).