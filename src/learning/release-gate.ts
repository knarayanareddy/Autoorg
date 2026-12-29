import { getDb } from '@/db/migrate.js';
import { VersionManager } from './version-manager.js';
import { ProposalManager } from './proposal-manager.js';
import { ApprovalGate } from '@/runtime/approval-gate.js';

/** Error with an HTTP status so routes can fail closed without leaking internals. */
export class ReleaseGateError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = 'ReleaseGateError';
  }
}

export class ReleaseGate {
  private versions = new VersionManager();
  private proposals = new ProposalManager();
  private approvals = new ApprovalGate();

  /**
   * Processes a simulation result and decides whether to release or request human approval.
   */
  async processSimulation(proposalId: string, simResult: { improved: boolean; delta: number }) {
    if (!simResult.improved) {
      // Automatic rejection if it regresses
      await this.proposals.updateStatus(proposalId, 'rejected');
      return { status: 'rejected', reason: 'Regression detected in simulation' };
    }

    // Since HITL is mandatory for cognitive changes (per plan), we request approval
    const db = getDb();
    const prop = db.prepare(`SELECT * FROM improvement_proposals WHERE id = ?`).get(proposalId) as any;
    db.close();
    if (!prop) throw new ReleaseGateError(`Proposal ${proposalId} not found`, 404);

    const approvalId = this.approvals.request({
      runId: prop.learning_cycle_id ?? 'learning',
      cycleNumber: 0,
      // Approvals has a CHECK constraint on allowed types: commit, push, merge,
      // ultraplan, daemon_action, job. A prompt/role release is a merge-type
      // activation, so use 'merge' instead of the invalid 'self_improvement'.
      approvalType: 'merge',
      subject: `Optimize ${prop.target_key}`,
      requestedBy: 'LearningOrchestrator',
      summary: `AI proposes optimization for ${prop.target_key}. Expected improvement: +${(simResult.delta * 100).toFixed(1)}%`,
      details: JSON.parse(prop.rationale_json)
    });

    await this.proposals.setApproval(proposalId, approvalId);

    return { status: 'pending_approval', approvalId };
  }

  /**
   * Final release step after human approval.
   */
  async release(proposalId: string) {
    const db = getDb();
    const prop = db.prepare(`SELECT * FROM improvement_proposals WHERE id = ?`).get(proposalId) as any;
    const version = db.prepare(`SELECT id FROM prompt_versions WHERE proposal_id = ?`).get(proposalId) as { id: string } | undefined;
    db.close();

    if (!prop || !version) throw new ReleaseGateError('Proposal or version missing', 404);

    if (!prop.approval_id || !this.approvals.isApproved(prop.approval_id)) {
      throw new ReleaseGateError('Proposal has not been approved', 409);
    }

    await this.versions.activate(version.id);
    await this.proposals.updateStatus(proposalId, 'released');

    const db2 = getDb();
    db2.prepare(`UPDATE improvement_proposals SET released_at = datetime('now') WHERE id = ?`).run(proposalId);
    db2.close();

    return { success: true, activatedVersion: version.id };
  }
}
