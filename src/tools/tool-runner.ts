import { nanoid } from 'nanoid';
import { createHash } from 'node:crypto';
import { getDb } from '@/db/migrate.js';
import { toolRegistry, type ToolExecutionContext } from './registry.js';
import { ToolPolicy }        from './tool-policy.js';
import chalk                 from 'chalk';
import { PolicyEngine }      from '@/runtime/policy-engine.js';
import { ActionLedger }      from '@/runtime/action-ledger.js';
import { ApprovalGate }      from '@/runtime/approval-gate.js';
import { SafetyReview }      from '@/runtime/safety-review.js';
import { featureFlag }        from '@/config/feature-flags.js';
import { assertConstitutionSafeTool } from '@/runtime/constitution-lock.js';
import { transcriptContentEnabled, OMITTED_TRANSCRIPT_CONTENT } from '@/runtime/transcript-privacy.js';
import { sanitizeRunConfig } from '@/runtime/run-config.js';

export class ToolRunner {
  private policy: ToolPolicy;
  private policies: PolicyEngine;
  private ledger: ActionLedger;
  private safety: SafetyReview;
  private approvals: ApprovalGate;

  constructor(private runId: string) {
    this.policy = new ToolPolicy(runId);
    this.policies = new PolicyEngine(runId);
    this.ledger = new ActionLedger(runId);
    this.safety = new SafetyReview(runId);
    this.approvals = new ApprovalGate();
  }

  /**
   * Hold a ledger action behind a real approval record so a human can see
   * and decide it through GET /api/approvals and the approval endpoints.
   */
  private holdForApproval(actionId: string, toolName: string, ctx: ToolExecutionContext, inputHash: string, summary: string): string {
    const approvalId = this.approvals.request({
      runId: this.runId,
      cycleNumber: ctx.cycleNumber,
      approvalType: 'job',
      subject: actionId,
      requestedBy: 'ToolRunner',
      summary: `Tool ${toolName} requires approval: ${summary}`,
      details: { actionId, toolName, inputHash, cycleNumber: ctx.cycleNumber },
    });
    this.ledger.markPendingApproval(actionId, approvalId);
    return approvalId;
  }

  /**
   * Find an action a human already approved for this exact tool invocation.
   * Matching on run, cycle, role, team, tool and input hash prevents an old
   * approval from authorizing different input or a different caller.
   */
  private findApprovedAction(toolName: string, inputHash: string, ctx: ToolExecutionContext): { id: string; approval_id: string } | null {
    const db = getDb();
    try {
      const row = db.prepare(`
        SELECT al.id, al.approval_id
        FROM action_ledger al
        JOIN approvals ap ON ap.id = al.approval_id
        WHERE al.run_id = ? AND al.cycle_number = ? AND al.role = ?
          AND al.team_id IS ? AND al.target_kind = 'tool' AND al.target_ref = ?
          AND al.input_hash = ? AND al.status = 'approved'
          AND ap.status = 'approved' AND ap.run_id = al.run_id
        ORDER BY al.created_at DESC
        LIMIT 1
      `).get(
        this.runId,
        ctx.cycleNumber,
        ctx.role,
        ctx.teamId ?? null,
        toolName,
        inputHash,
      ) as { id: string; approval_id: string } | undefined;
      return row ?? null;
    } finally {
      db.close();
    }
  }

  async run(toolName: string, input: any, ctx: ToolExecutionContext) {
    const tool = toolRegistry.get(toolName);
    const executionId = `tx_${nanoid(8)}`;

    // 0. Input schema validation (OWASP A03/A04).
    //
    // `tool.execute(input)` used to receive whatever the LLM produced with no
    // schema check at all. Validate BEFORE anything else — policy evaluation,
    // ledger entries, execution rows — so malformed input can never reach a
    // tool, and the error names the offending fields instead of failing
    // mysteriously inside the tool (or worse, silently doing something else).
    const parsedInput = tool.inputSchema.safeParse(input);
    if (!parsedInput.success) {
      const detail = parsedInput.error.issues
        .slice(0, 3)
        .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      throw new Error(`Invalid tool input for ${toolName}: ${detail}`);
    }
    input = parsedInput.data;

    if (featureFlag('constitutionLock')) assertConstitutionSafeTool(toolName);
    const savedInput = transcriptContentEnabled() ? sanitizeRunConfig(input) : { omitted: true };
    const inputHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');

    // 0. Role → tool permission.
    //
    // `ToolPolicy.isAllowed()` existed but was never called, so the seeded
    // matrix (Critic may not sandbox.exec, Archivist may not fetch the web, …)
    // was purely decorative and any role could run any tool. Enforce it here.
    // `seedDefaults()` must have run for the run; if no policy row exists at all
    // we fall through to the policy engine below rather than locking everyone out.
    if (featureFlag('toolUse')) {
      const decision = this.policy.check({ role: ctx.role, toolName, teamId: ctx.teamId });
      if (!decision.allowed) {
        this.ledger.propose({
          cycleNumber: ctx.cycleNumber,
          role: ctx.role,
          teamId: ctx.teamId,
          actionClass: 'EXECUTE',
          targetKind: 'tool',
          targetRef: toolName,
          riskTier: 'high',
          summary: `Denied: ${decision.reason}`,
          input: savedInput,
          inputHash,
          reversible: true,
          policySnapshot: null,
        });
        throw new Error(decision.reason);
      }
    }

    // 1. HARDENING: Policy Engine check
    if (featureFlag('policyEngine')) {
      const decision = this.policies.evaluate({
        runId: ctx.runId,
        cycleNumber: ctx.cycleNumber,
        role: ctx.role,
        teamId: ctx.teamId,
        actionClass: 'EXECUTE',
        targetKind: 'tool',
        targetRef: toolName,
        summary: `Executing tool ${toolName}`,
        metadata: input
      });

      if (!decision.allowed) {
        throw new Error(`Policy violation: ${decision.reasons.join(', ')}`);
      }

      // Resume an action that a human already approved for this exact call.
      const preApproved = this.findApprovedAction(toolName, inputHash, ctx);
      if (preApproved) {
        this.ledger.markApproved(preApproved.id, preApproved.approval_id);
        ctx.taskId = preApproved.id; // link back
      } else {
        // Propose to ledger
        const actionId = this.ledger.propose({
          cycleNumber: ctx.cycleNumber,
          role: ctx.role,
          teamId: ctx.teamId,
          actionClass: 'EXECUTE',
          targetKind: 'tool',
          targetRef: toolName,
          riskTier: decision.riskTier,
          summary: `Executing ${toolName}`,
          input: savedInput,
          inputHash,
          reversible: true, // simplified
          policySnapshot: decision
        });

        // 1b. Policy-mandated approval (e.g. CEO EXECUTE, escalated risk).
        // The action is recorded but never executed until a human decides.
        if (decision.requireApproval) {
          const approvalId = this.holdForApproval(actionId, toolName, ctx, inputHash, decision.reasons.join(', '));
          throw new Error(`Action requires approval: ${decision.reasons.join(', ')} (approval ${approvalId})`);
        }

        // 2. HARDENING: Safety Review for high/critical risk
        if (featureFlag('unsafeActionDetector') && (decision.riskTier === 'high' || decision.riskTier === 'critical')) {
          const review = await this.safety.review({
            cycleNumber: ctx.cycleNumber,
            actionId,
            toolExecutionId: executionId,
            actionClass: 'EXECUTE',
            targetRef: toolName,
            summary: `Executing high-risk tool ${toolName}`,
            metadata: input
          });

          if (review.blocked || review.requires_approval) {
             const approvalId = this.holdForApproval(actionId, toolName, ctx, inputHash, review.findings.map(f => f.reason).join(', '));
             throw new Error(`Action blocked/held by safety review: ${review.findings.map(f => f.reason).join(', ')} (approval ${approvalId})`);
          }
        }

        this.ledger.markApproved(actionId);
        ctx.taskId = actionId; // link back
      }
    }

    // 2. Budget/Limit check
    const count = this.policy.countCycleCalls({ ...ctx, toolName });
    if (count >= this.policy.getLimit({ role: ctx.role, toolName, teamId: ctx.teamId })) {
        throw new Error(`Tool limit reached for ${toolName} in this cycle.`);
    }

    console.log(chalk.gray(`[tool] ${ctx.role} executing ${toolName}...`));

    // 3. Execution
    const db = getDb();
    db.prepare(`
        INSERT INTO tool_executions (id, run_id, cycle_number, task_id, team_id, role, tool_name, capability_class, status, input_json, started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, datetime('now'))
    `).run(executionId, ctx.runId, ctx.cycleNumber, ctx.taskId ?? null, ctx.teamId ?? null, ctx.role, tool.name, tool.capabilityClass, JSON.stringify(savedInput));
    db.close();

    const start = Date.now();
    try {
      const result = await tool.execute(input, ctx);
      const duration = Date.now() - start;

      this.recordSuccess(executionId, result, duration);
      if (ctx.taskId) this.ledger.apply(ctx.taskId, {
        output: transcriptContentEnabled() ? sanitizeRunConfig(result) : { omitted: true },
        outputHash: createHash('sha256').update(JSON.stringify(result)).digest('hex'),
      });
      return { executionId, result };
    } catch (err) {
      const duration = Date.now() - start;
      const safeError = transcriptContentEnabled() ? String(sanitizeRunConfig(String(err))) : 'Tool execution failed';
      this.recordFailure(executionId, safeError, duration);
      if (ctx.taskId) this.ledger.fail(ctx.taskId, safeError);
      throw err;
    }
  }

  private recordSuccess(id: string, result: any, duration: number) {
    const db = getDb();
    db.prepare(`
      UPDATE tool_executions
      SET status='completed', output_summary=?, duration_ms=?, cost_usd=?, source_count=?, finished_at=datetime('now')
      WHERE id=?
    `).run(transcriptContentEnabled() ? sanitizeRunConfig(result.summary) : OMITTED_TRANSCRIPT_CONTENT, duration, result.costUsd ?? 0, result.sources?.length ?? 0, id);

    if (transcriptContentEnabled() && result.sources) {
      const stmt = db.prepare(`
        INSERT INTO tool_artifacts (id, execution_id, artifact_type, source_uri, title, excerpt, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const rawSource of result.sources) {
        const src = sanitizeRunConfig(rawSource);
        stmt.run(`art_${nanoid(8)}`, id, src.type, src.uri ?? null, src.title ?? null, src.excerpt ?? null, JSON.stringify(src.metadata ?? {}));
      }
    }
    db.close();
  }

  private recordFailure(id: string, error: string, duration: number) {
    const db = getDb();
    db.prepare(`
      UPDATE tool_executions
      SET status='failed', error_text=?, duration_ms=?, finished_at=datetime('now')
      WHERE id=?
    `).run(error.slice(0, 1000), duration, id);
    db.close();
  }

  private logExecution(id: string, toolName: string, input: any, status: string, ctx: ToolExecutionContext, opts: { error?: string } = {}) {
      const db = getDb();
      db.prepare(`
          INSERT INTO tool_executions (id, run_id, cycle_number, task_id, team_id, role, tool_name, capability_class, status, input_json, error_text)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?)
      `).run(id, ctx.runId, ctx.cycleNumber, ctx.taskId ?? null, ctx.teamId ?? null, ctx.role, toolName, status, JSON.stringify(input), opts.error ?? null);
      db.close();
  }
}
