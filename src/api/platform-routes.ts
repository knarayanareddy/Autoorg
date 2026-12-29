import { nanoid } from 'nanoid';
import { parseJsonBody, HttpError } from './route-utils.js';
import { getDb } from '@/db/migrate.js';
import { handleGitHubWebhook } from './webhooks/github.js';
import { featureFlag } from '@/config/feature-flags.js';

const ISOLATION_MODES = new Set(['directory', 'container', 'remote']);
const RUN_MODES = new Set(['single_org', 'portfolio', 'benchmark']);
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function badRequest(message: string): Response {
  return jsonResponse({ error: message }, 400);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

export async function handlePlatformRoutes(url: URL, req: Request) {
  const method = req.method;

  // GitHub Webhook
  if (url.pathname === '/api/webhooks/github') {
    if (method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
    if (!featureFlag('githubIntegration')) return new Response('GitHub integration disabled', { status: 403 });
    return handleGitHubWebhook(req);
  }

  // List Agents
  if (url.pathname === '/api/platform/agents' && method === 'GET') {
    const db = getDb();
    const rows = db.prepare(`SELECT * FROM remote_agents ORDER BY heartbeat_at DESC`).all();
    db.close();
    return jsonResponse(rows);
  }

  // List Workspaces
  if (url.pathname === '/api/platform/workspaces' && method === 'GET') {
    const db = getDb();
    const rows = db.prepare(`SELECT * FROM workspaces ORDER BY created_at DESC`).all();
    db.close();
    return jsonResponse(rows);
  }

  // Create Workspace
  if (url.pathname === '/api/platform/workspaces' && method === 'POST') {
    let body: unknown;
    try {
      body = await parseJsonBody(req);
    } catch (err) {
      if (err instanceof HttpError) return jsonResponse({ error: err.message }, err.status);
      throw err;
    }
    if (!isObject(body)) return badRequest('Request body must be a JSON object');

    const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : '';
    if (!SLUG_RE.test(slug)) {
      return badRequest('slug must be 1-63 lowercase letters, digits or hyphens');
    }
    const displayName = cleanString(body.displayName);
    if (!displayName) return badRequest('displayName is required and must be 1-200 characters');
    const tenantId = body.tenantId === undefined ? 'ten_default' : cleanString(body.tenantId);
    if (!tenantId) return badRequest('tenantId must be a non-empty string');
    const isolationMode = body.isolationMode === undefined ? 'directory' : body.isolationMode;
    if (typeof isolationMode !== 'string' || !ISOLATION_MODES.has(isolationMode)) {
      return badRequest(`isolationMode must be one of: ${[...ISOLATION_MODES].join(', ')}`);
    }
    let repoUrl: string | null = null;
    if (body.repoUrl !== undefined && body.repoUrl !== null) {
      if (typeof body.repoUrl !== 'string' || body.repoUrl.length > 500 || /[\u0000-\u001f\u007f\s]/.test(body.repoUrl)) {
        return badRequest('repoUrl must be a URL without whitespace or control characters');
      }
      repoUrl = body.repoUrl;
    }

    const id = `ws_${nanoid(12)}`;
    const rootPath = `./workspaces/${id}`;
    const db = getDb();
    try {
      const existing = db.prepare(`SELECT id FROM workspaces WHERE tenant_id = ? AND slug = ?`).get(tenantId, slug);
      if (existing) return jsonResponse({ error: 'Workspace slug already exists for this tenant' }, 409);
      db.prepare(`
        INSERT INTO workspaces (id, tenant_id, slug, display_name, isolation_mode, root_path, repo_url)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, tenantId, slug, displayName, isolationMode, rootPath, repoUrl);
      const row = db.prepare(`SELECT * FROM workspaces WHERE id = ?`).get(id);
      return jsonResponse(row, 201);
    } finally {
      db.close();
    }
  }

  // Submit Run (Hosted)
  if (url.pathname === '/api/hosted-runs' && method === 'POST') {
    let body: unknown;
    try {
      body = await parseJsonBody(req);
    } catch (err) {
      if (err instanceof HttpError) return jsonResponse({ error: err.message }, err.status);
      throw err;
    }
    if (!isObject(body)) return badRequest('Request body must be a JSON object');

    const workspaceId = cleanString(body.workspaceId);
    if (!workspaceId) return badRequest('workspaceId is required');
    const tenantId = body.tenantId === undefined ? 'ten_default' : cleanString(body.tenantId);
    if (!tenantId) return badRequest('tenantId must be a non-empty string');
    const mode = body.mode === undefined ? 'single_org' : body.mode;
    if (typeof mode !== 'string' || !RUN_MODES.has(mode)) {
      return badRequest(`mode must be one of: ${[...RUN_MODES].join(', ')}`);
    }
    const runRequest = body.request === undefined ? {} : body.request;
    if (!isObject(runRequest)) return badRequest('request must be a JSON object');

    const db = getDb();
    try {
      const workspace = db.prepare(`SELECT id FROM workspaces WHERE id = ? AND tenant_id = ?`).get(workspaceId, tenantId);
      if (!workspace) return jsonResponse({ error: 'Workspace not found for this tenant' }, 404);

      const id = `hr_${nanoid(12)}`;
      db.prepare(`
        INSERT INTO hosted_runs (id, tenant_id, workspace_id, mode, status, request_json)
        VALUES (?, ?, ?, ?, 'queued', ?)
      `).run(id, tenantId, workspaceId, mode, JSON.stringify(runRequest));
      return jsonResponse({ id }, 201);
    } finally {
      db.close();
    }
  }

  // Get Hosted Run
  if (url.pathname.startsWith('/api/hosted-runs/') && method === 'GET') {
    const id = decodeURIComponent(url.pathname.slice('/api/hosted-runs/'.length));
    if (!id || id.includes('/')) return jsonResponse({ error: 'Not found' }, 404);
    const db = getDb();
    try {
      const row = db.prepare(`SELECT * FROM hosted_runs WHERE id = ?`).get(id);
      return row ? jsonResponse(row) : jsonResponse({ error: 'Hosted run not found' }, 404);
    } finally {
      db.close();
    }
  }

  return null;
}
