-- SEO engine control-plane schema (v1).
-- Every business table carries project_id; all repository functions filter by it (project isolation).
-- Lists and structured evidence are jsonb so the same SQL runs on cloud Postgres and on PGlite in tests.

create table projects (
  id           text primary key,
  name         text not null,
  status       text not null check (status in ('pilot', 'active', 'paused', 'disabled')),
  config       jsonb not null default '{}'::jsonb,
  config_hash  text,
  synced_at    timestamptz
);

-- ---------------------------------------------------------------- access control
create table users (
  id             uuid primary key default gen_random_uuid(),
  email          text not null unique,
  password_hash  text not null,
  role           text not null check (role in ('owner', 'editor', 'viewer')),
  disabled       boolean not null default false,
  created_at     timestamptz not null default now()
);

-- owners see every project; editors and viewers only the projects listed here
create table user_projects (
  user_id     uuid not null references users(id) on delete cascade,
  project_id  text not null references projects(id) on delete cascade,
  primary key (user_id, project_id)
);

create table sessions (
  token_hash  text primary key,
  user_id     uuid not null references users(id) on delete cascade,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null
);

create table login_attempts (
  id          bigserial primary key,
  email_hash  text not null,
  ip_hash     text not null,
  ok          boolean not null,
  at          timestamptz not null default now()
);

create table audit_log (
  id          bigserial primary key,
  at          timestamptz not null default now(),
  actor       text not null,
  project_id  text,
  action      text not null,
  entity      text not null,
  entity_id   text,
  detail      jsonb not null default '{}'::jsonb
);
create index audit_log_project_idx on audit_log (project_id, at desc);

-- ---------------------------------------------------------------- keyword universe
create table keywords (
  id           uuid primary key default gen_random_uuid(),
  project_id   text not null references projects(id),
  keyword      text not null,
  normalized   text not null,
  language     text not null,
  country      text,                       -- ISO alpha-2; null = all configured markets
  intent       text not null default 'unknown',
  cluster      text,
  target_url   text,
  source       text not null check (source in ('gsc_observed', 'owner', 'ai_candidate', 'agent_rule', 'import')),
  status       text not null default 'proposed' check (status in (
                 'proposed', 'researching', 'validated', 'prioritized', 'testing', 'scaling',
                 'paused', 'rejected', 'expired', 'archived')),
  context      text,
  next_action  text,
  created_by   text not null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create unique index keywords_uniq on keywords (project_id, normalized, language, coalesce(country, '*'));

create table keyword_events (
  id           bigserial primary key,
  keyword_id   uuid not null references keywords(id) on delete cascade,
  project_id   text not null,
  at           timestamptz not null default now(),
  actor        text not null,
  from_status  text,
  to_status    text not null,
  reason_code  text not null,
  note         text
);

-- ---------------------------------------------------------------- evidence pipeline
create table connectors (
  id          text primary key,
  metadata    jsonb not null,
  synced_at   timestamptz not null default now()
);

create table connector_status (
  project_id        text not null references projects(id),
  connector         text not null,
  enabled           boolean not null,
  status            text not null check (status in ('ok', 'missing_credentials', 'error', 'disabled', 'never_run')),
  message           text,
  last_attempt_at   timestamptz,
  last_success_at   timestamptz,
  latest_data_date  date,
  primary key (project_id, connector)
);

create table signals (
  id           uuid primary key default gen_random_uuid(),
  project_id   text not null references projects(id),
  connector    text not null,
  source_name  text not null,
  source_url   text,
  observed_at  timestamptz not null,
  event_start  date,
  event_end    date,
  geography    jsonb not null default '[]'::jsonb,
  language     text,
  topic        text not null,
  title        text not null,
  summary      text,
  evidence     jsonb not null default '{}'::jsonb,
  confidence   text not null check (confidence in ('low', 'medium', 'high')),
  expires_at   timestamptz,
  synthetic    boolean not null default false,
  processed_at timestamptz,
  fingerprint  text not null,
  created_at   timestamptz not null default now(),
  unique (project_id, fingerprint)
);

create table knowledge (
  id           uuid primary key default gen_random_uuid(),
  project_id   text not null references projects(id),
  kind         text not null check (kind in ('product_fact', 'customer_question', 'market_observation', 'event',
                 'experiment_result', 'owner_note', 'lesson', 'competitor_observation')),
  title        text not null,
  body         text not null,
  status       text not null check (status in ('verified', 'hypothesis', 'archived', 'corrected')),
  provenance   jsonb not null,             -- {source, url?, observed_at, method}
  confidence   text not null check (confidence in ('low', 'medium', 'high')),
  expires_at   timestamptz,
  synthetic    boolean not null default false,
  supersedes   uuid references knowledge(id),
  created_by   text not null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create table ideas (
  id               uuid primary key default gen_random_uuid(),
  project_id       text not null references projects(id),
  signal_id        uuid references signals(id),
  knowledge_refs   jsonb not null default '[]'::jsonb,
  title            text not null,
  keyword_cluster  text,
  keywords         jsonb not null default '[]'::jsonb,
  country          text,
  language         text,
  intent           text,
  rationale        text not null,
  why_now          text,
  counterevidence  text,
  evidence_status  text not null check (evidence_status in ('measured', 'estimated', 'hypothesis', 'missing')),
  evidence         jsonb not null default '[]'::jsonb,
  supply_fit       text not null check (supply_fit in ('verified', 'partial', 'none', 'unknown')),
  target_url       text,
  proposed_action  text not null check (proposed_action in ('research', 'improve_page', 'create_page', 'no_action',
                     'collect_evidence', 'expand_cluster')),
  cheapest_test    text,
  confidence       text not null check (confidence in ('low', 'medium', 'high')),
  effort           text not null check (effort in ('low', 'medium', 'high')),
  score            numeric,                -- null when any required input is unknown
  score_missing    jsonb not null default '[]'::jsonb,
  expires_at       timestamptz,
  approval_state   text not null default 'new' check (approval_state in ('new', 'approved', 'rejected', 'deferred',
                     'research_requested', 'expired')),
  experiment_id    uuid,
  outcome          text,
  generator        text not null,
  synthetic        boolean not null default false,
  fingerprint      text not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (project_id, fingerprint)
);

create table idea_feedback (
  id          bigserial primary key,
  idea_id     uuid not null references ideas(id) on delete cascade,
  project_id  text not null,
  at          timestamptz not null default now(),
  actor       text not null,
  decision    text not null,
  reason      text
);

-- common task contract (spec §4): the review backlog and action board
create table actions (
  id                 uuid primary key default gen_random_uuid(),
  project_id         text not null references projects(id),
  agent              text not null,
  title              text not null,
  evidence           jsonb not null default '[]'::jsonb,
  hypothesis         text,
  action             text not null,
  expected_outcome   text,
  risk               text not null check (risk in ('low', 'medium', 'high')),
  approval_required  boolean not null default true,
  status             text not null default 'proposed' check (status in ('proposed', 'approved', 'in_progress', 'deployed',
                       'measuring', 'successful', 'unsuccessful', 'inconclusive', 'rolled_back', 'rejected', 'cancelled')),
  cost               jsonb not null default '{}'::jsonb,
  validation         text,
  rollback           text,
  idea_id            uuid references ideas(id),
  experiment_id      uuid,
  pr_url             text,
  fingerprint        text not null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (project_id, fingerprint)
);

create table experiments (
  id                 uuid primary key default gen_random_uuid(),
  project_id         text not null references projects(id),
  idea_id            uuid references ideas(id),
  action_id          uuid references actions(id),
  hypothesis         text not null,
  keyword_cluster    text,
  changed_urls       jsonb not null default '[]'::jsonb,
  baseline           jsonb not null default '{}'::jsonb,
  observation_start  date,
  observation_end    date,
  status             text not null default 'planned' check (status in ('planned', 'measuring', 'completed', 'rolled_back')),
  outcome            text check (outcome in ('successful', 'unsuccessful', 'inconclusive')),
  result             jsonb,
  synthetic          boolean not null default false,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

-- ---------------------------------------------------------------- measured data
create table gsc_rows (
  project_id   text not null references projects(id),
  date         date not null,
  query        text not null,
  page         text not null,
  country      text not null,
  device       text not null,
  clicks       integer not null,
  impressions  integer not null,
  position     real not null,
  primary key (project_id, date, query, page, country, device)
);

create table ga4_daily (
  project_id       text not null references projects(id),
  date             date not null,
  landing_page     text not null,
  country          text not null,
  device           text not null,
  organic_sessions integer,
  whatsapp_clicks  integer,
  reservations     integer,
  primary key (project_id, date, landing_page, country, device)
);

-- manual CRM aggregates (never customer-level records)
create table lead_aggregates (
  project_id           text not null references projects(id),
  period_start         date not null,
  period_end           date not null,
  qualified_inquiries  integer,
  orders               integer,
  contribution_profit  numeric,
  currency             text,
  attribution_note     text,
  entered_by           text not null,
  entered_at           timestamptz not null default now(),
  primary key (project_id, period_start, period_end)
);

create table index_samples (
  project_id      text not null references projects(id),
  url             text not null,
  checked_on      date not null,
  verdict         text,
  coverage_state  text,
  google_canonical text,
  last_crawl_time timestamptz,
  primary key (project_id, url, checked_on)
);

create table perf_audits (
  project_id   text not null references projects(id),
  url          text not null,
  checked_on   date not null,
  strategy     text not null,
  score        real,
  lcp_ms       real,
  cls          real,
  tbt_ms       real,
  primary key (project_id, url, checked_on, strategy)
);

create table catalog_public (
  project_id  text not null references projects(id),
  url         text not null,
  locale      text,
  reference   text,
  collection  text,
  title       text,
  has_offer   boolean not null default false,
  last_seen   timestamptz not null,
  primary key (project_id, url)
);

-- ---------------------------------------------------------------- operations
create table runs (
  id           uuid primary key default gen_random_uuid(),
  project_id   text,
  kind         text not null,
  run_key      text not null,
  trigger      text not null,
  status       text not null check (status in ('running', 'succeeded', 'partial', 'failed', 'skipped')),
  steps        jsonb not null default '[]'::jsonb,
  error        text,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz
);
create unique index runs_key_uniq on runs (kind, coalesce(project_id, '*'), run_key);

create table locks (
  name         text primary key,
  holder       text not null,
  acquired_at  timestamptz not null default now(),
  expires_at   timestamptz not null
);

create table page_audits (
  run_id      uuid not null references runs(id) on delete cascade,
  project_id  text not null,
  url         text not null,
  page_type   text not null,
  status      integer,
  data        jsonb not null,
  issues      jsonb not null,
  primary key (run_id, url)
);

create table site_issues (
  project_id  text not null references projects(id),
  run_id      uuid not null references runs(id) on delete cascade,
  code        text not null,
  severity    text not null check (severity in ('blocker', 'error', 'warning', 'info')),
  message     text not null,
  urls        jsonb not null default '[]'::jsonb,
  primary key (run_id, code)
);

create table ai_usage (
  id             bigserial primary key,
  project_id     text not null,
  task           text not null,
  model          text not null,
  input_tokens   integer not null default 0,
  output_tokens  integer not null default 0,
  cost_usd       numeric not null default 0,
  cache_hit      boolean not null default false,
  at             timestamptz not null default now()
);

create table ai_cache (
  key         text primary key,
  project_id  text not null,
  response    jsonb not null,
  created_at  timestamptz not null default now()
);

create table reports (
  id           uuid primary key default gen_random_uuid(),
  project_id   text,
  kind         text not null check (kind in ('daily_project', 'portfolio')),
  report_date  date not null,
  data_through date,
  markdown     text not null,
  data         jsonb not null,
  run_id       uuid references runs(id) on delete set null,
  created_at   timestamptz not null default now()
);
create unique index reports_uniq on reports (kind, coalesce(project_id, '*'), report_date);

create table run_requests (
  id            uuid primary key default gen_random_uuid(),
  project_id    text not null references projects(id),
  kind          text not null check (kind in ('analysis', 'daily')),
  requested_by  text not null,
  requested_at  timestamptz not null default now(),
  status        text not null default 'queued' check (status in ('queued', 'dispatched', 'running', 'done', 'failed')),
  note          text
);
