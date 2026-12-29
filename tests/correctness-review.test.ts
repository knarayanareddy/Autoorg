import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { getDb } from '../src/db/migrate.ts';
import { getDashboardSummary } from '../src/db/queries.ts';
import { useTestDb, cleanupTestDb } from './helpers/test-db.ts';
import { ReleaseGate, ReleaseGateError } from '../src/learning/release-gate.ts';
import { handleLearningRoutes } from '../src/api/learning-routes.ts';
import { handleSwarmRoutes } from '../src/api/swarm-routes.ts';
import { normalizeBenchmarkResult } from '../src/evals/benchmark-runner.ts';
import { FactStore } from '../src/memory/fact-store.ts';
import { hybridSearch } from '../src/memory/hybrid-search.ts';
import { AutoOrgClient } from '../src/sdk/ts/index.ts';

let dbPath = '';
const savedTranscriptContent = process.env.AUTOORG_TRANSCRIPT_CONTENT;

beforeAll(async () => {
  dbPath = await useTestDb('autoorg-correctness-');
});

afterAll(() => {
  if (savedTranscriptContent === undefined) delete process.env.AUTOORG_TRANSCRIPT_CONTENT;
  else process.env.AUTOORG_TRANSCRIPT_CONTENT = savedTranscriptContent;
  cleanupTestDb();
});

afterEach(() => {
  if (savedTranscriptContent === undefined) delete process.env.AUTOORG_TRANSCRIPT_CONTENT;
  else process.env.AUTOORG_TRANSCRIPT_CONTENT = savedTranscriptContent;
});

describe('dashboard summary fields', () => {
  it('derives mission_summary and latest_output_text without missing columns', () => {
    const runId = 'run_dash_test';
    const proposalFile = path.join(path.dirname(dbPath), 'cycle_final.md');
    writeFileSync(proposalFile, 'Latest committed output body', 'utf8');
    const db = getDb();
    db.prepare(`INSERT INTO runs (id, org_md_hash, status, config_json) VALUES (?, ?, 'completed', ?)`)
      .run(runId, 'hash', JSON.stringify({ mission: 'Build the thing', seedMaterial: '' }));
    db.prepare(`INSERT INTO cycles (id, run_id, cycle_number, decision, proposal_path) VALUES (?, ?, 1, 'COMMIT', ?)`)
      .run('cyc_dash_test', runId, proposalFile);
    db.close();

    const summary = getDashboardSummary(runId);
    expect(summary).not.toBeNull();
    expect(summary!.run.mission_summary).toBe('Build the thing');
    expect(summary!.run.latest_output_text).toBe('Latest committed output body');
  });

  it('does not read the live workspace output for a different run', () => {
    const runId = 'run_dash_scoped';
    const db = getDb();
    db.prepare(`INSERT INTO runs (id, org_md_hash, status, config_json) VALUES (?, ?, 'completed', ?)`)
      .run(runId, 'hash', JSON.stringify({ mission: 'Scoped mission', seedMaterial: '' }));
    db.prepare(`INSERT INTO cycles (id, run_id, cycle_number, decision, proposal_path, proposal_summary) VALUES (?, ?, 1, 'REVERT', NULL, 'Only the summary exists')`)
      .run('cyc_dash_scoped', runId);
    db.close();

    const summary = getDashboardSummary(runId);
    expect(summary).not.toBeNull();
    expect(summary!.run.latest_output_text).toBe('Only the summary exists');
  });
});

describe('learning release gate', () => {
  async function setupProposal(proposalId: string) {
    const db = getDb();
    db.prepare(`INSERT OR IGNORE INTO learning_cycles (id, status) VALUES ('lc_test', 'running')`).run();
    db.prepare(`INSERT INTO improvement_proposals (id, learning_cycle_id, proposal_type, target_key, status, rationale_json) VALUES (?, 'lc_test', 'prompt', 'ceo', 'simulating', ?)`)
      .run(proposalId, JSON.stringify({ reason: 'test' }));
    db.prepare(`INSERT INTO prompt_versions (id, target_key, version_label, status, content, proposal_id) VALUES (?, 'ceo', 'v2', 'candidate', 'candidate content', ?)`)
      .run(`pv_${proposalId}`, proposalId);
    db.close();
  }

  it('uses a schema-allowed approval type and requires approval before release', async () => {
    const proposalId = 'ip_release_test';
    await setupProposal(proposalId);
    const gate = new ReleaseGate();

    const pending = await gate.processSimulation(proposalId, { improved: true, delta: 0.1 });
    expect(pending.status).toBe('pending_approval');
    const approvalId = (pending as { approvalId: string }).approvalId;
    const db = getDb();
    const approval = db.prepare(`SELECT approval_type, status FROM approvals WHERE id = ?`).get(approvalId) as { approval_type: string; status: string };
    expect(approval.approval_type).toBe('merge');
    expect(approval.status).toBe('pending');
    db.close();

    await expect(gate.release(proposalId)).rejects.toBeInstanceOf(ReleaseGateError);
    await expect(gate.release(proposalId)).rejects.toMatchObject({ status: 409 });

    const db2 = getDb();
    db2.prepare(`UPDATE approvals SET status = 'approved' WHERE id = ?`).run(approvalId);
    db2.close();

    const released = await gate.release(proposalId);
    expect(released.success).toBe(true);
    const db3 = getDb();
    const version = db3.prepare(`SELECT status FROM prompt_versions WHERE id = ?`).get(`pv_${proposalId}`) as { status: string };
    const prop = db3.prepare(`SELECT status, released_at FROM improvement_proposals WHERE id = ?`).get(proposalId) as { status: string; released_at: string | null };
    db3.close();
    expect(version.status).toBe('active');
    expect(prop.status).toBe('released');
    expect(prop.released_at).toBeTruthy();
  });

  it('returns HTTP 409 from the learning route when not approved', async () => {
    const proposalId = 'ip_route_test';
    const db = getDb();
    db.prepare(`INSERT OR IGNORE INTO learning_cycles (id, status) VALUES ('lc_test', 'running')`).run();
    db.prepare(`INSERT INTO improvement_proposals (id, learning_cycle_id, proposal_type, target_key, status, rationale_json) VALUES (?, 'lc_test', 'prompt', 'ceo', 'pending_approval', '{}')`)
      .run(proposalId);
    db.prepare(`INSERT INTO prompt_versions (id, target_key, version_label, status, content, proposal_id) VALUES (?, 'ceo', 'v3', 'candidate', 'content', ?)`)
      .run(`pv_${proposalId}`, proposalId);
    db.close();

    const url = new URL(`http://localhost/api/learning/proposals/${proposalId}/release`);
    const res = await handleLearningRoutes(url, new Request(url, { method: 'POST' }));
    expect(res?.status).toBe(409);
  });
});

describe('swarm routes', () => {
  it('derives mission_summary and performs a real wallet transfer', async () => {
    const db = getDb();
    db.prepare(`INSERT INTO runs (id, org_md_hash, status, config_json) VALUES ('run_swarm_a', 'h', 'running', ?)`)
      .run(JSON.stringify({ mission: 'Swarm mission A' }));
    db.prepare(`INSERT INTO runs (id, org_md_hash, status, config_json) VALUES ('run_swarm_b', 'h', 'running', ?)`)
      .run(JSON.stringify({ mission: 'Swarm mission B' }));
    db.prepare(`INSERT INTO org_wallets (id, run_id, balance_credits) VALUES ('wal_a', 'run_swarm_a', 100)`).run();
    db.prepare(`INSERT INTO org_wallets (id, run_id, balance_credits) VALUES ('wal_b', 'run_swarm_b', 10)`).run();
    db.close();

    const walletsUrl = new URL('http://localhost/api/swarm/wallets');
    const walletsRes = await handleSwarmRoutes(walletsUrl, new Request(walletsUrl));
    expect(walletsRes?.status).toBe(200);
    const wallets = await walletsRes!.json() as Array<{ run_id: string; mission_summary: string }>;
    expect(wallets.find(w => w.run_id === 'run_swarm_a')?.mission_summary).toBe('Swarm mission A');
    expect(JSON.stringify(wallets)).not.toContain('run_config_json');

    const transferUrl = new URL('http://localhost/api/swarm/transfer');
    const bad = await handleSwarmRoutes(transferUrl, new Request(transferUrl, {
      method: 'POST',
      body: JSON.stringify({ fromRunId: 'run_swarm_a', toRunId: 'run_swarm_b', amount: 500 }),
    }));
    expect(bad?.status).toBe(400);

    const ok = await handleSwarmRoutes(transferUrl, new Request(transferUrl, {
      method: 'POST',
      body: JSON.stringify({ fromRunId: 'run_swarm_a', toRunId: 'run_swarm_b', amount: 25, memo: 'unit test' }),
    }));
    expect(ok?.status).toBe(200);
    expect(await ok!.json()).toMatchObject({ ok: true, amount: 25 });

    const db2 = getDb();
    const a = db2.prepare(`SELECT balance_credits FROM org_wallets WHERE id = 'wal_a'`).get() as { balance_credits: number };
    const b = db2.prepare(`SELECT balance_credits FROM org_wallets WHERE id = 'wal_b'`).get() as { balance_credits: number };
    const ledger = db2.prepare(`SELECT COUNT(*) AS n FROM swarm_ledgers WHERE from_wallet_id = 'wal_a'`).get() as { n: number };
    db2.close();
    expect(a.balance_credits).toBe(75);
    expect(b.balance_credits).toBe(35);
    expect(ledger.n).toBe(1);
  });
});

describe('benchmark result normalization', () => {
  it('maps orchestrator final* fields and legacy fields', () => {
    const score = { composite: 0.7, groundedness: 0.8, novelty: 0.6, consistency: 0.65, alignment: 0.55, decision: 'COMMIT' };
    const fromOrchestrator = normalizeBenchmarkResult({
      runId: 'run_1', finalOutputText: 'output', finalScore: score, totalCostUsd: 1.25,
    });
    expect(fromOrchestrator).toMatchObject({
      runId: 'run_1', outputText: 'output', costUsd: 1.25,
      score: { composite: 0.7, groundedness: 0.8, novelty: 0.6, consistency: 0.65, alignment: 0.55 },
    });

    const legacy = normalizeBenchmarkResult({ outputText: 'old', score, costUsd: 0.5 });
    expect(legacy.outputText).toBe('old');
    expect(legacy.costUsd).toBe(0.5);
    expect(() => normalizeBenchmarkResult({ finalOutputText: 'x' })).toThrow();
  });
});

describe('fact store and hybrid search', () => {
  it('detects contradictions without leaking and scopes contradictFact to the run', async () => {
    const store = new FactStore('run_fact_a');
    const a = await store.addFact({ statement: 'Cache invalidation helps performance', category: 'pattern', sourceCycle: 1, sourceType: 'test' });
    const b = await store.addFact({ statement: 'Cache invalidation never helps performance', category: 'pattern', sourceCycle: 2, sourceType: 'test' });
    const contradictions = await store.detectContradictions(3);
    expect(contradictions.some(c => (c.factA.id === a.id && c.factB.id === b.id) || (c.factA.id === b.id && c.factB.id === a.id))).toBe(true);

    const db = getDb();
    db.prepare(`INSERT INTO facts (id, run_id, statement, category, source_cycle, source_type, confidence) VALUES ('shared_fact_id', 'run_fact_b', 'Other run fact', 'pattern', 1, 'test', 0.9)`).run();
    db.close();
    store.contradictFact('shared_fact_id');
    const db2 = getDb();
    const other = db2.prepare(`SELECT confidence FROM facts WHERE id = 'shared_fact_id' AND run_id = 'run_fact_b'`).get() as { confidence: number };
    db2.close();
    expect(other.confidence).toBe(0.9);
  });

  it('redacts BM25-only transcript hits', async () => {
    process.env.AUTOORG_TRANSCRIPT_CONTENT = '1';
    const runId = 'run_hybrid_redact';
    // Split so the repository secret scanner does not flag this test fixture.
    const secret = 'sk-ant-' + 'abcdefghijklmnopqrstuvwxyz123456';
    const db = getDb();
    db.prepare(`INSERT INTO transcript_index (id, run_id, cycle_number, role, action, content, content_hash) VALUES (?, ?, 1, 'Critic', 'review', ?, ?)`)
      .run('t_hybrid_1', runId, `groundedness review leaks ${secret}`, 'hash_hybrid_1');
    db.run(`INSERT INTO transcript_fts(transcript_fts) VALUES ('rebuild')`);
    db.close();

    const results = await hybridSearch('groundedness', runId);
    expect(results.length).toBeGreaterThan(0);
    expect(JSON.stringify(results)).not.toContain(secret);
  });
});

describe('SDK endpoints', () => {
  it('calls the routes the server implements', async () => {
    const originalFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    try {
      const client = new AutoOrgClient({ baseUrl: 'http://localhost:3001', apiKey: 'test-key' });
      await client.listWorkspaces();
      await client.createWorkspace({ slug: 's', displayName: 'Workspace' });
      await client.getRunStatus('run_x');
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(seen).toEqual([
      'http://localhost:3001/api/platform/workspaces',
      'http://localhost:3001/api/platform/workspaces',
      'http://localhost:3001/api/hosted-runs/run_x',
    ]);
  });
});
