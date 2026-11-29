# SEO Engine — private control plane

Reusable, low-cost organic customer-acquisition system (spec: [INSTRUCTION.md](INSTRUCTION.md), v1.2). Phase 1 implements **Project 01 — Watches** (GCC, EN/AR) on the temporary site https://gulf-watch-vault.vercel.app. Future projects (02–05) are reserved and disabled.

**Cloud-first.** Daily work runs in GitHub Actions, state lives in a managed cloud Postgres, and the owner uses an authenticated dashboard on Vercel. A laptop is only needed to develop code. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Layout

```
config/global.yaml                 portfolio settings, enabled projects, schedule, portfolio AI cap
orchestrator/                      cli.ts, scheduler.ts (locks, idempotent runs), portfolio_brain.ts, policy.ts (approval gates)
shared/src/                        engine library (@seo/shared)
  db/ (migrations)  connectors/ (registry, google, basic)  crawler/  validation/  reporting/  agents/
  auth.ts  repo.ts  signals.ts  kpi.ts  metrics.ts  scoring.ts  ai.ts
projects/01-watches/               INSTRUCTION.md, config.yaml, agents/*.md, data/ (public-safe inputs), tests/
projects/02..05/                   reserved, status: disabled
dashboard/                         Next.js app (Vercel), authenticated, noindex
tests/                             unit + acceptance tests (PGlite, synthetic labelled fixtures)
.github/workflows/                 ci, daily, weekly, on-demand
docs/                              BASELINE-2026-11-29.md, DEPLOYMENT.md
```

The spec suggested `.py` file names for the orchestrator; the implementation is TypeScript end to end so the engine and the dashboard share one typed library (and match the website's stack).

## How it works (daily, 06:00–08:00 UAE)

1. **Collect** — connectors from the registry: own-site crawler, Search Console, GA4, event calendar, manual CRM aggregates (weekly: PageSpeed, URL Inspection sample, permitted competitor pages). Missing credentials are reported as blockers; other steps continue.
2. **Analyze** — keyword universe (owner seeds, catalog candidates, observed queries) with deterministic EN/AR intent; experiments evaluated; opportunity discovery turns signals + GSC patterns into evidence-labelled ideas.
3. **Backlog** — audit findings become task-contract actions (evidence, hypothesis, risk, approval, validation, rollback). Nothing touches the website without a reviewed PR.
4. **Report** — spec §8 daily report per project, portfolio summary, dashboard refresh.

Principles enforced in code: unknown ≠ 0; scores only when inputs are known; synthetic fixtures always labelled; claim validator for any public copy; confidential-pattern scan in CI; per-project isolation and role-based access; AI off until an owner-approved cap.

## Status (2026-11-29)

| Area | State |
|---|---|
| M0 baseline | **Done** — [docs/BASELINE-2026-11-29.md](docs/BASELINE-2026-11-29.md) |
| M1 foundation (repo, config, contracts, policy, isolation, disabled future projects) | **Done, tested** |
| Technical SEO crawler + checks, backlog rules | **Done, tested**, dry-run against the live site OK |
| Opportunity discovery (events, owner ideas, GSC rules, competitor gaps, expansion after success) | **Done, tested** (AI enrichment implemented, disabled by default) |
| KPI hierarchy from config, daily + portfolio reports | **Done, tested** |
| Dashboard (portfolio, overview, keyword map + CSV, inbox, actions/experiments, knowledge, signals, leads, health) | **Done**; built and click-tested locally against a scratch DB |
| GSC / GA4 / PageSpeed connectors | **Implemented, not yet run live** (need owner access) |
| Cloud deployment (private repo, cloud DB, Vercel dashboard, secrets, schedules) | **Pending owner setup** — see DEPLOYMENT.md §1 |
| Automated PRs to the website repo (M4) | **Pending** — backlog items are proposals today; PR automation needs a scoped token and owner approval |
| Organic acquisition | **Blocked** by preview mode (robots disallow + noindex) — owner decision |

## Quick start (development only)

```
npm install
npm test                       # 30 tests: acceptance criteria from spec §8.3/§8.4
npm run engine -- dry-run      # real crawl of the live site into an in-memory DB; prints the daily report
```

Secrets are configured by **name** only (values never in git): `DATABASE_URL`, `GOOGLE_SERVICE_ACCOUNT_JSON`, `GA4_PROPERTY_ID_01_WATCHES`, `PAGESPEED_API_KEY`, `ANTHROPIC_API_KEY`, `GITHUB_DISPATCH_TOKEN`, `GITHUB_REPOSITORY`, `SEO_SCHEDULES_ENABLED`. Setup, cost assumptions, manual commands, dashboard access and rollback: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
