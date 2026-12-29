import { createHmac, timingSafeEqual } from 'node:crypto';
import { getDb } from '@/db/migrate.js';
import { nanoid } from 'nanoid';

/**
 * Verify a GitHub webhook signature.
 *
 * `timingSafeEqual` THROWS when the buffers differ in length, so a malformed or
 * truncated `x-hub-signature-256` header used to turn an unauthenticated
 * endpoint into a 500. Compare lengths first and bail out cheaply.
 *
 * This mirrors `verifyGitHubSignature` in `src/integrations/webhooks.ts`; the
 * two implementations disagreed (only one had a guard), so both are now
 * length-checked.
 */
export function verifySignature(payload: string, signature: string, secret: string): boolean {
  if (!signature || !secret) return false;

  const expected = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;

  // Length check before the constant-time compare, otherwise it throws.
  if (expected.length !== signature.length) return false;

  try {
    return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(signature, 'utf8'));
  } catch {
    return false;
  }
}

/**
 * Claim a delivery id before handling it. The row starts with processed=0
 * and is marked processed only after handling succeeds, so a failed handler
 * does not make GitHub's retry look like a duplicate.
 */
function recordDelivery(opts: {
  deliveryId: string;
  eventType: string;
  action: string | null;
  repoFullName: string | null;
  payloadJson: string;
}): boolean {
  const db = getDb();
  try {
    const tx = db.transaction(() => {
      const existing = db.prepare(
        `SELECT id FROM github_events WHERE delivery_id = ? LIMIT 1`
      ).get(opts.deliveryId) as { id: string } | undefined;
      if (existing) return false;
      db.prepare(`
        INSERT INTO github_events
          (id, event_type, repo_full_name, delivery_id, action, payload_json, processed)
        VALUES (?, ?, ?, ?, ?, ?, 0)
      `).run(
        `ghe_${nanoid(10)}`,
        opts.eventType,
        opts.repoFullName,
        opts.deliveryId,
        opts.action,
        opts.payloadJson
      );
      return true;
    });
    return Boolean(tx.immediate());
  } finally {
    db.close();
  }
}

function markDeliveryProcessed(deliveryId: string): void {
  const db = getDb();
  try {
    db.prepare(`UPDATE github_events SET processed = 1 WHERE delivery_id = ?`).run(deliveryId);
  } finally {
    db.close();
  }
}

/** Release a failed claim so a GitHub redelivery can be processed. */
function releaseDelivery(deliveryId: string): void {
  const db = getDb();
  try {
    db.prepare(`DELETE FROM github_events WHERE delivery_id = ? AND processed = 0`).run(deliveryId);
  } finally {
    db.close();
  }
}

export async function handleGitHubWebhook(req: Request) {
  const signature = req.headers.get('x-hub-signature-256');
  const secret = process.env.GITHUB_WEBHOOK_SECRET;

  if (!secret) {
    // Fail closed and say why: a missing secret is a misconfiguration, not a
    // reason to accept unsigned payloads.
    return new Response('Webhook secret not configured', { status: 503 });
  }
  if (!signature) {
    return new Response('Missing signature', { status: 401 });
  }

  const body = await req.text();
  if (!verifySignature(body, signature, secret)) {
    return new Response('Invalid signature', { status: 403 });
  }

  let payload: any;
  try {
    payload = JSON.parse(body);
  } catch {
    return new Response('Malformed JSON', { status: 400 });
  }

  const event = req.headers.get('x-github-event');
  const deliveryId = req.headers.get('x-github-delivery');

  // Deduplicate redeliveries by delivery id. GitHub always sends the header;
  // when it is absent (non-GitHub callers/tests) there is nothing to dedupe.
  if (deliveryId) {
    let fresh: boolean;
    try {
      fresh = recordDelivery({
        deliveryId,
        eventType: event ?? 'unknown',
        action: typeof payload?.action === 'string' ? payload.action : null,
        repoFullName: payload?.repository?.full_name ?? null,
        payloadJson: body,
      });
    } catch (err) {
      console.error('[Webhook] Failed to record delivery:', err);
      return new Response('Delivery recording failed', { status: 503 });
    }
    if (!fresh) return new Response('Duplicate delivery', { status: 200 });
  }

  console.log(`[Webhook] Received GitHub event: ${event}`);

  let response: Response;
  try {
    if (event === 'pull_request' && payload.action === 'opened') {
       // Trigger a benchmark run for the PR
       response = await triggerProjectRun({
         mission: `Benchmark mission for PR #${payload.number}: ${payload.pull_request?.title ?? ''}. Repository: ${payload.repository?.full_name ?? 'unknown'}`,
         mode: 'benchmark',
         metadata: { pr_number: payload.number, repo: payload.repository?.full_name }
       });
    } else {
      response = new Response('Received', { status: 200 });
    }
  } catch (err) {
    console.error('[Webhook] Event handling failed:', err);
    if (deliveryId) releaseDelivery(deliveryId);
    return new Response('Webhook handling failed', { status: 500 });
  }

  if (deliveryId) markDeliveryProcessed(deliveryId);
  return response;
}

async function triggerProjectRun(opts: { mission: string; mode: string; metadata: any }) {
  const db = getDb();
  try {
    const id = `hr_${nanoid(10)}`;

    // Find a suitable workspace (simplified: find first active workspace for default tenant)
    const ws = db.prepare(`SELECT id, tenant_id FROM workspaces WHERE status = 'active' LIMIT 1`).get() as any;

    if (!ws) {
      // Non-actionable: accept the delivery so GitHub stops retrying it.
      return new Response('No active workspace; event ignored', { status: 200 });
    }

    db.prepare(`
      INSERT INTO hosted_runs (id, tenant_id, workspace_id, mode, status, request_json)
      VALUES (?, ?, ?, ?, 'queued', ?)
    `).run(id, ws.tenant_id, ws.id, opts.mode, JSON.stringify({ missionText: opts.mission, ...opts.metadata }));

    return new Response(JSON.stringify({ hostedRunId: id }), { status: 202 });
  } finally {
    db.close();
  }
}
