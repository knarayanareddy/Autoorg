import { parseJsonBody } from './route-utils.js';
import { getDb } from '@/db/migrate.js';
import { EconomicEngine } from '@/swarm/economic-engine.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function missionSummary(configJson: unknown, runId: string): string {
  if (typeof configJson === 'string' && configJson.trim()) {
    try {
      const config = JSON.parse(configJson) as { mission?: unknown };
      if (typeof config.mission === 'string' && config.mission.trim()) return config.mission.trim();
    } catch { /* malformed config — fall back to the run id */ }
  }
  return `Run ${runId}`;
}

export async function handleSwarmRoutes(url: URL, req: Request) {
  const method = req.method;

  // GET /api/swarm/graph — Message & Contract Flow
  if (url.pathname === '/api/swarm/graph' && method === 'GET') {
    const db = getDb();
    const contracts = db.prepare(`SELECT * FROM inter_org_contracts`).all();
    const messages = db.prepare(`SELECT * FROM swarm_bus_messages`).all();
    db.close();
    return json({ contracts, messages });
  }

  // GET /api/swarm/wallets — Financial overview
  if (url.pathname === '/api/swarm/wallets' && method === 'GET') {
    const db = getDb();
    // runs has no mission_summary column; derive it from config_json. Wallets
    // may also reference portfolio_runs, which does have the column.
    const rows = db.prepare(`
      SELECT w.*, r.config_json AS run_config_json, p.mission_summary AS portfolio_mission_summary
      FROM org_wallets w
      LEFT JOIN runs r ON r.id = w.run_id
      LEFT JOIN portfolio_runs p ON p.id = w.run_id
      ORDER BY w.run_id
    `).all() as Array<Record<string, unknown>>;
    db.close();
    const wallets = rows.map(({ run_config_json, portfolio_mission_summary, ...wallet }) => ({
      ...wallet,
      mission_summary: (typeof portfolio_mission_summary === 'string' && portfolio_mission_summary)
        || missionSummary(run_config_json, String(wallet.run_id ?? '')),
    }));
    return json(wallets);
  }

  // GET /api/swarm/registry — Service Catalog
  if (url.pathname === '/api/swarm/registry' && method === 'GET') {
    const db = getDb();
    const services = db.prepare(`SELECT * FROM service_registry`).all();
    db.close();
    return json(services);
  }

  // POST /api/swarm/transfer — Manual credit transfer
  if (url.pathname === '/api/swarm/transfer' && method === 'POST') {
    const body = await parseJsonBody(req) as Record<string, unknown>;
    const fromRunId = typeof body.fromRunId === 'string' ? body.fromRunId.trim() : '';
    const toRunId = typeof body.toRunId === 'string' ? body.toRunId.trim() : '';
    const amount = Number(body.amount);
    const memo = typeof body.memo === 'string' ? body.memo.slice(0, 500) : 'manual transfer';

    if (!fromRunId || !toRunId) return json({ error: 'fromRunId and toRunId are required' }, 400);
    if (fromRunId === toRunId) return json({ error: 'Cannot transfer to the same wallet' }, 400);
    if (!Number.isFinite(amount) || amount <= 0) return json({ error: 'amount must be a positive number' }, 400);

    const db = getDb();
    const sender = db.prepare(`SELECT id, balance_credits FROM org_wallets WHERE run_id = ?`).get(fromRunId) as
      { id: string; balance_credits: number } | undefined;
    const receiver = db.prepare(`SELECT id FROM org_wallets WHERE run_id = ?`).get(toRunId) as
      { id: string } | undefined;
    db.close();

    if (!sender) return json({ error: 'Sender wallet not found' }, 404);
    if (!receiver) return json({ error: 'Receiver wallet not found' }, 404);
    if (sender.balance_credits < amount) return json({ error: 'Insufficient credits' }, 400);

    try {
      await new EconomicEngine(fromRunId).transfer(toRunId, amount, memo);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Transfer failed' }, 400);
    }

    return json({ ok: true, fromRunId, toRunId, amount, memo });
  }

  return null;
}
