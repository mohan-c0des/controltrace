/**
 * ControlTrace v3 — Finding Triage, Exception Lifecycle & Confirmed Remediation Services (WP08A)
 *
 * Implements Sections 10 (F07, F08, F13), 13 (Defense-in-Depth Layers 5, 7, 8, 9),
 * and 15.2 (WP08) on top of tenant-isolated repositories and `IdempotencyService`:
 *
 * 1. `TriageService` (F07):
 *    - Records & clears per-finding human triage decisions (`confirm`, `accept_risk`,
 *      `false_positive`, `request_evidence`, `assign_owner`).
 *    - Computes and persists the canonical evidence `recordHash` so `false_positive`
 *      automatically reopens when underlying evidence changes on Recheck.
 *
 * 2. `ExceptionService` (F13):
 *    - Full lifecycle (`requested` -> `active` / `expiring_soon` / `expired` / `rejected` / `closed`).
 *    - Enforces each control's `exceptionPolicy` (`allowExceptions`, `requireDistinctApprover`,
 *      `maxDurationDays`, `expiringSoonDays`).
 *
 * 3. `RemediationService` (F08):
 *    - Executes confirmed two-step repair plans (`StoredDraftPlan`) produced by
 *      `draft_repair_plan` in `src/tools/contract.ts`.
 *    - Discovers Jira create metadata (`issuetypes`, create-screen fields, `issueLinkType`)
 *      dynamically so writes never hardcode IDs or fail on hidden screen fields.
 *    - Guards every Jira issue creation, Jira issue link, and Confluence evidence write
 *      through `IdempotencyService` so double-clicks and retries never create duplicates
 *      and partial failures are reported item-by-item.
 */

import { createHash } from 'node:crypto';
import {
  computeRecordHash,
  elapsedDays,
  parseTimestampMs,
} from '../domain/logic4';
import type {
  ActionRecord,
  Control,
  EvaluationResult,
  Evidence,
  ExceptionRecord,
  ExceptionStatus,
  Finding,
  TriageDecision,
  TriageDecisionKind,
} from '../domain/types';
import {
  JiraClient,
  assertValidIssueKey,
  assertValidProjectKey,
  textToAdf,
  type JiraCreateFieldMetaDto,
  type JiraIssueTypeMetaDto,
} from '../integrations/jiraClient';
import type { ControlTraceRepositories } from '../storage/repo';
import type { PlannedActionItem, StoredDraftPlan } from '../tools/contract';
import {
  AuditService,
  IdempotencyService,
  ServiceNotFoundError,
  ServiceValidationError,
  type ClockFn,
} from './core';

const defaultClock: ClockFn = () => new Date().toISOString();
const EXCEPTION_ID_RE = /^[a-zA-Z0-9._-]{3,100}$/;

function norm(value: string | undefined | null): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function sanitizeActor(actor: string): string {
  const trimmed = actor.trim();
  return trimmed.length > 0 ? trimmed : 'unknown-user';
}

function truncateText(value: string, maxLen: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen - 3)}...`;
}

// ============================================================================
// 1. TriageService (Section 10 F07)
// ============================================================================

export interface TriageFindingInput {
  controlId: string;
  findingKey: string;
  decision: TriageDecisionKind;
  reason?: string;
  expiresAt?: string;
  owner?: string;
  evaluationId?: string;
}

export class TriageService {
  private readonly repos: ControlTraceRepositories;
  private readonly audit: AuditService;
  private readonly now: ClockFn;

  constructor(
    repos: ControlTraceRepositories,
    audit: AuditService,
    now: ClockFn = defaultClock
  ) {
    this.repos = repos;
    this.audit = audit;
    this.now = now;
  }

  public async listForControl(
    controlId: string
  ): Promise<Record<string, TriageDecision>> {
    return this.repos.triage.listMap(controlId);
  }

  /**
   * Record a validated triage decision for a finding in a control's evaluation.
   * Captures the underlying evidence `recordHash` so `false_positive` stays
   * stable across unchanged rechecks and automatically reopens on real edits.
   */
  public async decide(
    input: TriageFindingInput,
    actor: string
  ): Promise<TriageDecision> {
    const control = await this.repos.controls.get(input.controlId);
    if (!control) {
      throw new ServiceNotFoundError(`Control "${input.controlId}" not found.`);
    }

    const evaluation = input.evaluationId
      ? await this.repos.evaluations.getById(control.id, input.evaluationId)
      : await this.repos.evaluations.getLatest(control.id);

    if (!evaluation) {
      throw new ServiceNotFoundError(
        `No evaluation found for control "${control.id}". Run an evaluation before triaging findings.`
      );
    }

    const finding = evaluation.findings.find((f) => f.key === input.findingKey);
    if (!finding) {
      throw new ServiceNotFoundError(
        `Finding "${input.findingKey}" was not found in evaluation "${evaluation.id}".`
      );
    }

    const nowIso = this.now();
    const issues: string[] = [];
    const reason = input.reason?.trim() || undefined;
    const owner = input.owner?.trim() || undefined;
    const expiresAt = input.expiresAt?.trim() || undefined;

    if (input.decision === 'accept_risk') {
      if (!reason) {
        issues.push('Accepting risk requires a written justification reason.');
      }
      const expMs = parseTimestampMs(expiresAt, true);
      const nowMs = parseTimestampMs(nowIso);
      if (expMs === null || nowMs === null || expMs <= nowMs) {
        issues.push('Accepting risk requires a valid future expiry date (YYYY-MM-DD or ISO-8601).');
      } else if (control.exceptionPolicy.maxDurationDays > 0) {
        const spanDays = elapsedDays(nowIso, expiresAt);
        if (spanDays !== null && spanDays > control.exceptionPolicy.maxDurationDays) {
          issues.push(
            `Accepted risk expiry exceeds the control's maximum duration of ${control.exceptionPolicy.maxDurationDays} day(s).`
          );
        }
      }
    }

    if (input.decision === 'false_positive' && !reason) {
      issues.push('Marking a finding as a false positive requires an explanation reason.');
    }

    if (input.decision === 'assign_owner' && !owner) {
      issues.push('Assigning an owner requires a non-empty owner name or account.');
    }

    if (issues.length > 0) {
      throw new ServiceValidationError(issues[0] ?? 'Invalid triage decision.', issues);
    }

    // Anchor `recordHash` to the exact evaluated evidence record when available.
    const evidence = await this.repos.evaluations.getEvidence(evaluation.id);
    const matchedRecord = evidence.find((rec) => rec.id === finding.recordId);
    const recordHash = matchedRecord
      ? computeRecordHash(matchedRecord)
      : createHash('sha1')
          .update(`${finding.key}|${finding.recordId}|${finding.explanation}`, 'utf8')
          .digest('hex');

    const previous = await this.repos.triage.get(control.id, finding.key);
    const actorClean = sanitizeActor(actor);

    const decision: TriageDecision = {
      findingKey: finding.key,
      decision: input.decision,
      reason,
      expiresAt: input.decision === 'accept_risk' ? expiresAt : undefined,
      owner,
      recordHash,
      decidedBy: actorClean,
      decidedAt: nowIso,
      evaluationId: evaluation.id,
    };

    await this.repos.triage.save(control.id, decision);

    await this.audit.record({
      actor: actorClean,
      type: 'finding_triaged',
      controlId: control.id,
      evaluationId: evaluation.id,
      target: finding.key,
      before: previous ?? undefined,
      after: decision,
      at: nowIso,
    });

    return decision;
  }

  /**
   * Remove an existing triage decision so a finding returns to `open` on Recheck.
   */
  public async clear(
    controlId: string,
    findingKey: string,
    actor: string
  ): Promise<{ cleared: boolean }> {
    const previous = await this.repos.triage.get(controlId, findingKey);
    if (!previous) {
      return { cleared: false };
    }

    await this.repos.triage.delete(controlId, findingKey);
    await this.audit.record({
      actor: sanitizeActor(actor),
      type: 'finding_triage_cleared',
      controlId,
      evaluationId: previous.evaluationId,
      target: findingKey,
      before: previous,
      at: this.now(),
    });

    return { cleared: true };
  }
}

// ============================================================================
// 2. ExceptionService (Section 10 F13)
// ============================================================================

export interface CreateExceptionInput {
  id?: string;
  controlId: string;
  scope: {
    repository?: string;
    recordIds?: string[];
  };
  reason: string;
  owner: string;
  expiresAt: string;
  compensatingControl?: string;
  sourceUrl?: string;
}

function generateExceptionId(controlId: string, nowIso: string, seed: string): string {
  const hash = createHash('sha1')
    .update(`${controlId}|${nowIso}|${seed}`, 'utf8')
    .digest('hex')
    .slice(0, 10);
  return `EXC-${hash.toUpperCase()}`;
}

/**
 * Compute the live effective status of an exception relative to `nowIso` and
 * the control's `expiringSoonDays` threshold without mutating closed/rejected states.
 */
export function computeEffectiveExceptionStatus(
  record: ExceptionRecord,
  nowIso: string,
  expiringSoonDays = 14
): ExceptionStatus {
  if (
    record.status === 'requested' ||
    record.status === 'rejected' ||
    record.status === 'closed'
  ) {
    return record.status;
  }

  const expMs = parseTimestampMs(record.expiresAt, true);
  const nowMs = parseTimestampMs(nowIso);
  if (expMs === null || nowMs === null || expMs <= nowMs) {
    return 'expired';
  }

  const remaining = elapsedDays(nowIso, record.expiresAt);
  if (remaining !== null && remaining <= Math.max(1, expiringSoonDays)) {
    return 'expiring_soon';
  }

  return 'active';
}

export class ExceptionService {
  private readonly repos: ControlTraceRepositories;
  private readonly audit: AuditService;
  private readonly now: ClockFn;

  constructor(
    repos: ControlTraceRepositories,
    audit: AuditService,
    now: ClockFn = defaultClock
  ) {
    this.repos = repos;
    this.audit = audit;
    this.now = now;
  }

  public async get(exceptionId: string): Promise<ExceptionRecord | null> {
    const rec = await this.repos.exceptions.get(exceptionId);
    if (!rec) return null;
    const control = await this.repos.controls.get(rec.controlId);
    const effective = computeEffectiveExceptionStatus(
      rec,
      this.now(),
      control?.exceptionPolicy.expiringSoonDays ?? 14
    );
    return effective === rec.status ? rec : { ...rec, status: effective };
  }

  public async list(controlId?: string): Promise<ExceptionRecord[]> {
    const records = await this.repos.exceptions.list(controlId);
    const nowIso = this.now();
    const controlCache = new Map<string, Control | null>();

    const out: ExceptionRecord[] = [];
    for (const rec of records) {
      let control = controlCache.get(rec.controlId);
      if (control === undefined) {
        control = await this.repos.controls.get(rec.controlId);
        controlCache.set(rec.controlId, control);
      }
      const effective = computeEffectiveExceptionStatus(
        rec,
        nowIso,
        control?.exceptionPolicy.expiringSoonDays ?? 14
      );
      out.push(effective === rec.status ? rec : { ...rec, status: effective });
    }

    // Newest created first for clear operator inspection
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Request a new scoped, time-bounded exception for a control.
   */
  public async create(
    input: CreateExceptionInput,
    requester: string
  ): Promise<ExceptionRecord> {
    const control = await this.repos.controls.get(input.controlId);
    if (!control) {
      throw new ServiceNotFoundError(`Control "${input.controlId}" not found.`);
    }

    if (!control.exceptionPolicy.allowExceptions) {
      throw new ServiceValidationError(
        `Control "${control.name}" does not allow exceptions under its exception policy.`,
        ['Exceptions are disabled on this control.']
      );
    }

    const nowIso = this.now();
    const issues: string[] = [];
    const reason = input.reason.trim();
    const owner = input.owner.trim();
    const expiresAt = input.expiresAt.trim();
    const repository = input.scope.repository?.trim() || undefined;
    const recordIds = (input.scope.recordIds ?? [])
      .map((s) => s.trim())
      .filter(Boolean);

    if (!reason) issues.push('Exception reason is required.');
    if (!owner) issues.push('Exception owner is required.');
    if (!repository && recordIds.length === 0) {
      issues.push('Exception scope must specify at least one recordId or repository.');
    }

    const expMs = parseTimestampMs(expiresAt, true);
    const nowMs = parseTimestampMs(nowIso);
    if (expMs === null || nowMs === null || expMs <= nowMs) {
      issues.push('Exception expiresAt must be a valid future date.');
    } else if (control.exceptionPolicy.maxDurationDays > 0) {
      const duration = elapsedDays(nowIso, expiresAt);
      if (duration !== null && duration > control.exceptionPolicy.maxDurationDays) {
        issues.push(
          `Exception duration (${Math.ceil(duration)} days) exceeds control maximum of ${control.exceptionPolicy.maxDurationDays} days.`
        );
      }
    }

    const id =
      input.id?.trim() ||
      generateExceptionId(control.id, nowIso, `${reason}|${recordIds.join(',')}`);
    if (!EXCEPTION_ID_RE.test(id)) {
      issues.push(`Invalid exception ID "${id}".`);
    } else {
      const existing = await this.repos.exceptions.get(id);
      if (existing) {
        issues.push(`Exception "${id}" already exists.`);
      }
    }

    if (issues.length > 0) {
      throw new ServiceValidationError(issues[0] ?? 'Invalid exception request.', issues);
    }

    const requesterClean = sanitizeActor(requester);
    const record: ExceptionRecord = {
      id,
      controlId: control.id,
      scope: {
        repository,
        recordIds: recordIds.length > 0 ? Array.from(new Set(recordIds)) : undefined,
      },
      reason,
      requester: requesterClean,
      owner,
      createdAt: nowIso,
      expiresAt,
      compensatingControl: input.compensatingControl?.trim() || undefined,
      sourceUrl: input.sourceUrl?.trim() || undefined,
      status: 'requested',
    };

    await this.repos.exceptions.save(record);

    await this.audit.record({
      actor: requesterClean,
      type: 'exception_created',
      controlId: control.id,
      target: record.id,
      after: record,
      at: nowIso,
    });

    return record;
  }

  /**
   * Approve a requested exception, enforcing distinct-approver separation of duties
   * whenever `control.exceptionPolicy.requireDistinctApprover` is true.
   */
  public async approve(
    exceptionId: string,
    approver: string,
    note?: string
  ): Promise<ExceptionRecord> {
    const existing = await this.repos.exceptions.get(exceptionId);
    if (!existing) {
      throw new ServiceNotFoundError(`Exception "${exceptionId}" not found.`);
    }

    const control = await this.repos.controls.get(existing.controlId);
    if (!control) {
      throw new ServiceNotFoundError(`Control "${existing.controlId}" not found.`);
    }

    const nowIso = this.now();
    const approverClean = sanitizeActor(approver);

    if (existing.status === 'rejected' || existing.status === 'closed') {
      throw new ServiceValidationError(
        `Exception "${existing.id}" is "${existing.status}" and cannot be approved.`
      );
    }

    const expMs = parseTimestampMs(existing.expiresAt, true);
    const nowMs = parseTimestampMs(nowIso);
    if (expMs === null || nowMs === null || expMs <= nowMs) {
      throw new ServiceValidationError(
        `Exception "${existing.id}" has already expired (${existing.expiresAt}) and cannot be approved.`
      );
    }

    if (
      control.exceptionPolicy.requireDistinctApprover &&
      existing.requester &&
      norm(existing.requester) === norm(approverClean)
    ) {
      throw new ServiceValidationError(
        `Self-approval is blocked: requester "${existing.requester}" cannot approve their own exception.`
      );
    }

    const remainingDays = elapsedDays(nowIso, existing.expiresAt);
    const nextStatus: ExceptionStatus =
      remainingDays !== null &&
      remainingDays <= Math.max(1, control.exceptionPolicy.expiringSoonDays || 14)
        ? 'expiring_soon'
        : 'active';

    const updated: ExceptionRecord = {
      ...existing,
      approver: approverClean,
      status: nextStatus,
    };

    await this.repos.exceptions.save(updated);

    await this.audit.record({
      actor: approverClean,
      type: 'exception_approved',
      controlId: existing.controlId,
      target: updated.id,
      before: existing,
      after: { ...updated, approvalNote: note?.trim() || undefined },
      at: nowIso,
    });

    return updated;
  }

  /**
   * Reject a pending exception request.
   */
  public async reject(
    exceptionId: string,
    actor: string,
    reason?: string
  ): Promise<ExceptionRecord> {
    const existing = await this.repos.exceptions.get(exceptionId);
    if (!existing) {
      throw new ServiceNotFoundError(`Exception "${exceptionId}" not found.`);
    }

    const nowIso = this.now();
    const actorClean = sanitizeActor(actor);
    const updated: ExceptionRecord = {
      ...existing,
      status: 'rejected',
    };

    await this.repos.exceptions.save(updated);

    await this.audit.record({
      actor: actorClean,
      type: 'exception_rejected',
      controlId: existing.controlId,
      target: updated.id,
      before: existing,
      after: { ...updated, rejectionReason: reason?.trim() || undefined },
      at: nowIso,
    });

    return updated;
  }

  /**
   * Close / revoke an exception early so affected checks resume counting on Recheck.
   */
  public async close(
    exceptionId: string,
    actor: string,
    reason?: string
  ): Promise<ExceptionRecord> {
    const existing = await this.repos.exceptions.get(exceptionId);
    if (!existing) {
      throw new ServiceNotFoundError(`Exception "${exceptionId}" not found.`);
    }

    const nowIso = this.now();
    const actorClean = sanitizeActor(actor);
    const updated: ExceptionRecord = {
      ...existing,
      status: 'closed',
    };

    await this.repos.exceptions.save(updated);

    await this.audit.record({
      actor: actorClean,
      type: 'exception_closed',
      controlId: existing.controlId,
      target: updated.id,
      before: existing,
      after: { ...updated, closeReason: reason?.trim() || undefined },
      at: nowIso,
    });

    return updated;
  }
}

// ============================================================================
// 3. RemediationService (Two-Step Confirmed Jira Writes — Section 10 F08)
// ============================================================================

/**
 * Optional hook for Confluence evidence page publishing (wired in WP10).
 * Keeps WP08 Jira remediation decoupled from Confluence REST v2 while allowing
 * mixed plans to execute seamlessly once WP10 is connected.
 */
export type ConfluenceEvidencePublisherFn = (params: {
  control: Control;
  evaluation: EvaluationResult;
  action: PlannedActionItem;
  draft: StoredDraftPlan;
  authorizedBy: string;
}) => Promise<{ targetId: string; targetUrl?: string }>;

export interface RemediationServiceOptions {
  repos: ControlTraceRepositories;
  audit: AuditService;
  idempotency: IdempotencyService;
  jiraClient?: JiraClient;
  confluencePublisher?: ConfluenceEvidencePublisherFn;
  now?: ClockFn;
}

/**
 * Extract valid Jira issue keys from normalized record IDs (e.g., `jira:KAN-12` -> `KAN-12`).
 */
function extractAffectedJiraKeys(recordIds: readonly string[]): string[] {
  const keys = new Set<string>();
  for (const raw of recordIds) {
    const candidate = raw.startsWith('jira:') ? raw.slice('jira:'.length) : raw;
    try {
      keys.add(assertValidIssueKey(candidate));
    } catch {
      // Non-Jira record ID (e.g., ledger:PR-104) — skip Jira linking cleanly.
    }
  }
  return Array.from(keys).sort();
}

function chooseDefaultIssueType(
  issueTypes: readonly JiraIssueTypeMetaDto[]
): JiraIssueTypeMetaDto | undefined {
  const nonSubtasks = issueTypes.filter((t) => !t.subtask);
  const candidates = nonSubtasks.length > 0 ? nonSubtasks : issueTypes;
  return (
    candidates.find((t) => norm(t.name) === 'task') ??
    candidates.find((t) => norm(t.name) === 'story') ??
    candidates[0]
  );
}

function buildRemediationDescription(params: {
  control: Control;
  evaluation: EvaluationResult;
  action: PlannedActionItem;
  findings: readonly Finding[];
  authorizedBy: string;
  confirmationNote?: string;
}): string {
  const lines: string[] = [
    'ControlTrace Remediation Task',
    '',
    `Control: ${params.control.name} (${params.control.id} v${params.control.version})`,
    `Statement: ${params.control.statement}`,
    `Evaluation: ${params.evaluation.id} (${params.evaluation.evaluatedAt})`,
    `Assurance State: ${params.evaluation.state} | Confidence: ${params.evaluation.confidence} | Priority: ${params.evaluation.priority}`,
    `Authorized By: ${params.authorizedBy}`,
  ];

  if (params.confirmationNote?.trim()) {
    lines.push(`Confirmation Note: ${params.confirmationNote.trim()}`);
  }

  lines.push('', 'Summary:', params.action.description);

  if (params.findings.length > 0) {
    lines.push('', `Affected Findings (${params.findings.length}):`);
    for (const f of params.findings.slice(0, 20)) {
      lines.push(`- [${f.severity.toUpperCase()}] ${f.title}: ${f.explanation}`);
    }
    if (params.findings.length > 20) {
      lines.push(`- ... and ${params.findings.length - 20} additional finding(s).`);
    }
  }

  lines.push(
    '',
    'Note: ControlTrace provides readiness evidence for human review. It is not a certification.'
  );

  return lines.join('\n');
}

export class RemediationService {
  private readonly repos: ControlTraceRepositories;
  private readonly audit: AuditService;
  private readonly idempotency: IdempotencyService;
  private readonly jiraClient?: JiraClient;
  private readonly confluencePublisher?: ConfluenceEvidencePublisherFn;
  private readonly now: ClockFn;

  constructor(options: RemediationServiceOptions) {
    this.repos = options.repos;
    this.audit = options.audit;
    this.idempotency = options.idempotency;
    this.jiraClient = options.jiraClient;
    this.confluencePublisher = options.confluencePublisher;
    this.now = options.now ?? defaultClock;
  }

  /**
   * Execute a previously saved `StoredDraftPlan` after explicit human confirmation.
   *
   * Safety guarantees:
   * - Every external write passes through `IdempotencyService.execute()` with a
   *   deterministic SHA-1 key so repeated confirmations never create duplicates.
   * - Dynamically discovers Jira project issue types, create-screen fields, and
   *   issue link types to avoid hardcoded IDs or HTTP 400 screen-field rejections.
   * - Returns per-item `ActionRecord` outcomes (including linked Jira issues) so
   *   partial failures are reported honestly and failed items can be retried cleanly.
   */
  public async executeRepairPlan(
    draft: StoredDraftPlan,
    authorization: { authorizedBy: string; confirmationNote?: string }
  ): Promise<ActionRecord[]> {
    const actor = sanitizeActor(authorization.authorizedBy);
    const control = await this.repos.controls.get(draft.plan.controlId);
    if (!control) {
      throw new ServiceNotFoundError(`Control "${draft.plan.controlId}" not found.`);
    }

    const evaluation = await this.repos.evaluations.getById(
      control.id,
      draft.plan.evaluationId
    );
    if (!evaluation) {
      throw new ServiceNotFoundError(
        `Evaluation "${draft.plan.evaluationId}" not found for control "${control.id}".`
      );
    }

    await this.audit.record({
      actor,
      type: 'repair_plan_confirmed',
      controlId: control.id,
      evaluationId: evaluation.id,
      target: draft.plan.planId,
      after: {
        actionCount: draft.plan.actions.length,
        confirmationNote: authorization.confirmationNote?.trim() || undefined,
      },
      at: this.now(),
    });

    const results: ActionRecord[] = [];
    const findingsByKey = new Map<string, Finding>(
      evaluation.findings.map((f) => [f.key, f])
    );

    // Cache Jira create metadata and link types per execution pass.
    const issueTypeCache = new Map<string, JiraIssueTypeMetaDto | undefined>();
    const createFieldsCache = new Map<string, Set<string> | null>();
    let preferredLinkTypeName: string | undefined;
    let linkTypesLoaded = false;

    const resolveJiraIssueTypeAndFields = async (
      projectKey: string
    ): Promise<{
      issueType?: JiraIssueTypeMetaDto;
      screenFieldIds: Set<string> | null;
    }> => {
      if (!this.jiraClient) {
        return { issueType: undefined, screenFieldIds: null };
      }

      if (!issueTypeCache.has(projectKey)) {
        try {
          const types = await this.jiraClient.listIssueTypesForProject(projectKey);
          issueTypeCache.set(projectKey, chooseDefaultIssueType(types));
        } catch {
          issueTypeCache.set(projectKey, undefined);
        }
      }
      const issueType = issueTypeCache.get(projectKey);

      const cacheKey = `${projectKey}:${issueType?.id ?? 'default'}`;
      if (!createFieldsCache.has(cacheKey)) {
        if (issueType?.id) {
          try {
            const metaFields: JiraCreateFieldMetaDto[] =
              await this.jiraClient.listCreateFieldsForIssueType(
                projectKey,
                issueType.id
              );
            createFieldsCache.set(
              cacheKey,
              new Set(metaFields.map((f) => f.fieldId.toLowerCase()))
            );
          } catch {
            createFieldsCache.set(cacheKey, null);
          }
        } else {
          createFieldsCache.set(cacheKey, null);
        }
      }

      return {
        issueType,
        screenFieldIds: createFieldsCache.get(cacheKey) ?? null,
      };
    };

    const resolvePreferredLinkType = async (): Promise<string | undefined> => {
      if (!this.jiraClient) return undefined;
      if (linkTypesLoaded) return preferredLinkTypeName;
      linkTypesLoaded = true;
      try {
        const types = await this.jiraClient.listIssueLinkTypes();
        const relates = types.find((t) => norm(t.name) === 'relates');
        preferredLinkTypeName = relates?.name ?? types[0]?.name;
      } catch {
        preferredLinkTypeName = undefined;
      }
      return preferredLinkTypeName;
    };

    for (const action of draft.plan.actions) {
      if (action.actionType === 'jira_issue') {
        const rawProjectKey =
          action.targetProjectKey ??
          draft.targetProjectKey ??
          control.scope.jira?.projects[0];

        const outcome = await this.idempotency.execute(
          {
            controlId: control.id,
            evaluationId: evaluation.id,
            actionType: 'jira_issue',
            targetScope: `${action.ruleId ?? action.id}:${action.affectedRecordIds.join(',')}`,
            actor,
            system: 'jira',
            idemKey: action.idemKey,
          },
          async () => {
            if (!this.jiraClient) {
              throw new Error('Jira client is not configured for remediation issue creation.');
            }
            if (!rawProjectKey) {
              throw new Error(
                'Target Jira project key is required to create a remediation issue.'
              );
            }
            const projectKey = assertValidProjectKey(rawProjectKey);
            const { issueType, screenFieldIds } =
              await resolveJiraIssueTypeAndFields(projectKey);

            const matchedFindings = action.affectedFindingKeys
              .map((k) => findingsByKey.get(k))
              .filter((f): f is Finding => Boolean(f));

            const summary = truncateText(`[ControlTrace] ${action.title}`, 250);
            const descriptionText = buildRemediationDescription({
              control,
              evaluation,
              action,
              findings: matchedFindings,
              authorizedBy: actor,
              confirmationNote: authorization.confirmationNote,
            });

            const fields: Record<string, unknown> = {
              project: { key: projectKey },
              issuetype: issueType?.id
                ? { id: issueType.id }
                : { name: issueType?.name ?? 'Task' },
              summary,
              description: textToAdf(descriptionText),
            };

            const isFieldOnScreen = (fieldId: string): boolean =>
              screenFieldIds === null || screenFieldIds.has(fieldId.toLowerCase());

            if (isFieldOnScreen('labels')) {
              fields.labels = ['controltrace-remediation'];
            }
            if (draft.dueDate && isFieldOnScreen('duedate')) {
              fields.duedate = draft.dueDate;
            }

            const created = await this.jiraClient.createIssue(fields);
            return {
              targetId: created.key,
              targetUrl: this.jiraClient.buildIssueUrl(created.key, created.self),
            };
          }
        );

        results.push(outcome.record);

        // If the remediation Jira issue exists (newly created or reused), link
        // it idempotently to every affected Jira issue in scope.
        if (outcome.record.status === 'created' && outcome.record.targetId && this.jiraClient) {
          const affectedJiraKeys = extractAffectedJiraKeys(
            action.affectedRecordIds
          ).filter((k) => k !== outcome.record.targetId);

          if (affectedJiraKeys.length > 0) {
            const linkTypeName = await resolvePreferredLinkType();
            for (const affectedKey of affectedJiraKeys) {
              const linkOutcome = await this.idempotency.execute(
                {
                  controlId: control.id,
                  evaluationId: evaluation.id,
                  actionType: 'jira_link',
                  targetScope: `${outcome.record.targetId}->${affectedKey}`,
                  actor,
                  system: 'jira',
                },
                async () => {
                  if (!linkTypeName) {
                    throw new Error('No Jira issue link type is available on this site.');
                  }
                  await this.jiraClient!.createIssueLink({
                    typeName: linkTypeName,
                    inwardIssueKey: outcome.record.targetId!,
                    outwardIssueKey: affectedKey,
                  });
                  return {
                    targetId: `${outcome.record.targetId}->${affectedKey}`,
                    targetUrl: this.jiraClient!.buildIssueUrl(affectedKey),
                  };
                }
              );
              results.push(linkOutcome.record);
            }
          }
        }
        continue;
      }

      if (
        action.actionType === 'confluence_page' ||
        action.actionType === 'confluence_update'
      ) {
        const outcome = await this.idempotency.execute(
          {
            controlId: control.id,
            evaluationId: evaluation.id,
            actionType: action.actionType,
            targetScope: `space:${action.targetSpaceKey ?? draft.targetSpaceKey ?? 'default'}`,
            actor,
            system: 'confluence',
            idemKey: action.idemKey,
          },
          async () => {
            if (!this.confluencePublisher) {
              throw new Error(
                'Confluence evidence publishing is not enabled yet (scheduled for WP10). Uncheck Confluence page in the draft plan to execute Jira tasks only.'
              );
            }
            return this.confluencePublisher({
              control,
              evaluation,
              action,
              draft,
              authorizedBy: actor,
            });
          }
        );
        results.push(outcome.record);
        continue;
      }
    }

    return results;
  }
}

// ============================================================================
// 4. Unified Remediation Bundle Factory
// ============================================================================

export interface GovernanceServices {
  triage: TriageService;
  exceptions: ExceptionService;
  remediation: RemediationService;
}

export function createGovernanceServices(
  options: RemediationServiceOptions
): GovernanceServices {
  const clock = options.now ?? defaultClock;
  return {
    triage: new TriageService(options.repos, options.audit, clock),
    exceptions: new ExceptionService(options.repos, options.audit, clock),
    remediation: new RemediationService(options),
  };
}