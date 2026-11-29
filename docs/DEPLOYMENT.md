# Cloud deployment

Everything runs in the cloud; no local machine is needed for daily operation.

```
GitHub (private repo seo-engine)
  ├─ Actions: daily.yml (02:00 UTC = 06:00 UAE), weekly.yml, on-demand.yml, ci.yml
  │     └─ engine CLI (TypeScript) → crawls the public site, calls Google APIs, writes to ↓
  ├─ Cloud Postgres (Neon or a NEW Supabase project; separate from the website's database)
  └─ Vercel project "seo-engine-dashboard" (root directory: dashboard) → reads/writes ↑, authenticated
```

## 1. One-time setup (owner, ~30 minutes)

1. **Private repository**: create `seo-engine` as a *private* GitHub repository and push this code (`main`).
2. **Database — new Supabase project (chosen 2026-11-29)**, dedicated to the engine. Do **not** reuse the website's Supabase project: it holds the protected customer/commercial data.
   - supabase.com → New project. Name `seo-engine`; region **Mumbai (ap-south-1)** (closest Supabase region to the GCC; the engine's latency needs are modest); generate a strong database password and keep it only in your password manager.
   - If the form offers security options, choose **connection string only / Data API off**. Either way, migration `0002_lockdown.sql` enables row-level security on every table and revokes all access from Supabase's `anon` and `authenticated` API roles, so the public anon key cannot read engine data.
   - Copy **Connect → Transaction pooler** URI (host `*.pooler.supabase.com`, port `6543`). Use the pooler, not the direct connection: the direct host is IPv6-only and GitHub-hosted runners have no IPv6. The engine already disables prepared statements for the pooler.
   - Free plan: 2 active free projects per account and projects pause after ~1 week without activity (the daily job keeps it active). If Supabase refuses a new free project, pause an unused one or use Neon instead (no code change: any Postgres URL works).
3. **GitHub environment `production`** (Settings → Environments → New environment → `production`):
   - Deployment branches and tags: *Selected branches* → `main` only, so no other branch can read these secrets.
   - Leave *Required reviewers* off, or every scheduled run will wait for a click.
   - **Environment secrets**: `DATABASE_URL` (required), `GOOGLE_SERVICE_ACCOUNT_JSON` (when Search Console/GA4 are ready), `PAGESPEED_API_KEY` (optional), `ANTHROPIC_API_KEY` (optional; AI stays off until `ai.enabled` and a budget are approved in config).
   - **Environment variable**: `GA4_PROPERTY_ID_01_WATCHES` (optional).
   - **Repository variable** (Secrets and variables → Actions → Variables → *Repository variables*): `SEO_SCHEDULES_ENABLED` (`true` only after a verified manual run). It must be a repository variable because the job's `if:` is evaluated before the environment is attached.
4. **First run**: Actions → *daily* → Run workflow. It migrates the database, crawls, analyzes and writes the first report (visible in the run summary).
5. **Owner login (in the cloud)**: add environment secret `DASHBOARD_USER_PASSWORD` (12+ characters, from your password manager) to `production`, then Actions → **dashboard-user** → Run workflow (action `create`, your email, role `owner`). Use action `reset` later to change a password; it also signs out existing sessions. You can delete the secret after each run.
6. **Dashboard on Vercel**: New Project → import `seo-engine` → Root Directory `dashboard` → Framework Next.js → Settings → Functions → region **bom1 (Mumbai)** to sit next to the database. Environment variables:
   `DATABASE_URL` (pooled), and optionally `GITHUB_DISPATCH_TOKEN` (fine-grained PAT: this repo only, *Actions: read and write*) + `GITHUB_REPOSITORY=<owner>/seo-engine` for the "Run analysis now" button. Do not attach a public custom domain; the dashboard sends `noindex` and requires login.
7. **Enable schedules**: set repository variable `SEO_SCHEDULES_ENABLED=true`.

## 2. Google Search Console and GA4 (when the owner is ready)

- Create a Google Cloud service account (no billing needed for these read-only APIs), enable *Search Console API*, *Google Analytics Data API*, *PageSpeed Insights API*; download its JSON key into the `GOOGLE_SERVICE_ACCOUNT_JSON` secret.
- Search Console: verify the site (owner action), add the service-account email as a **Restricted** user, set `connectors.gsc.property` in `projects/01-watches/config.yaml` (`https://<host>/` for URL-prefix or `sc-domain:<domain>` for a Domain property), submit the sitemap in the GSC UI.
- Recommendation: verify the **final domain** as a Domain property (DNS) rather than the temporary vercel.app host.
- GA4 (optional, needs owner approval because it changes the site's CSP/privacy posture): either a server-side Measurement Protocol event for `whatsapp_click`/`reservation` (no PII), or expose the site's existing first-party aggregate event counts through a read-only endpoint. Add the service account as *Viewer* on the property.

## 3. Domain decision and migration checklist

Preferred: decide the brand and domain first, then open indexing **only on the final domain** (no migration needed because the vercel.app host is noindex today). If a migration is ever needed after indexing:
1. Map every old URL to its new equivalent; serve permanent (301/308) redirects; keep them ≥ 1 year.
2. Update canonicals, hreflang, internal links, sitemap, structured data (`url`, Organization).
3. Verify the new property; use GSC Change of Address (Domain property); submit the new sitemap.
4. Update `site_url` / `canonical_domain` in `projects/01-watches/config.yaml`; the engine crawls the new host on the next run.
5. Monitor indexing, 404s and redirect chains daily for 4–6 weeks.

## 4. Operating cost assumptions (zero incremental spend by default)

| Item | Assumption |
|---|---|
| GitHub Actions | Private repo: 2,000 free minutes/month. Daily run ≈ 3–5 min, weekly ≈ 8–10 min → ≈ 150–200 min/month. |
| Database | Supabase free tier (Neon works too) (≤ 0.5 GB). Daily GSC rows for a small site stay well below that for years; Supabase free projects pause after inactivity, which daily runs prevent. |
| Dashboard | Existing Vercel account. Vercel's Hobby plan is for non-commercial use; a commercial business may need Pro (~US$20/user/month). **Owner to confirm the plan.** |
| Google APIs | Search Console, GA4 Data, PageSpeed: free within quotas. |
| AI | US$0 until the owner sets `ai.enabled: true` with daily/monthly caps (claude-opus-5-5 list price US$4 / US$20 per million input/output tokens; calls are cached and capped per run). |

## 5. Manual commands

```
npm run engine -- dry-run                    # full run against the live site into a throwaway in-memory DB (no secrets needed)
npm run engine -- migrate                    # apply schema migrations to DATABASE_URL
npm run engine -- daily [--project 01-watches] [--force]
npm run engine -- weekly
npm run engine -- analyze --project 01-watches
npm run engine -- process-requests           # dashboard "run analysis now" queue
npm run engine -- portfolio
npm test && npm run typecheck && npm run check:safety
```

## 6. Rollback

- **Stop automation**: set `SEO_SCHEDULES_ENABLED=false` (or disable the workflows). Nothing on the website changes automatically, so stopping the engine has no site impact.
- **Engine code**: revert the commit on `main`; the next run uses the previous code.
- **Dashboard**: Vercel → Deployments → *Instant Rollback* to the previous deployment.
- **Database**: migrations are forward-only and additive. Before applying a new migration in production, take a backup (Neon branch / Supabase backup or `pg_dump`). Restore from it if needed.
- **Website changes**: always via PR in the website repository → revert the PR.
