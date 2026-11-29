import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { openDb, createUser, resetPassword, loadGlobalConfig, repoRoot, scanRepositoryText, type Role } from '@seo/shared';
import { migrate } from '@seo/shared/db/migrate';
import { runProject, processRunRequests, syncAll, type RunKind } from './scheduler';
import { runPortfolio } from './portfolio_brain';

/**
 * Engine CLI. In the cloud this runs inside GitHub Actions against DATABASE_URL (managed Postgres).
 *   engine migrate | sync | daily [--project id] [--force] | weekly | analyze --project id
 *   engine process-requests | portfolio | dry-run [--project id] | user:add --email x --role owner [--projects a,b]
 *   engine check-safety
 */
const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const has = (name: string) => args.includes(`--${name}`);

function enabledProjects(): string[] {
  const only = flag('project');
  const all = loadGlobalConfig().projects.filter((p) => p.enabled).map((p) => p.id);
  if (only && !all.includes(only)) throw new Error(`project ${only} is not enabled`);
  return only ? [only] : all;
}

async function main() {
  if (cmd === 'check-safety') return checkSafety();
  const dry = cmd === 'dry-run';
  const db = await openDb(dry ? 'pglite:memory' : process.env.DATABASE_URL);
  try {
    if (cmd === 'migrate' || dry) console.log('migrations applied:', (await migrate(db)).join(', ') || 'none');
    switch (cmd) {
      case 'migrate': break;
      case 'sync': await syncAll(db); console.log('projects and connector registry synced'); break;
      case 'daily': case 'weekly': case 'analyze': case 'dry-run': {
        const kind: RunKind = cmd === 'weekly' ? 'weekly' : cmd === 'analyze' ? 'analysis' : 'daily';
        let failed = 0;
        for (const p of enabledProjects()) {
          const r = await runProject(db, p, kind, { trigger: dry ? 'dry_run' : process.env.GITHUB_EVENT_NAME === 'schedule' ? 'schedule' : 'manual', force: has('force') });
          console.log(`${p}: ${r.status}${'reason' in r && r.reason ? ` (${r.reason})` : ''}`);
          if ('steps' in r && r.steps) for (const s of r.steps) console.log(`  ${s.status.padEnd(7)} ${s.name}${s.message ? ` — ${s.message}` : ''}`);
          if ('markdown' in r && r.markdown) {
            console.log(`\n${r.markdown}\n`);
            if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${r.markdown}\n\n`, { flag: 'a' });
            if (dry) {
              mkdirSync('dry-run-output', { recursive: true });
              writeFileSync(path.join('dry-run-output', `${p}-${new Date().toISOString().slice(0, 10)}.md`), r.markdown);
            }
          }
          if (r.status === 'failed') failed++;
        }
        if (!dry && kind === 'daily') console.log(await runPortfolio(db));
        if (failed) process.exitCode = 1;
        break;
      }
      case 'process-requests': console.log(JSON.stringify(await processRunRequests(db, { trigger: 'dashboard' }))); break;
      case 'portfolio': console.log(await runPortfolio(db)); break;
      case 'user:add': {
        const email = flag('email'), role = (flag('role') ?? 'viewer') as Role;
        const password = process.env.ENGINE_NEW_USER_PASSWORD; // never on the command line (shell history)
        if (!email || !password) throw new Error('usage: ENGINE_NEW_USER_PASSWORD=... engine user:add --email you@example.com --role owner|editor|viewer [--projects 01-watches]');
        await syncAll(db);
        const id = await createUser(db, email, password, role, (flag('projects') ?? '').split(',').filter(Boolean));
        console.log(`user created: ${id} (${role})`);
        break;
      }
      case 'user:reset': {
        const email = flag('email'), password = process.env.ENGINE_NEW_USER_PASSWORD;
        if (!email || !password) throw new Error('usage: ENGINE_NEW_USER_PASSWORD=... engine user:reset --email you@example.com');
        if (!(await resetPassword(db, email, password))) throw new Error('no such user');
        console.log('password reset; existing sessions ended');
        break;
      }
      default:
        console.log('commands: migrate | sync | daily | weekly | analyze | process-requests | portfolio | dry-run | user:add | user:reset | check-safety');
    }
  } finally {
    await db.close();
  }
}

/** Repository hygiene gate (CI): no secrets or confidential fields in tracked files. */
function checkSafety() {
  const root = repoRoot();
  const files = execSync('git ls-files', { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  const problems: string[] = [];
  for (const f of files) {
    if (/(^|\/)\.env($|\.)(?!example)/.test(f) || /\.pem$|service-account.*\.json$/i.test(f)) problems.push(`${f}: secret-like file is tracked`);
    if (/\.(png|jpg|jpeg|webp|pdf|xlsx|lock)$/i.test(f) || f.endsWith('package-lock.json')) continue;
    if (f.startsWith('shared/src/validation/') || f.startsWith('tests/')) continue; // contain the patterns themselves
    const hits = scanRepositoryText(readFileSync(path.join(root, f), 'utf8'));
    if (hits.length) problems.push(`${f}: ${hits.join(', ')}`);
  }
  if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
  console.log(`safety check passed (${files.length} tracked files)`);
}

main().catch((e) => { console.error((e as Error).message); process.exit(1); });
