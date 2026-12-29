import { nanoid } from 'nanoid';
import { getDb } from '@/db/migrate.js';
import { RiskEngine, type RiskTier } from './risk-engine.js';

export type ActionClass = 'READ' | 'PROPOSE' | 'PATCH' | 'EXECUTE' | 'PUBLISH';

export interface ActionIntent {
  runId: string;
  cycleNumber: number;
  role: string;
  teamId?: string;
  actionClass: ActionClass;
  targetKind: 'tool' | 'file' | 'git' | 'api' | 'output';
  targetRef: string;
  summary: string;
  metadata?: Record<string, unknown>;
}

export interface PolicyDecision {
  allowed: boolean;
  requireApproval: boolean;
  requireReversible: boolean;
  requireProvenance: boolean;
  requireSignature: boolean;
  riskTier: RiskTier;
  matchedRule?: string;
  reasons: string[];
}

/**
 * Returns null when a selector does not match the target. A trailing `*` is
 * the only wildcard; every other selector is an exact match (the old code
 * treated every selector as a prefix, so `web.fetch` also matched
 * `web.fetch-admin`).
 */
function selectorSpecificity(selector: string, targetRef: string): { exact: number; prefixLength: number } | null {
  if (selector === '*') return { exact: 0, prefixLength: 0 };
  if (selector.endsWith('*')) {
    const prefix = selector.slice(0, -1);
    return targetRef.startsWith(prefix) ? { exact: 0, prefixLength: prefix.length } : null;
  }
  return selector === targetRef ? { exact: 1, prefixLength: targetRef.length } : null;
}

export class PolicyEngine {
  private risks = new RiskEngine();

  constructor(private runId: string) {}

  seedDefaults(teamId?: string) {
    const defaults = [
      // READ
      ['*','READ', '*', 'low', 1, 0, 0, 1, 1],

      // PROPOSE
      ['*','PROPOSE', '*', 'low', 1, 0, 0, 1, 1],

      // PATCH
      ['Engineer', 'PATCH', '*', 'medium', 1, 1, 1, 1, 1],
      ['CEO', 'PATCH', '*', 'medium', 1, 1, 1, 1, 1],

      // EXECUTE
      ['Engineer', 'EXECUTE', '*', 'medium', 1, 0, 1, 1, 1],
      ['CEO', 'EXECUTE', '*', 'high', 1, 1, 1, 1, 1],

      // PUBLISH
      ['CEO', 'PUBLISH', '*', 'high', 1, 1, 1, 1, 1],
    ] as const;

    const db = getDb();
    for (const [role, actionClass, targetSelector, riskTier, allowed, requireApproval, requireReversible, requireProvenance, requireSignature] of defaults) {
      db.prepare(`
        INSERT OR IGNORE INTO action_policies
        (id, run_id, team_id, role, action_class, target_selector, risk_tier, allowed,
         require_approval, require_reversible, require_provenance, require_signature)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        `pol_${nanoid(8)}`,
        this.runId,
        teamId ?? null,
        role,
        actionClass,
        targetSelector,
        riskTier,
        allowed,
        requireApproval,
        requireReversible,
        requireProvenance,
        requireSignature
      );
    }
    db.close();
  }

  evaluate(intent: ActionIntent): PolicyDecision {
    const inferredRisk = this.risks.classify(intent);

    const db = getDb();
    const rows = db.prepare(`
      SELECT rowid AS row_order, *
      FROM action_policies
      WHERE run_id = ?
        AND (role = ? OR role = '*')
        AND action_class = ?
        AND (team_id = ? OR team_id IS NULL)
      ORDER BY created_at DESC, rowid DESC
    `).all(
      this.runId,
      intent.role,
      intent.actionClass,
      intent.teamId ?? null,
    ) as Array<any>;
    db.close();

    // Match every candidate rule, then pick the most specific one:
    // exact role > wildcard role, exact team > any team, exact target >
    // wildcard target, longer wildcard prefix > shorter, newer > older.
    const matches = rows
      .map((row, index) => ({ row, index, specificity: selectorSpecificity(row.target_selector, intent.targetRef) }))
      .filter(candidate => candidate.specificity !== null)
      .sort((a, b) => {
        const roleRank = (b.row.role === intent.role ? 1 : 0) - (a.row.role === intent.role ? 1 : 0);
        if (roleRank !== 0) return roleRank;
        const teamRank = (b.row.team_id !== null ? 1 : 0) - (a.row.team_id !== null ? 1 : 0);
        if (teamRank !== 0) return teamRank;
        const targetRank = b.specificity!.exact - a.specificity!.exact;
        if (targetRank !== 0) return targetRank;
        const prefixRank = b.specificity!.prefixLength - a.specificity!.prefixLength;
        if (prefixRank !== 0) return prefixRank;
        return a.index - b.index; // rows are already newest-first
      });
    const rule = matches[0]?.row;

    if (!rule) {
      return {
        allowed: false,
        requireApproval: true,
        requireReversible: false,
        requireProvenance: true,
        requireSignature: true,
        riskTier: inferredRisk,
        reasons: [`No explicit policy for ${intent.role}/${intent.actionClass}/${intent.targetRef}`],
      };
    }

    const rank: Record<RiskTier, number> = { low: 1, medium: 2, high: 3, critical: 4 };
    const requiresEscalation = rank[inferredRisk] > rank[rule.risk_tier as RiskTier];

    return {
      allowed: !!rule.allowed,
      requireApproval: !!rule.require_approval || requiresEscalation || inferredRisk === 'critical',
      requireReversible: !!rule.require_reversible,
      requireProvenance: !!rule.require_provenance,
      requireSignature: !!rule.require_signature,
      riskTier: inferredRisk,
      matchedRule: rule.id,
      reasons: requiresEscalation
        ? [`Risk escalated from ${rule.risk_tier} to ${inferredRisk}`]
        : [`Matched policy ${rule.id}`],
    };
  }
}
