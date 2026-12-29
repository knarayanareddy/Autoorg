import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { createHash, createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getDb } from '../src/db/migrate.ts';
import { ApprovalGate } from '../src/runtime/approval-gate.ts';
import { handleApprovalDecision } from '../src/api/approval-routes.ts';
import { ApprovalEnforcer } from '../src/runtime/approval-enforcer.ts';
import { WorkspaceLock } from '../src/runtime/workspace-lock.ts';
import { SecureAgentService } from '../src/platform/secure-agent.ts';
import { handleGitHubWebhook } from '../src/api/webhooks/github.ts';
import { ArtifactSigner } from '../src/runtime/artifact-signing.ts';
import { RedactionFilter } from '../src/runtime/redaction.ts';
import { handlePivotRoutes } from '../src/api/pivot-routes.ts';
import { PivotEngine } from '../src/runtime/pivot-engine.ts';
import { useTestDb, cleanupTestDb } from './helpers/test-db.ts';

const savedWebhookSecret = process.env.GITHUB_WEBHOOK_SECRET;
const savedSigningSecret = process.env.AUTOORG_SIGNING_SECRET;

beforeAll(async () => {
  await useTestDb('autoorg-sec-a-');
});

afterAll(() => {
  cleanupTestDb();
});

afterEach(() => {
  if (savedWebhookSecret === undefined) delete process.env.GITHUB_WEBHOOK_SECRET;
  else process.env.GITHUB_WEBHOOK_SECRET = savedWebhookSecret;
  if (savedSigningSecret === undefined) delete process.env.AUTOORG_SIGNING_SECRET;
  else process.env.AUTOORG_SIGNING_SECRET = savedSigningSecret;
});

describe('approval decision transitions', () => {
  it('rejects staged actions atomically and refuses to re-approve a rejected approval', async () => {
    const gate = new ApprovalGate();
    const approvalId = gate.request({
      runId: 'run_reject',
      cycleNumber: 1,
      approvalType: 'commit',
      subject: 'act_reject',
      requestedBy: 'test',
      summary: 'reject transition test',
    });
    const db = getDb();
    db.prepare(`
      INSERT INTO pending_actions
        (id, approval_id, run_id, cycle_number, action_type, status, artifact_path, metadata_json)
      VALUES (?, ?, ?, 1, 'commit', 'staged', '/nonexistent', '{}')
    `).run('pa_reject', approvalId, 'run_reject');
    db.close();

    const rejected = await handleApprovalDecision({ id: approvalId, action: 'reject' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.status).toBe('rejected');

    const db2 = getDb();
    const action = db2.prepare(`SELECT status FROM pending_actions WHERE id = ?`).get('pa_reject') as { status: string };
    db2.close();
    expect(action.status).toBe('rejected');

    const flipped = await handleApprovalDecision({ id: approvalId, action: 'approve' });
    expect(flipped.status).toBe(409);
    expect(gate.approve(approvalId)).toBe(false);
    expect(gate.reject(approvalId)).toBe(false);
  });

  it('scopes materialization to the approved run', async () => {
    const gate = new ApprovalGate();
    const approvalId = gate.request({
      runId: 'run_scope_a',
      cycleNumber: 1,
      approvalType: 'commit',
      subject: 'act_scope_b',
      requestedBy: 'test',
      summary: 'scope test',
    });
    expect(gate.approve(approvalId)).toBe(true);

    const db = getDb();
    db.prepare(`
      INSERT INTO pending_actions
        (id, approval_id, run_id, cycle_number, action_type, status, artifact_path, metadata_json)
      VALUES (?, ?, ?, 1, 'commit', 'staged', '/nonexistent', '{}')
    `).run('pa_scope_b', approvalId, 'run_scope_b');
    db.close();

    const materialized = await new ApprovalEnforcer('run_scope_a').materializeApprovedActions();
    expect(materialized).toEqual([]);
    const db2 = getDb();
    const action = db2.prepare(`SELECT status FROM pending_actions WHERE id = ?`).get('pa_scope_b') as { status: string };
    db2.close();
    expect(action.status).toBe('staged');
  });
});

describe('workspace lock atomicity', () => {
  it('rejects a second active holder, allows renewal by the same holder, and allows takeover after release/expiry', () => {
    const lock = new WorkspaceLock();
    lock.acquire('lock_a', 'holder_1', 'run_1');
    expect(() => lock.acquire('lock_a', 'holder_2', 'run_2')).toThrow(/already held/);
    expect(() => lock.acquire('lock_a', 'holder_1', 'run_1')).not.toThrow();
    lock.release('lock_a', 'holder_1');
    expect(() => lock.acquire('lock_a', 'holder_2', 'run_2')).not.toThrow();
    lock.release('lock_a', 'holder_2');

    lock.acquire('lock_b', 'holder_1', 'run_1', -1000);
    expect(() => lock.acquire('lock_b', 'holder_2', 'run_2')).not.toThrow();
    lock.release('lock_b', 'holder_2');
  });
});

describe('secure agent key and nonce binding', () => {
  const attacker = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const trusted = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  it('never trusts a caller key for a keyless stored agent, and pins a key only via registration', async () => {
    const db = getDb();
    db.prepare(`
      INSERT INTO remote_agents (id, status, public_key, metadata_json)
      VALUES (?, 'offline', NULL, ?)
    `).run('agent_keyless', JSON.stringify({
      pending_nonce: 'nonce_keyless',
      nonce_issued_at: new Date().toISOString(),
    }));
    db.close();

    const svc = new SecureAgentService();
    await expect(svc.getChallenge('agent_keyless')).rejects.toThrow();

    const forged = sign('sha256', Buffer.from('nonce_keyless'), attacker.privateKey).toString('hex');
    expect(await svc.verifyAndHeartbeat({
      agentId: 'agent_keyless',
      signature: forged,
      publicKey: attacker.publicKey,
    })).toBe(false);

    await svc.registerAgent({ agentId: 'agent_keyless', publicKey: trusted.publicKey });
    await expect(svc.getChallenge('agent_keyless')).resolves.toBeString();
    await expect(
      svc.registerAgent({ agentId: 'agent_keyless', publicKey: attacker.publicKey })
    ).rejects.toThrow(/different public key/);
  });

  it('rejects an expired challenge nonce', async () => {
    const svc = new SecureAgentService();
    const nonce = await svc.getChallenge('agent_keyless');
    const db = getDb();
    db.prepare(`
      UPDATE remote_agents
      SET metadata_json = json_set(metadata_json, '$.nonce_issued_at', ?)
      WHERE id = ?
    `).run(new Date(Date.now() - 10 * 60_000).toISOString(), 'agent_keyless');
    db.close();
    const signature = sign('sha256', Buffer.from(nonce), trusted.privateKey).toString('hex');
    expect(await svc.verifyAndHeartbeat({ agentId: 'agent_keyless', signature })).toBe(false);
  });
});

describe('GitHub webhook delivery dedupe', () => {
  function signedRequest(payload: unknown, deliveryId: string, event = 'pull_request') {
    const body = JSON.stringify(payload);
    const secret = 'hardening-webhook-secret';
    process.env.GITHUB_WEBHOOK_SECRET = secret;
    const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    return new Request('http://localhost/api/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signature,
        'x-github-event': event,
        'x-github-delivery': deliveryId,
      },
      body,
    });
  }

  it('records and suppresses duplicate delivery ids', async () => {
    const payload = { action: 'closed' };
    const first = await handleGitHubWebhook(signedRequest(payload, 'delivery-dup-1'));
    expect(first.status).toBe(200);
    expect(await first.text()).toBe('Received');

    const second = await handleGitHubWebhook(signedRequest(payload, 'delivery-dup-1'));
    expect(second.status).toBe(200);
    expect(await second.text()).toBe('Duplicate delivery');

    const db = getDb();
    const rows = db.prepare(`SELECT COUNT(*) AS n FROM github_events WHERE delivery_id = ?`).get('delivery-dup-1') as { n: number };
    db.close();
    expect(rows.n).toBe(1);
  });

  it('accepts an actionable delivery with no active workspace instead of returning 500', async () => {
    const res = await handleGitHubWebhook(signedRequest({
      action: 'opened',
      number: 7,
      pull_request: { title: 'Test PR' },
      repository: { full_name: 'example/repo' },
    }, 'delivery-no-ws'));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('No active workspace');
  });
});

describe('artifact signing HMAC and run scoping', () => {
  it('signs with HMAC-SHA256 and scopes verification by run id', async () => {
    process.env.AUTOORG_SIGNING_SECRET = 'hardening-signing-secret';
    const signer = new ArtifactSigner();
    const dir = mkdtempSync(path.join(tmpdir(), 'autoorg-sec-sign-'));
    try {
      const file = path.join(dir, 'artifact.md');
      writeFileSync(file, 'signed content');
      await signer.signFile({ runId: 'run_sign_a', artifactPath: file, artifactKind: 'report' });

      expect((await signer.verifyFile(file)).ok).toBe(true);
      expect((await signer.verifyFile(file, 'run_sign_a')).ok).toBe(true);
      expect((await signer.verifyFile(file, 'run_sign_other')).ok).toBe(false);

      const { digest, signature } = signer.signObject({ hello: 'world' });
      const expected = createHmac('sha256', 'hardening-signing-secret').update(digest).digest('hex');
      const legacy = createHash('sha256').update(digest + 'hardening-signing-secret').digest('hex');
      expect(signature).toBe(expected);
      expect(signature).not.toBe(legacy);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks legacy manifests and accepts re-signed artifacts', async () => {
    const secret = 'hardening-signing-secret';
    process.env.AUTOORG_SIGNING_SECRET = secret;
    const signer = new ArtifactSigner();
    const dir = mkdtempSync(path.join(tmpdir(), 'autoorg-sec-legacy-'));
    try {
      const file = path.join(dir, 'legacy.md');
      writeFileSync(file, 'legacy content');
      const digest = createHash('sha256').update('legacy content').digest('hex');
      const legacySignature = createHash('sha256').update(digest + secret).digest('hex');
      const db = getDb();
      db.prepare(`INSERT INTO artifact_manifests (id, run_id, artifact_path, artifact_kind, sha256, signature) VALUES ('am_legacy', 'run_legacy', ?, 'report', ?, ?)`)
        .run(file, digest, legacySignature);
      db.close();

      const legacyVerdict = await signer.verifyFile(file, 'run_legacy');
      expect(legacyVerdict.ok).toBe(false);
      expect(legacyVerdict.reason).toMatch(/Legacy signature scheme/);

      await signer.signFile({ runId: 'run_legacy', artifactPath: file, artifactKind: 'report' });
      expect((await signer.verifyFile(file, 'run_legacy')).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('additional redaction detectors', () => {
  it('redacts fine-grained GitHub tokens, Google keys, AWS secret keys and Slack webhooks', () => {
    const githubPat = 'github_pat_' + 'A'.repeat(22) + '_' + 'B'.repeat(59);
    const googleKey = 'AIza' + 'C'.repeat(35);
    const awsSecret = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
    // Split so the repository secret scanner does not flag this test fixture.
    const slackToken = 'xoxb-' + '1234567890-abcdefghijkl';
    // Split so the repository secret scanner does not flag this test fixture.
    const slackWebhook = 'https://hooks.slack.com/services/' + 'T00000000/B00000000/abcdefghijklmnopqrstuvwx';

    const input = `gh=${githubPat} google=${googleKey} AWS_SECRET_ACCESS_KEY=${awsSecret} slack=${slackToken} hook=${slackWebhook}`;
    const result = RedactionFilter.redactOnly(input);

    expect(result.redacted).toBe(true);
    expect(result.text).not.toContain(githubPat);
    expect(result.text).not.toContain(googleKey);
    expect(result.text).not.toContain(awsSecret);
    expect(result.text).not.toContain(slackToken);
    expect(result.text).not.toContain(slackWebhook);
    expect(result.text).toContain('[REDACTED:GITHUB_TOKEN]');
    expect(result.text).toContain('[REDACTED:GOOGLE_API_KEY]');
    expect(result.text).toContain('[REDACTED:AWS_SECRET_ACCESS_KEY]');
    expect(result.text).toContain('[REDACTED:SLACK_WEBHOOK]');
  });
});

describe('pivot approval state', () => {
  const reasoning = JSON.stringify({ suggested_role_changes: [], suggested_model_shifts: {} });
  function insertPivot(id: string, status: string) {
    const db = getDb();
    db.prepare(`
      INSERT INTO strategic_pivots
        (id, run_id, cycle_number, pivot_type, proposed_plan_md, reasoning_json, approval_status)
      VALUES (?, 'run_pivot', 1, 'major', 'plan', ?, ?)
    `).run(id, reasoning, status);
    db.close();
  }

  it('only applies pending/approved pivots and records the applied state', async () => {
    insertPivot('piv_pending', 'pending');
    insertPivot('piv_rejected', 'rejected');
    insertPivot('piv_applied', 'applied');

    const callApprove = (id: string) => handlePivotRoutes(
      new URL(`http://localhost/api/pivots/${id}/approve`),
      new Request('http://localhost/', { method: 'POST' })
    );

    expect((await callApprove('piv_rejected'))?.status).toBe(409);
    expect((await callApprove('piv_applied'))?.status).toBe(409);

    const ok = await callApprove('piv_pending');
    expect(ok?.status).toBe(200);

    const db = getDb();
    const row = db.prepare(`SELECT approval_status, applied_at FROM strategic_pivots WHERE id = ?`).get('piv_pending') as { approval_status: string; applied_at: string | null };
    db.close();
    expect(row.approval_status).toBe('applied');
    expect(row.applied_at).toBeTruthy();

    const engine = new PivotEngine('run_pivot');
    expect(await engine.applyPivot('piv_rejected')).toBe(false);
    expect(await engine.applyPivot('piv_applied')).toBe(false);
  });
});
