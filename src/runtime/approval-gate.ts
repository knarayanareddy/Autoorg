import { nanoid } from 'nanoid';
import { getDb } from '@/db/migrate.js';
import type { ApprovalType } from '@/types/index.js';

export interface ApprovalRequest {
  runId: string;
  cycleNumber?: number;
  approvalType: ApprovalType;
  subject: string;
  requestedBy: string;
  summary: string;
  details?: Record<string, unknown>;
}

export class ApprovalGate {
  request(req: ApprovalRequest): string {
    const id = `ap_${nanoid(8)}`;
    const db = getDb();
    db.prepare(`
      INSERT INTO approvals
        (id, run_id, cycle_number, approval_type, subject, requested_by, status, summary, details_json)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(
      id,
      req.runId,
      req.cycleNumber ?? null,
      req.approvalType,
      req.subject,
      req.requestedBy,
      req.summary,
      JSON.stringify(req.details ?? {})
    );
    db.close();
    return id;
  }

  /**
   * Returns true when a row was actually decided. Unknown IDs and rows that
   * are no longer pending change nothing and return false, so API callers can
   * distinguish 404 from 409 and a rejected approval can never be flipped back
   * to approved (OWASP A04/A01).
   */
  approve(id: string, decidedBy: string = 'human'): boolean {
    const db = getDb();
    try {
      // Mark the approval and any action it holds in one transaction so a
      // policy-held tool action becomes resumable as soon as it is approved.
      const approveTx = db.transaction(() => {
        const result = db.prepare(`
          UPDATE approvals
          SET status='approved', decided_at=datetime('now'), decided_by=?
          WHERE id=? AND status='pending'
        `).run(decidedBy, id);
        if (result.changes > 0) {
          db.prepare(`
            UPDATE action_ledger
            SET status='approved'
            WHERE approval_id=? AND status='pending_approval'
          `).run(id);
        }
        return result.changes > 0;
      });
      return approveTx.immediate();
    } finally {
      db.close();
    }
  }

  reject(id: string, decidedBy: string = 'human'): boolean {
    const db = getDb();
    try {
      // Rejecting the approval must also reject its staged pending actions in
      // the same transaction; otherwise a later approve could materialize a
      // candidate the human already rejected.
      const rejectTx = db.transaction(() => {
        const result = db.prepare(`
          UPDATE approvals
          SET status='rejected', decided_at=datetime('now'), decided_by=?
          WHERE id=? AND status='pending'
        `).run(decidedBy, id);
        if (result.changes > 0) {
          db.prepare(`
            UPDATE pending_actions
            SET status='rejected', error_text=?
            WHERE approval_id=? AND status='staged'
          `).run('approval rejected', id);
          db.prepare(`
            UPDATE action_ledger
            SET status='failed', output_json=?
            WHERE approval_id=? AND status='pending_approval'
          `).run(JSON.stringify({ error: 'approval rejected' }), id);
        }
        return result.changes > 0;
      });
      return rejectTx.immediate();
    } finally {
      db.close();
    }
  }

  findById(id: string) {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM approvals WHERE id=?`).get(id) as
      | Record<string, unknown>
      | undefined;
    db.close();
    return row;
  }

  isApproved(id: string): boolean {
    const db = getDb();
    const row = db.prepare(`
      SELECT status FROM approvals WHERE id=?
    `).get(id) as { status: string } | undefined;
    db.close();
    return row?.status === 'approved';
  }

  getPending(runId?: string) {
    const db = getDb();
    const rows = runId
      ? db.prepare(`SELECT * FROM approvals WHERE run_id=? AND status='pending' ORDER BY requested_at DESC`).all(runId)
      : db.prepare(`SELECT * FROM approvals WHERE status='pending' ORDER BY requested_at DESC`).all() as any[];
    db.close();
    return rows;
  }
}
