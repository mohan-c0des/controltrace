/**
 * ControlTrace v3 — Core Services Layer (WP05C)
 *
 * Implements the foundational orchestration services specified in Sections 7.1,
 * 10 (F03, F08, F14), 13 (Layers 5, 8, 9), and 15.2 (WP05):
 * 1. `AuditService` — Standardized append-only audit recording and filtered
 *    listing / JSON export across all state-changing operations.
 * 2. `ControlService` — Validated, versioned control lifecycle (create, update
 *    with immutable version snapshots, get, getVersion, list, delete, and
 *    non-persisted dry-run preview for the Control Builder).
 * 3. `IdempotencyService` — Deterministic SHA-1 write deduplication
 *    (`controlId|evaluationId|actionType|targetScope`) that returns existing
 *    created targets on repeat clicks and records partial failures honestly
 *    so retries can safely resume only failed items.
 */

import { createHash } from 'node:crypto';
import {
  evaluateControl,
  validateControl,
} from '../domain/evaluator';
import { computeIdempotencyKey } from '../domain/logic4';
import type {
  ActionRecord,
  AuditEvent,
  CollectionReport,
  Control,
  ControlPolicySource,
  ControlScope,
  EvaluationResult,
  Evidence,
  ExceptionPolicy,
  PlannedActionType,
  RuleNode,
  Severity,
  System,
} from '../domain/types';
import { normalizeAdapterError } from '../adapters/errors';
import type {
  AuditQueryFilter,
  ControlTraceRepositories,
} from '../storage/repo';

// ============================================================================
// 1. Service Error & Shared Clock Type
// ============================================================================

export class ServiceValidationError extends Error {
  public readonly issues: string[];

  constructor(message: string, issues: string[] = []) {
    super(message);
    this.name = 'ServiceValidationError';
    this.issues = issues;
  }
}

export class ServiceNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServiceNotFoundError';
  }
}

export type ClockFn = () => string;

const defaultClock: ClockFn = () => new Date().toISOString();

const CONTROL_ID_RE = /^[a-zA-Z0-9._-]{3,100}$/;

function sanitizeActor(actor: string): string {
  const trimmed = actor.trim();
  return trimmed.length > 0 ? trimmed : 'system';
}

// ============================================================================
// 2. AuditService (Section 10 F14 & Defense-in-Depth Layer 9)
// ============================================================================

export interface RecordAuditParams {
  actor: string;
  type: string;
  controlId?: string;
  evaluationId?: string;
  target?: string;
  before?: unknown;
  after?: unknown;
  at?: string;
}

export class AuditService {
  private readonly repos: ControlTraceRepositories;
  private readonly now: ClockFn;

  constructor(repos: ControlTraceRepositories, now: ClockFn = defaultClock) {
    this.repos = repos;
    this.now = now;
  }

  public async record(params: RecordAuditParams): Promise<AuditEvent> {
    return this.repos.audit.append({
      at: params.at ?? this.now(),
      actor: sanitizeActor(params.actor),
      type: params.type,
      controlId: params.controlId,
      evaluationId: params.evaluationId,
      target: params.target,
      before: params.before,
      after: params.after,
    });
  }

  public async list(filter: AuditQueryFilter = {}): Promise<AuditEvent[]> {
    return this.repos.audit.list(filter);
  }

  public async exportJson(filter: AuditQueryFilter = {}): Promise<string> {
    const events = await this.list(filter);
    return JSON.stringify(
      {
        exportedAt: this.now(),
        siteId: this.repos.siteId,
        count: events.length,
        events,
      },
      null,
      2
    );
  }
}

// ============================================================================
// 3. ControlService (Versioned Controls & Builder Dry-Run — F03)
// ============================================================================

export const DEFAULT_EXCEPTION_POLICY: ExceptionPolicy = {
  allowExceptions: true,
  requireDistinctApprover: true,
  maxDurationDays: 30,
  expiringSoonDays: 14,
};

export interface CreateControlInput {
  /** Optional explicit stable ID (validated against safe segment pattern). */
  id?: string;
  name: string;
  statement: string;
  policy?: ControlPolicySource;
  owner?: string;
  severity: Severity;
  reviewWindowDays: number;
  scope: ControlScope;
  rules: RuleNode;
  exceptionPolicy?: Partial<ExceptionPolicy>;
  allowEmptyPopulation?: boolean;
  unknownThresholdRatio?: number;
  scheduledDriftEnabled?: boolean;
  driftTrackingIssueKey?: string;
}

export interface UpdateControlInput {
  name?: string;
  statement?: string;
  /** Pass `null` to explicitly unlink the Confluence policy source. */
  policy?: ControlPolicySource | null;
  owner?: string;
  severity?: Severity;
  reviewWindowDays?: number;
  scope?: ControlScope;
  rules?: RuleNode;
  exceptionPolicy?: Partial<ExceptionPolicy>;
  allowEmptyPopulation?: boolean;
  unknownThresholdRatio?: number;
  scheduledDriftEnabled?: boolean;
  driftTrackingIssueKey?: string;
}

function generateControlId(name: string, nowIso: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  const hash = createHash('sha1')
    .update(`${name}|${nowIso}`, 'utf8')
    .digest('hex')
    .slice(0, 8);
  return `ctl_${slug || 'control'}_${hash}`;
}

function summarizeControlForAudit(control: Control): Record<string, unknown> {
  return {
    id: control.id,
    name: control.name,
    version: control.version,
    severity: control.severity,
    reviewWindowDays: control.reviewWindowDays,
    owner: control.owner,
    policyPageId: control.policy?.pageId,
    scope: control.scope,
    allowEmptyPopulation: control.allowEmptyPopulation,
  };
}

export class ControlService {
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

  public async get(controlId: string): Promise<Control | null> {
    return this.repos.controls.get(controlId);
  }

  public async getOrThrow(controlId: string): Promise<Control> {
    const found = await this.get(controlId);
    if (!found) {
      throw new ServiceNotFoundError(`Control "${controlId}" not found.`);
    }
    return found;
  }

  public async getVersion(
    controlId: string,
    version: number
  ): Promise<Control | null> {
    return this.repos.controls.getVersion(controlId, version);
  }

  public async list(): Promise<Control[]> {
    return this.repos.controls.list();
  }

  /**
   * Validate and create a new version-1 Control.
   * Rejects duplicate IDs and structurally invalid rule trees.
   */
  public async create(
    input: CreateControlInput,
    actor: string
  ): Promise<Control> {
    const timestamp = this.now();
    const id = input.id?.trim() || generateControlId(input.name, timestamp);

    if (!CONTROL_ID_RE.test(id)) {
      throw new ServiceValidationError(
        `Invalid control ID "${id}". Use 3-100 alphanumeric, dot, dash, or underscore characters.`,
        ['Invalid control ID format.']
      );
    }

    const existing = await this.repos.controls.get(id);
    if (existing) {
      throw new ServiceValidationError(
        `Control "${id}" already exists. Use update() to create a new version.`,
        [`Duplicate control ID "${id}".`]
      );
    }

    const control: Control = {
      id,
      name: input.name.trim(),
      statement: input.statement.trim(),
      policy: input.policy,
      owner: input.owner?.trim() || undefined,
      severity: input.severity,
      reviewWindowDays: input.reviewWindowDays,
      scope: {
        ...input.scope,
        maxRecords:
          typeof input.scope.maxRecords === 'number' && input.scope.maxRecords > 0
            ? Math.floor(input.scope.maxRecords)
            : 200,
      },
      rules: input.rules,
      exceptionPolicy: {
        ...DEFAULT_EXCEPTION_POLICY,
        ...input.exceptionPolicy,
      },
      allowEmptyPopulation: input.allowEmptyPopulation ?? false,
      unknownThresholdRatio: input.unknownThresholdRatio,
      scheduledDriftEnabled: input.scheduledDriftEnabled ?? false,
      driftTrackingIssueKey: input.driftTrackingIssueKey?.trim() || undefined,
      createdAt: timestamp,
      updatedAt: timestamp,
      version: 1,
    };

    const issues = validateControl(control);
    if (issues.length > 0) {
      throw new ServiceValidationError(
        `Control validation failed: ${issues.join(' ')}`,
        issues
      );
    }

    const saved = await this.repos.controls.save(control);

    await this.audit.record({
      actor,
      type: 'control_created',
      controlId: saved.id,
      target: saved.id,
      after: summarizeControlForAudit(saved),
      at: timestamp,
    });

    return saved;
  }

  /**
   * Update an existing Control, incrementing `version` while preserving all
   * historical version snapshots so older evaluations stay faithful to the
   * version they evaluated (F03).
   */
  public async update(
    controlId: string,
    patch: UpdateControlInput,
    actor: string
  ): Promise<Control> {
    const existing = await this.getOrThrow(controlId);
    const timestamp = this.now();

    const nextPolicy =
      patch.policy === null
        ? undefined
        : patch.policy !== undefined
          ? patch.policy
          : existing.policy;

    const updated: Control = {
      ...existing,
      name: patch.name !== undefined ? patch.name.trim() : existing.name,
      statement:
        patch.statement !== undefined
          ? patch.statement.trim()
          : existing.statement,
      policy: nextPolicy,
      owner:
        patch.owner !== undefined
          ? patch.owner.trim() || undefined
          : existing.owner,
      severity: patch.severity ?? existing.severity,
      reviewWindowDays: patch.reviewWindowDays ?? existing.reviewWindowDays,
      scope: patch.scope ?? existing.scope,
      rules: patch.rules ?? existing.rules,
      exceptionPolicy: patch.exceptionPolicy
        ? { ...existing.exceptionPolicy, ...patch.exceptionPolicy }
        : existing.exceptionPolicy,
      allowEmptyPopulation:
        patch.allowEmptyPopulation ?? existing.allowEmptyPopulation,
      unknownThresholdRatio:
        patch.unknownThresholdRatio ?? existing.unknownThresholdRatio,
      scheduledDriftEnabled:
        patch.scheduledDriftEnabled ?? existing.scheduledDriftEnabled,
      driftTrackingIssueKey:
        patch.driftTrackingIssueKey !== undefined
          ? patch.driftTrackingIssueKey.trim() || undefined
          : existing.driftTrackingIssueKey,
      updatedAt: timestamp,
      version: existing.version + 1,
    };

    const issues = validateControl(updated);
    if (issues.length > 0) {
      throw new ServiceValidationError(
        `Control update validation failed: ${issues.join(' ')}`,
        issues
      );
    }

    const saved = await this.repos.controls.save(updated);

    const scopeChanged =
      JSON.stringify(existing.scope) !== JSON.stringify(saved.scope);

    await this.audit.record({
      actor,
      type: scopeChanged ? 'mapping_changed' : 'control_updated',
      controlId: saved.id,
      target: `${saved.id}@v${saved.version}`,
      before: summarizeControlForAudit(existing),
      after: summarizeControlForAudit(saved),
      at: timestamp,
    });

    return saved;
  }

  /**
   * Delete a Control along with its evaluation history, triage records,
   * stale marker, and Confluence evidence-page link, recording an audit event.
   */
  public async delete(controlId: string, actor: string): Promise<void> {
    const existing = await this.get(controlId);
    if (!existing) return;

    await this.repos.evaluations.deleteForControl(controlId);
    await this.repos.triage.deleteForControl(controlId);
    await this.repos.actions.deleteEvidencePageLink(controlId);
    await this.repos.jobs.clearStaleMarker(controlId);
    await this.repos.controls.delete(controlId);

    await this.audit.record({
      actor,
      type: 'control_deleted',
      controlId,
      target: controlId,
      before: summarizeControlForAudit(existing),
    });
  }

  /**
   * Run a pure, non-persisted evaluation preview against a candidate control
   * definition and a first page of real evidence (Control Builder F03).
   */
  public dryRunPreview(params: {
    control: Control;
    evidence: readonly Evidence[];
    evaluatedBy: string;
    collection?: Partial<CollectionReport>;
  }): { validationErrors: string[]; previewResult: EvaluationResult } {
    const validationErrors = validateControl(params.control);
    const collection: CollectionReport = {
      sources: params.collection?.sources ?? [],
      errors: params.collection?.errors ?? [],
      truncated: params.collection?.truncated ?? false,
      permissionNote: params.collection?.permissionNote,
      resolvedJiraIndex: params.collection?.resolvedJiraIndex,
      jiraLookupFailed: params.collection?.jiraLookupFailed,
    };

    const previewResult = evaluateControl(params.control, params.evidence, {
      now: this.now(),
      evaluatedBy: sanitizeActor(params.evaluatedBy),
      evaluationId: `dryrun_${params.control.id}`,
      collection,
      triage: {},
      exceptions: [],
    });

    return { validationErrors, previewResult };
  }
}

// ============================================================================
// 4. IdempotencyService (Safe Confirmed External Writes — F08 & Layer 7/9)
// ============================================================================

export interface IdempotentActionRequest {
  controlId: string;
  evaluationId: string;
  actionType: PlannedActionType;
  targetScope: string;
  actor: string;
  system: System;
  /** Optional precomputed idempotency key (verified against canonical hash if omitted). */
  idemKey?: string;
}

export interface IdempotentExecutionOutcome {
  reused: boolean;
  record: ActionRecord;
}

export interface ExternalWriteResult {
  targetId: string;
  targetUrl?: string;
}

export class IdempotencyService {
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

  /**
   * Execute an external write action idempotently.
   *
   * Behavior:
   * - Computes deterministic `idemKey = sha1(controlId|evaluationId|actionType|targetScope)`.
   * - If a `'created'` record already exists for `idemKey`, returns it immediately
   *   with `reused: true` without invoking `executor` (prevents duplicates on double-click).
   * - If no record exists or a previous attempt ended in `'failed'`, executes the
   *   write, persists the resulting `'created'` or `'failed'` ActionRecord, and
   *   writes an audit event. Never throws on external failure so multi-action
   *   repair plans can report accurate per-item partial failure status.
   */
  public async execute(
    request: IdempotentActionRequest,
    executor: () => Promise<ExternalWriteResult>
  ): Promise<IdempotentExecutionOutcome> {
    const idemKey =
      request.idemKey?.trim() ||
      computeIdempotencyKey(
        request.controlId,
        request.evaluationId,
        request.actionType,
        request.targetScope
      );

    const existing = await this.repos.actions.getAction(idemKey);
    if (existing && existing.status === 'created') {
      return { reused: true, record: existing };
    }

    const startedAt = this.now();
    const planned: ActionRecord = {
      idemKey,
      type: request.actionType,
      status: 'planned',
      createdAt: startedAt,
    };
    await this.repos.actions.saveAction(planned);

    try {
      const outcome = await executor();
      const createdRecord: ActionRecord = {
        idemKey,
        type: request.actionType,
        status: 'created',
        targetId: outcome.targetId,
        targetUrl: outcome.targetUrl,
        createdAt: this.now(),
      };
      await this.repos.actions.saveAction(createdRecord);

      await this.audit.record({
        actor: request.actor,
        type:
          request.actionType === 'confluence_page' ||
          request.actionType === 'confluence_update'
            ? 'evidence_package_created'
            : 'remediation_created',
        controlId: request.controlId,
        evaluationId: request.evaluationId,
        target: outcome.targetId,
        before: existing ?? undefined,
        after: createdRecord,
      });

      return { reused: false, record: createdRecord };
    } catch (caught) {
      const normalized = normalizeAdapterError(
        caught,
        request.system,
        `${request.actionType}(${request.targetScope})`
      );
      const failedRecord: ActionRecord = {
        idemKey,
        type: request.actionType,
        status: 'failed',
        error: normalized.message,
        createdAt: this.now(),
      };
      await this.repos.actions.saveAction(failedRecord);

      await this.audit.record({
        actor: request.actor,
        type: 'action_failed',
        controlId: request.controlId,
        evaluationId: request.evaluationId,
        target: request.targetScope,
        before: existing ?? undefined,
        after: failedRecord,
      });

      return { reused: false, record: failedRecord };
    }
  }
}

// ============================================================================
// 5. Core Service Bundle Factory
// ============================================================================

export interface CoreServices {
  audit: AuditService;
  controls: ControlService;
  idempotency: IdempotencyService;
}

export function createCoreServices(
  repos: ControlTraceRepositories,
  now: ClockFn = defaultClock
): CoreServices {
  const audit = new AuditService(repos, now);
  const controls = new ControlService(repos, audit, now);
  const idempotency = new IdempotencyService(repos, audit, now);
  return { audit, controls, idempotency };
}