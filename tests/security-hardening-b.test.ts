import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { handlePlatformRoutes } from '../src/api/platform-routes.ts';
import { PolicyEngine } from '../src/runtime/policy-engine.ts';
import { GitWorktreeProvider } from '../src/platform/providers/git.ts';
import { getDb } from '../src/db/migrate.ts';
import { useTestDb, cleanupTestDb, testRunId } from './helpers/test-db.ts';

const RUN_ID = testRunId('hardeningb');

beforeAll(async () => {
  await useTestDb('autoorg-hardeningb-');
});

afterAll(() => cleanupTestDb());

function insertPolicy(opts: {
  role: string;
  actionClass: string;
  selector: string;
  allowed?: number;
  requireApproval?: number;
  riskTier?: string;
  teamId?: string | null;
  createdAt?: string;
}): string {
  const id = `pol_test_${Math.random().toString(36).slice(2, 10)}`;
  const db = getDb();
  db.prepare(`
    INSERT INTO action_policies
      (id, run_id, team_id, role, action_class, target_selector, risk_tier, allowed,
       require_approval, require_reversible, require_provenance, require_signature, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 1, ?)
  `).run(
    id, RUN_ID, opts.teamId ?? null, opts.role, opts.actionClass, opts.selector,
    opts.riskTier ?? 'medium', opts.allowed ?? 1, opts.requireApproval ?? 0,
    opts.createdAt ?? '2026-01-01 00:00:00'
  );
  db.close();
  return id;
}

describe('PolicyEngine selector and precedence', () => {
  const engine = new PolicyEngine(RUN_ID);
  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM action_policies WHERE run_id = ?').run(RUN_ID);
    db.close();
  });
  const intent = (over: Partial<Parameters<PolicyEngine['evaluate']>[0]> = {}) => ({
    runId: RUN_ID,
    cycleNumber: 1,
    role: 'Engineer',
    actionClass: 'EXECUTE' as const,
    targetKind: 'tool' as const,
    targetRef: 'web.fetch',
    summary: 'test',
    ...over,
  });

  it('does not treat a selector without a trailing * as a prefix', () => {
    // Older exact target is allowed; newer unrelated selector "web" must not
    // shadow it even though "web.fetch" starts with "web".
    const exact = insertPolicy({ role: 'Engineer', actionClass: 'EXECUTE', selector: 'web.fetch', allowed: 1, createdAt: '2026-01-01 00:00:00' });
    insertPolicy({ role: 'Engineer', actionClass: 'EXECUTE', selector: 'web', allowed: 0, createdAt: '2026-02-01 00:00:00' });
    const decision = engine.evaluate(intent());
    expect(decision.matchedRule).toBe(exact);
    expect(decision.allowed).toBe(true);
  });

  it('matches trailing-wildcard selectors and prefers the longer prefix', () => {
    const longer = insertPolicy({ role: 'Engineer', actionClass: 'EXECUTE', selector: 'web.f*', allowed: 1, createdAt: '2026-01-01 00:00:00' });
    insertPolicy({ role: 'Engineer', actionClass: 'EXECUTE', selector: 'web.*', allowed: 0, createdAt: '2026-03-01 00:00:00' });
    const decision = engine.evaluate(intent());
    expect(decision.matchedRule).toBe(longer);
    expect(decision.allowed).toBe(true);
  });

  it('prefers an exact role rule over a wildcard role rule', () => {
    const exactRole = insertPolicy({ role: 'Engineer', actionClass: 'PUBLISH', selector: '*', allowed: 0, createdAt: '2026-01-01 00:00:00' });
    insertPolicy({ role: '*', actionClass: 'PUBLISH', selector: '*', allowed: 1, createdAt: '2026-04-01 00:00:00' });
    const decision = engine.evaluate(intent({ actionClass: 'PUBLISH' }));
    expect(decision.matchedRule).toBe(exactRole);
    expect(decision.allowed).toBe(false);
  });

  it('prefers an exact team rule over a run-wide rule', () => {
    const teamRule = insertPolicy({ role: 'Engineer', actionClass: 'PATCH', selector: '*', allowed: 1, teamId: 'team_1', createdAt: '2026-01-01 00:00:00' });
    insertPolicy({ role: 'Engineer', actionClass: 'PATCH', selector: '*', allowed: 0, teamId: null, createdAt: '2026-05-01 00:00:00' });
    const decision = engine.evaluate(intent({ actionClass: 'PATCH', teamId: 'team_1' }));
    expect(decision.matchedRule).toBe(teamRule);
    expect(decision.allowed).toBe(true);
  });

  it('fails closed with requireApproval when no rule matches', () => {
    const decision = engine.evaluate(intent({ role: 'Nobody', actionClass: 'EXECUTE', targetRef: 'sandbox.exec' }));
    expect(decision.allowed).toBe(false);
    expect(decision.requireApproval).toBe(true);
  });
});

describe('platform routes (workspaces and hosted runs)', () => {
  const post = (path: string, body: unknown) => new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const get = (path: string) => new Request(`http://localhost${path}`, { method: 'GET' });

  it('validates workspace creation and persists a server-generated id', async () => {
    const url = new URL('http://localhost/api/platform/workspaces');
    expect((await handlePlatformRoutes(url, post('/api/platform/workspaces', {})))?.status).toBe(400);
    expect((await handlePlatformRoutes(url, post('/api/platform/workspaces', { slug: 'bad slug!', displayName: 'X' })))?.status).toBe(400);
    expect((await handlePlatformRoutes(url, post('/api/platform/workspaces', { slug: 'ws-one', displayName: 'WS', isolationMode: 'git' })))?.status).toBe(400);

    const created = await handlePlatformRoutes(url, post('/api/platform/workspaces', { slug: 'ws-one', displayName: 'Workspace One' }));
    expect(created?.status).toBe(201);
    const body = await created!.json() as { id: string; root_path: string; isolation_mode: string };
    expect(body.id).toMatch(/^ws_/);
    expect(body.isolation_mode).toBe('directory');
    expect(body.root_path).toBe(`./workspaces/${body.id}`);

    const duplicate = await handlePlatformRoutes(url, post('/api/platform/workspaces', { slug: 'ws-one', displayName: 'Again' }));
    expect(duplicate?.status).toBe(409);
  });

  it('requires an existing workspace owned by the tenant and serves hosted runs by id', async () => {
    const runsUrl = new URL('http://localhost/api/hosted-runs');
    expect((await handlePlatformRoutes(runsUrl, post('/api/hosted-runs', {})))?.status).toBe(400);
    expect((await handlePlatformRoutes(runsUrl, post('/api/hosted-runs', { workspaceId: 'ws_missing', request: { missionText: 'x' } })))?.status).toBe(404);

    const createdWs = await handlePlatformRoutes(new URL('http://localhost/api/platform/workspaces'), post('/api/platform/workspaces', { slug: 'run-ws', displayName: 'Run WS' }));
    const ws = await createdWs!.json() as { id: string };

    // Wrong tenant cannot run in another tenant's workspace.
    expect((await handlePlatformRoutes(runsUrl, post('/api/hosted-runs', { workspaceId: ws.id, tenantId: 'other', mode: 'single_org', request: {} })))?.status).toBe(404);

    const createdRun = await handlePlatformRoutes(runsUrl, post('/api/hosted-runs', { workspaceId: ws.id, mode: 'single_org', request: { missionText: 'hello' } }));
    expect(createdRun?.status).toBe(201);
    const run = await createdRun!.json() as { id: string };
    expect(run.id).toMatch(/^hr_/);

    const fetched = await handlePlatformRoutes(new URL(`http://localhost/api/hosted-runs/${run.id}`), get(`/api/hosted-runs/${run.id}`));
    expect(fetched?.status).toBe(200);
    expect((await fetched!.json() as { id: string }).id).toBe(run.id);

    const missing = await handlePlatformRoutes(new URL('http://localhost/api/hosted-runs/hr_missing'), get('/api/hosted-runs/hr_missing'));
    expect(missing?.status).toBe(404);
  });
});

describe('GitWorktreeProvider argument validation', () => {
  it('rejects option-like and traversal inputs before running git', async () => {
    const provider = new GitWorktreeProvider();
    await expect(provider.provision({ workspaceId: '../escape' })).rejects.toThrow(/workspaceId/);
    await expect(provider.provision({ workspaceId: 'ok', repoUrl: '--upload-pack=evil' })).rejects.toThrow(/repoUrl/);
    await expect(provider.provision({ workspaceId: 'ok', repoUrl: 'https://example.test/r.git', branchName: '-b' })).rejects.toThrow(/branchName/);
    await expect(provider.cleanup('../escape')).rejects.toThrow(/workspaceId/);
  });
});
