/**
 * ControlTrace v3 — Declarative Rule Catalogue (R01–R14) & Rule-Tree Evaluator
 *
 * Pure TypeScript module implementing every rule in the v3 catalogue with strict
 * four-outcome semantics (`pass` | `fail` | `unknown` | `not_applicable`):
 *   R01 field_required          R08 linked_item_timing
 *   R02 owner_required          R09 linked_issue_required
 *   R03 link_required           R10 reviewer_approval
 *   R04 status_allowed          R11 approval_before_merge
 *   R05 due_date_met            R12 exception_valid
 *   R06 within_sla_days         R13 checks_passed
 *   R07 freshness               R14 source_consistency
 *
 * Hard invariants:
 * - Zero Forge imports.
 * - Unknown, unreadable, or missing evidence never collapses into `pass`.
 * - Non-applicable records (kind mismatch or unmet `when` predicate) yield
 *   `not_applicable`, never `pass`.
 * - Valid exceptions overlay failed checks (`excepted: true`) while preserving
 *   the underlying failure in the data; expired or invalid exceptions fail R12
 *   and allow the original failure to count.
 */

import {
  combineGroupOutcomes,
  elapsedDays,
  evaluatePredicates,
  isFieldReadable,
  isRuleGroup,
  parseTimestampMs,
  readEvidenceField,
} from './logic4.ts';
import type {
  ChangeApproval,
  ChangeEvidence,
  CheckResult,
  CollectionReport,
  ConfluencePageEvidence,
  Control,
  Evidence,
  ExceptionRecord,
  JiraIssueEvidence,
  Outcome,
  Rule,
  RuleNode,
  SourceLink,
} from './types.ts';

export interface RuleEvalContext {
  control: Control;
  now: string;
  collection: CollectionReport;
  jiraByKey: Record<string, JiraIssueEvidence>;
  exceptions: readonly ExceptionRecord[];
}

export interface ExceptionValidation {
  status: 'none' | 'valid' | 'invalid' | 'unknown';
  exception?: ExceptionRecord;
  reason: string;
  failureCategory?:
    | 'policy_disallowed'
    | 'unapproved'
    | 'distinct_approver_required'
    | 'missing_owner'
    | 'out_of_scope'
    | 'expired'
    | 'unreadable';
}

export interface RuleTreeEvalOutput {
  outcome: Outcome;
  checks: CheckResult[];
}

// ============================================================================
// 1. Helpers for Parameters, References & Normalization
// ============================================================================

function norm(value: string | undefined | null): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function getStringParam(
  params: Rule['params'],
  key: string,
  fallback?: string
): string | undefined {
  const value = params[key];
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }
  return fallback;
}

function getNumberParam(
  params: Rule['params'],
  key: string,
  fallback: number
): number {
  const value = params[key];
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return fallback;
}

function getStringArrayParam(params: Rule['params'], key: string): string[] {
  const value = params[key];
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return [value.trim()];
  }
  return [];
}

function isValuePresent(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/**
 * Build a primary SourceLink citation for any Evidence record.
 */
export function buildRecordRef(record: Evidence): SourceLink {
  let label = record.provenance.sourceId;
  if (record.kind === 'jira_issue') {
    label = `${record.key}: ${record.summary}`;
  } else if (record.kind === 'confluence_page') {
    label = record.title;
  } else if (record.kind === 'change') {
    label = `${record.changeId} (${record.repository})`;
  } else if (record.kind === 'ledger') {
    label = `${record.recordType}:${record.subject}`;
  }

  return {
    label,
    url: record.provenance.sourceUrl,
    system: record.provenance.system,
    sourceId: record.provenance.sourceId,
  };
}

function dedupeRefs(refs: readonly SourceLink[]): SourceLink[] {
  const seen = new Set<string>();
  const out: SourceLink[] = [];
  for (const ref of refs) {
    const key = `${ref.system}|${ref.sourceId}|${ref.url ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(ref);
    }
  }
  return out;
}

function makeCheckResult(
  rule: Rule,
  record: Evidence,
  status: Outcome,
  reason: string,
  extraRefs: readonly SourceLink[] = [],
  exceptionMeta?: { excepted?: boolean; exceptionId?: string }
): CheckResult {
  const refs = dedupeRefs([buildRecordRef(record), ...extraRefs]);
  return {
    ruleId: rule.id,
    ruleType: rule.type,
    recordId: record.id,
    status,
    severity: rule.severity,
    reason,
    excepted: exceptionMeta?.excepted,
    exceptionId: exceptionMeta?.exceptionId,
    refs,
  };
}

// ============================================================================
// 2. Exception Lookup & Lifecycle Validation (Section 9.2 & F13)
// ============================================================================

function getEventTimestampForException(record: Evidence, now: string): string | undefined {
  switch (record.kind) {
    case 'change':
      return record.mergedAt ?? now;
    case 'jira_issue':
      return record.resolvedAt ?? now;
    case 'ledger':
      return record.occurredAt ?? now;
    case 'confluence_page':
      return now;
  }
}

function matchesExceptionRecordScope(
  exception: ExceptionRecord,
  record: Evidence
): boolean {
  if (exception.scope.repository) {
    if (record.kind !== 'change') return false;
    if (norm(exception.scope.repository) !== norm(record.repository)) {
      return false;
    }
  }

  if (exception.scope.recordIds && exception.scope.recordIds.length > 0) {
    const allowed = new Set(exception.scope.recordIds.map(norm));
    const candidates = [record.id, record.provenance.sourceId];
    if (record.kind === 'change') {
      candidates.push(record.changeId);
    } else if (record.kind === 'jira_issue') {
      candidates.push(record.key);
    } else if (record.kind === 'confluence_page') {
      candidates.push(record.pageId);
    }
    if (!candidates.some((c) => allowed.has(norm(c)))) {
      return false;
    }
  }

  return true;
}

/**
 * Locate any exception explicitly referenced by or scoped to a record.
 */
export function resolveRecordException(
  record: Evidence,
  exceptions: readonly ExceptionRecord[]
): { found?: ExceptionRecord; missingReferencedId?: string } {
  if (record.kind === 'change') {
    if (record.inlineException) {
      return { found: record.inlineException };
    }
    if (record.exceptionId) {
      const byId = exceptions.find((e) => norm(e.id) === norm(record.exceptionId));
      if (byId) {
        return { found: byId };
      }
      return { missingReferencedId: record.exceptionId };
    }
  }

  // Otherwise check whether an exception in the store explicitly targets this record.
  const candidates = new Set<string>([norm(record.id), norm(record.provenance.sourceId)]);
  if (record.kind === 'change') candidates.add(norm(record.changeId));
  if (record.kind === 'jira_issue') candidates.add(norm(record.key));
  if (record.kind === 'confluence_page') candidates.add(norm(record.pageId));

  const scoped = exceptions.find((ex) => {
    if (ex.scope.recordIds && ex.scope.recordIds.length > 0) {
      return ex.scope.recordIds.some((id) => candidates.has(norm(id)));
    }
    return false;
  });

  return scoped ? { found: scoped } : {};
}

/**
 * Deterministically validate whether an exception for a record is valid,
 * invalid (expired, unowned, unapproved, or out of scope), unreadable, or absent.
 */
export function validateRecordException(
  record: Evidence,
  ctx: RuleEvalContext
): ExceptionValidation {
  const lookup = resolveRecordException(record, ctx.exceptions);
  if (lookup.missingReferencedId) {
    return {
      status: 'unknown',
      reason: `Referenced exception "${lookup.missingReferencedId}" could not be read or located.`,
      failureCategory: 'unreadable',
    };
  }

  const ex = lookup.found;
  if (!ex) {
    return {
      status: 'none',
      reason: 'No exception is associated with this record.',
    };
  }

  if (!ctx.control.exceptionPolicy.allowExceptions) {
    return {
      status: 'invalid',
      exception: ex,
      reason: `Exception "${ex.id}" cannot apply because this control does not permit exceptions.`,
      failureCategory: 'policy_disallowed',
    };
  }

  if (norm(ex.controlId) !== norm(ctx.control.id)) {
    return {
      status: 'invalid',
      exception: ex,
      reason: `Exception "${ex.id}" is out of scope (targets control "${ex.controlId}", not "${ctx.control.id}").`,
      failureCategory: 'out_of_scope',
    };
  }

  if (!matchesExceptionRecordScope(ex, record)) {
    return {
      status: 'invalid',
      exception: ex,
      reason: `Exception "${ex.id}" is out of scope for record "${record.provenance.sourceId}".`,
      failureCategory: 'out_of_scope',
    };
  }

  if (ex.status === 'expired') {
    return {
      status: 'invalid',
      exception: ex,
      reason: `Exception "${ex.id}" is expired (expired at ${ex.expiresAt}).`,
      failureCategory: 'expired',
    };
  }

  if (
    ex.status === 'requested' ||
    ex.status === 'rejected' ||
    ex.status === 'closed'
  ) {
    return {
      status: 'invalid',
      exception: ex,
      reason: `Exception "${ex.id}" is not approved (current status: "${ex.status}").`,
      failureCategory: 'unapproved',
    };
  }

  if (!ex.owner || !ex.owner.trim()) {
    return {
      status: 'invalid',
      exception: ex,
      reason: `Exception "${ex.id}" is missing a named owner.`,
      failureCategory: 'missing_owner',
    };
  }

  if (ctx.control.exceptionPolicy.requireDistinctApprover) {
    if (!ex.approver || !ex.approver.trim()) {
      return {
        status: 'invalid',
        exception: ex,
        reason: `Exception "${ex.id}" is missing a named approver.`,
        failureCategory: 'unapproved',
      };
    }
    if (ex.requester && norm(ex.requester) === norm(ex.approver)) {
      return {
        status: 'invalid',
        exception: ex,
        reason: `Exception "${ex.id}" was self-approved by "${ex.approver}"; a distinct approver is required.`,
        failureCategory: 'distinct_approver_required',
      };
    }
  }

  const expiresMs = parseTimestampMs(ex.expiresAt, true);
  if (expiresMs === null) {
    return {
      status: 'invalid',
      exception: ex,
      reason: `Exception "${ex.id}" is missing a valid expiry timestamp.`,
      failureCategory: 'expired',
    };
  }

  const eventTime = getEventTimestampForException(record, ctx.now);
  const eventMs = parseTimestampMs(eventTime);
  if (eventMs === null) {
    return {
      status: 'unknown',
      exception: ex,
      reason: `Event timestamp is missing; cannot verify whether exception "${ex.id}" was unexpired at event time.`,
      failureCategory: 'unreadable',
    };
  }

  if (expiresMs <= eventMs) {
    return {
      status: 'invalid',
      exception: ex,
      reason: `Exception "${ex.id}" expired at ${ex.expiresAt}, before event time ${eventTime}.`,
      failureCategory: 'expired',
    };
  }

  return {
    status: 'valid',
    exception: ex,
    reason: `Valid exception "${ex.id}" owned by ${ex.owner}, expires ${ex.expiresAt}.`,
  };
}

// ============================================================================
// 3. Individual Rule Implementations (R01–R14)
// ============================================================================

/** R01: field_required */
function evalR01FieldRequired(
  rule: Rule,
  record: Evidence
): CheckResult {
  const field = getStringParam(rule.params, 'field');
  if (!field) {
    return makeCheckResult(rule, record, 'unknown', 'Rule misconfigured: "field" parameter is missing.');
  }

  if (!isFieldReadable(record, field)) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Field "${field}" is not readable or not available on screen for ${record.provenance.sourceId}.`
    );
  }

  const actual = readEvidenceField(record, field);
  if (!isValuePresent(actual)) {
    return makeCheckResult(
      rule,
      record,
      'fail',
      `Required field "${field}" is empty on ${record.provenance.sourceId}.`
    );
  }

  const allowedValues = getStringArrayParam(rule.params, 'allowedValues');
  if (allowedValues.length > 0) {
    const allowedSet = new Set(allowedValues.map(norm));
    const matches = Array.isArray(actual)
      ? actual.some((v) => allowedSet.has(norm(String(v))))
      : allowedSet.has(norm(String(actual)));

    if (!matches) {
      return makeCheckResult(
        rule,
        record,
        'fail',
        `Field "${field}" has value "${String(actual)}", which is outside allowed values [${allowedValues.join(', ')}].`
      );
    }
  }

  return makeCheckResult(
    rule,
    record,
    'pass',
    `Required field "${field}" is set (${String(actual)}).`
  );
}

/** R02: owner_required */
function evalR02OwnerRequired(
  rule: Rule,
  record: Evidence
): CheckResult {
  const defaultField = record.kind === 'confluence_page' ? 'owner' : 'assignee';
  const ownerField = getStringParam(rule.params, 'ownerField', defaultField) ?? defaultField;

  if (!isFieldReadable(record, ownerField)) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Owner field "${ownerField}" is unreadable on ${record.provenance.sourceId}.`
    );
  }

  const owner = readEvidenceField(record, ownerField);
  if (!isValuePresent(owner)) {
    return makeCheckResult(
      rule,
      record,
      'fail',
      `${record.provenance.sourceId} has no owner set in "${ownerField}".`
    );
  }

  return makeCheckResult(
    rule,
    record,
    'pass',
    `${record.provenance.sourceId} is owned by ${String(owner)}.`
  );
}

/** R03: link_required */
function evalR03LinkRequired(
  rule: Rule,
  record: JiraIssueEvidence
): CheckResult {
  if (!isFieldReadable(record, 'issuelinks') || !isFieldReadable(record, 'links')) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Issue links could not be retrieved for ${record.key}.`
    );
  }

  const linkType = getStringParam(rule.params, 'linkType');
  const direction = getStringParam(rule.params, 'direction', 'any') ?? 'any';
  const min = getNumberParam(rule.params, 'min', 1);
  const targetIssueType = getStringParam(rule.params, 'targetIssueType');

  let confirmedMatches = 0;
  let uncertainTypeMatches = 0;
  const matchedRefs: SourceLink[] = [];

  for (const link of record.links) {
    if (linkType && norm(linkType) !== 'any' && norm(link.type) !== norm(linkType)) {
      continue;
    }
    if (direction !== 'any' && norm(link.direction) !== norm(direction)) {
      continue;
    }

    if (targetIssueType) {
      if (!link.issueType) {
        uncertainTypeMatches += 1;
        continue;
      }
      if (norm(link.issueType) !== norm(targetIssueType)) {
        continue;
      }
    }

    confirmedMatches += 1;
    matchedRefs.push({
      label: link.key,
      system: 'jira',
      sourceId: link.key,
    });
  }

  if (confirmedMatches >= min) {
    return makeCheckResult(
      rule,
      record,
      'pass',
      `${record.key} has ${confirmedMatches} matching linked issue(s) (minimum required: ${min}).`,
      matchedRefs
    );
  }

  if (confirmedMatches + uncertainTypeMatches >= min) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `${record.key} has linked issue(s) whose target issue type could not be verified.`,
      matchedRefs
    );
  }

  const filterNote = [
    linkType && norm(linkType) !== 'any' ? `type "${linkType}"` : null,
    direction !== 'any' ? `direction "${direction}"` : null,
    targetIssueType ? `target issue type "${targetIssueType}"` : null,
  ]
    .filter(Boolean)
    .join(', ');

  return makeCheckResult(
    rule,
    record,
    'fail',
    `${record.key} has ${confirmedMatches} matching link(s) but requires at least ${min}${filterNote ? ` (${filterNote})` : ''}.`,
    matchedRefs
  );
}

/** R04: status_allowed */
function evalR04StatusAllowed(
  rule: Rule,
  record: JiraIssueEvidence
): CheckResult {
  if (!isFieldReadable(record, 'status')) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Status field is unreadable on ${record.key}.`
    );
  }
  if (!record.status || !record.status.trim()) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Status is missing on ${record.key}.`
    );
  }

  const allowedStatuses = getStringArrayParam(rule.params, 'statuses');
  const allowedCategories = getStringArrayParam(rule.params, 'categories');

  if (allowedStatuses.length === 0 && allowedCategories.length === 0) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      'Rule misconfigured: neither allowed statuses nor allowed categories were specified.'
    );
  }

  const statusMatch =
    allowedStatuses.length > 0 &&
    allowedStatuses.some((s) => norm(s) === norm(record.status));
  const categoryMatch =
    allowedCategories.length > 0 &&
    allowedCategories.some((c) => norm(c) === norm(record.statusCategory));

  if (statusMatch || categoryMatch) {
    return makeCheckResult(
      rule,
      record,
      'pass',
      `${record.key} is in allowed status "${record.status}" (${record.statusCategory}).`
    );
  }

  return makeCheckResult(
    rule,
    record,
    'fail',
    `${record.key} status "${record.status}" (${record.statusCategory}) is outside the allowed set.`
  );
}

/** R05: due_date_met */
function evalR05DueDateMet(
  rule: Rule,
  record: JiraIssueEvidence,
  ctx: RuleEvalContext
): CheckResult {
  if (!isFieldReadable(record, 'duedate') || !isFieldReadable(record, 'dueDate')) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Due date field is unreadable on ${record.key}.`
    );
  }

  const dueMs = parseTimestampMs(record.dueDate, true);
  if (dueMs === null) {
    return makeCheckResult(
      rule,
      record,
      'fail',
      `${record.key} has no due date set.`
    );
  }

  if (record.statusCategory === 'done') {
    if (
      !isFieldReadable(record, 'resolutiondate') ||
      !isFieldReadable(record, 'resolvedAt')
    ) {
      return makeCheckResult(
        rule,
        record,
        'unknown',
        `${record.key} is done, but its resolution date field is unreadable.`
      );
    }

    const resolvedMs = parseTimestampMs(record.resolvedAt);
    if (resolvedMs === null) {
      return makeCheckResult(
        rule,
        record,
        'unknown',
        `${record.key} is done, but its resolution date is missing.`
      );
    }

    if (resolvedMs <= dueMs) {
      return makeCheckResult(
        rule,
        record,
        'pass',
        `${record.key} was resolved (${record.resolvedAt}) on or before its due date (${record.dueDate}).`
      );
    }

    return makeCheckResult(
      rule,
      record,
      'fail',
      `${record.key} was resolved late (${record.resolvedAt}) after its due date (${record.dueDate}).`
    );
  }

  const nowMs = parseTimestampMs(ctx.now);
  if (nowMs === null) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      'Evaluation timestamp is invalid; cannot compare due date.'
    );
  }

  if (nowMs <= dueMs) {
    return makeCheckResult(
      rule,
      record,
      'pass',
      `${record.key} is open and not yet past its due date (${record.dueDate}).`
    );
  }

  return makeCheckResult(
    rule,
    record,
    'fail',
    `${record.key} is open and overdue (due date was ${record.dueDate}).`
  );
}

/** R06: within_sla_days */
function evalR06WithinSlaDays(
  rule: Rule,
  record: JiraIssueEvidence,
  ctx: RuleEvalContext
): CheckResult {
  const days = getNumberParam(rule.params, 'days', -1);
  if (days < 0) {
    return makeCheckResult(rule, record, 'unknown', 'Rule misconfigured: valid "days" parameter is required.');
  }

  const fromField = getStringParam(rule.params, 'from', 'createdAt') ?? 'createdAt';
  const toField = getStringParam(rule.params, 'to', 'resolvedAt') ?? 'resolvedAt';

  if (!isFieldReadable(record, fromField)) {
    return makeCheckResult(rule, record, 'unknown', `Start date field "${fromField}" is unreadable on ${record.key}.`);
  }

  const fromRaw = readEvidenceField(record, fromField);
  if (typeof fromRaw !== 'string' || !fromRaw.trim()) {
    return makeCheckResult(rule, record, 'unknown', `Required start date "${fromField}" is missing on ${record.key}.`);
  }

  const isTargetResolved = ['resolved', 'resolvedat', 'resolutiondate'].includes(norm(toField));
  if (isTargetResolved && record.statusCategory !== 'done') {
    const openDays = elapsedDays(fromRaw, ctx.now);
    if (openDays === null) {
      return makeCheckResult(rule, record, 'unknown', `Could not parse "${fromField}" on ${record.key}.`);
    }
    if (openDays > days) {
      return makeCheckResult(
        rule,
        record,
        'fail',
        `${record.key} has been open for ${openDays.toFixed(1)} days, exceeding the ${days}-day SLA.`
      );
    }
    return makeCheckResult(
      rule,
      record,
      'pass',
      `${record.key} is open (${openDays.toFixed(1)} days) and still within the ${days}-day SLA.`
    );
  }

  if (!isFieldReadable(record, toField)) {
    return makeCheckResult(rule, record, 'unknown', `End date field "${toField}" is unreadable on ${record.key}.`);
  }
  const toRaw = readEvidenceField(record, toField);
  if (typeof toRaw !== 'string' || !toRaw.trim()) {
    return makeCheckResult(rule, record, 'unknown', `Required end date "${toField}" is missing on ${record.key}.`);
  }

  const elapsed = elapsedDays(fromRaw, toRaw);
  if (elapsed === null) {
    return makeCheckResult(rule, record, 'unknown', `Could not parse SLA timestamps on ${record.key}.`);
  }

  if (elapsed <= days) {
    return makeCheckResult(
      rule,
      record,
      'pass',
      `${record.key} completed in ${elapsed.toFixed(1)} days (within ${days}-day SLA).`
    );
  }

  return makeCheckResult(
    rule,
    record,
    'fail',
    `${record.key} took ${elapsed.toFixed(1)} days, exceeding the ${days}-day SLA.`
  );
}

/** R07: freshness */
function evalR07Freshness(
  rule: Rule,
  record: Evidence,
  ctx: RuleEvalContext
): CheckResult {
  const defaultField =
    record.kind === 'confluence_page'
      ? 'lastUpdatedAt'
      : record.kind === 'ledger'
        ? 'occurredAt'
        : record.kind === 'jira_issue'
          ? 'updatedAt'
          : 'provenance.capturedAt';

  const dateField = getStringParam(rule.params, 'dateField', defaultField) ?? defaultField;
  const maxAgeDays = getNumberParam(rule.params, 'maxAgeDays', ctx.control.reviewWindowDays);

  if (!isFieldReadable(record, dateField)) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Date field "${dateField}" is unreadable on ${record.provenance.sourceId}.`
    );
  }

  const rawDate = readEvidenceField(record, dateField);
  if (typeof rawDate !== 'string' || !rawDate.trim()) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Freshness date "${dateField}" is missing on ${record.provenance.sourceId}.`
    );
  }

  const ageDays = elapsedDays(rawDate, ctx.now);
  if (ageDays === null) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Freshness date "${rawDate}" could not be parsed on ${record.provenance.sourceId}.`
    );
  }

  if (ageDays <= maxAgeDays) {
    return makeCheckResult(
      rule,
      record,
      'pass',
      `${record.provenance.sourceId} is ${Math.max(0, ageDays).toFixed(1)} days old (within ${maxAgeDays}-day window).`
    );
  }

  return makeCheckResult(
    rule,
    record,
    'fail',
    `${record.provenance.sourceId} is ${ageDays.toFixed(1)} days old, exceeding the ${maxAgeDays}-day freshness window.`
  );
}

/** R08: linked_item_timing */
function evalR08LinkedItemTiming(
  rule: Rule,
  record: JiraIssueEvidence,
  ctx: RuleEvalContext
): CheckResult {
  if (record.statusCategory !== 'done') {
    return makeCheckResult(
      rule,
      record,
      'not_applicable',
      `${record.key} is not yet resolved; follow-up timing does not apply yet.`
    );
  }

  if (!isFieldReadable(record, 'issuelinks') || !isFieldReadable(record, 'links')) {
    return makeCheckResult(rule, record, 'unknown', `Issue links are unreadable on ${record.key}.`);
  }

  if (!record.resolvedAt || parseTimestampMs(record.resolvedAt) === null) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `${record.key} is resolved, but its resolution timestamp is missing.`
    );
  }

  const linkType = getStringParam(rule.params, 'linkType');
  const direction = getStringParam(rule.params, 'direction', 'any') ?? 'any';
  const targetIssueType = getStringParam(rule.params, 'targetIssueType');
  const maxDaysAfterResolved = getNumberParam(rule.params, 'maxDaysAfterResolved', 14);

  const matchingLinks = record.links.filter((link) => {
    if (linkType && norm(linkType) !== 'any' && norm(link.type) !== norm(linkType)) {
      return false;
    }
    if (direction !== 'any' && norm(link.direction) !== norm(direction)) {
      return false;
    }
    if (targetIssueType && link.issueType && norm(link.issueType) !== norm(targetIssueType)) {
      return false;
    }
    return true;
  });

  if (matchingLinks.length === 0) {
    return makeCheckResult(
      rule,
      record,
      'fail',
      `${record.key} has no linked follow-up item within ${maxDaysAfterResolved} days of resolution.`
    );
  }

  let hasUnknownDate = false;
  const matchedRefs: SourceLink[] = [];

  for (const link of matchingLinks) {
    const linkedIssue = ctx.jiraByKey[link.key.toUpperCase()];
    const createdAt = link.createdAt ?? linkedIssue?.createdAt;
    matchedRefs.push({
      label: link.key,
      url: linkedIssue?.provenance.sourceUrl,
      system: 'jira',
      sourceId: link.key,
    });

    if (!createdAt) {
      hasUnknownDate = true;
      continue;
    }

    const delta = elapsedDays(record.resolvedAt, createdAt);
    if (delta === null) {
      hasUnknownDate = true;
      continue;
    }

    if (delta <= maxDaysAfterResolved) {
      return makeCheckResult(
        rule,
        record,
        'pass',
        `Linked item ${link.key} was created within ${maxDaysAfterResolved} days of ${record.key}'s resolution.`,
        matchedRefs
      );
    }
  }

  if (hasUnknownDate) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Creation timestamp was unreadable for linked item(s) on ${record.key}.`,
      matchedRefs
    );
  }

  return makeCheckResult(
    rule,
    record,
    'fail',
    `Linked follow-up item(s) on ${record.key} were created more than ${maxDaysAfterResolved} days after resolution.`,
    matchedRefs
  );
}

/** R09: linked_issue_required */
function evalR09LinkedIssueRequired(
  rule: Rule,
  record: ChangeEvidence,
  ctx: RuleEvalContext
): CheckResult {
  const min = getNumberParam(rule.params, 'min', 1);
  const requiredIssueType = getStringParam(rule.params, 'issueType');
  const requiredLabel = getStringParam(rule.params, 'label');

  const keys = record.linkedJiraKeys.map((k) => k.trim().toUpperCase()).filter(Boolean);
  if (keys.length === 0) {
    return makeCheckResult(
      rule,
      record,
      'fail',
      `${record.changeId} has no linked Jira issue key.`
    );
  }

  if (ctx.collection.jiraLookupFailed) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Jira lookup failed; cannot verify linked issue key(s) [${keys.join(', ')}] for ${record.changeId}.`
    );
  }

  const matchedRefs: SourceLink[] = [];
  let matchedCount = 0;
  const unresolvedKeys: string[] = [];

  for (const key of keys) {
    const issue = ctx.jiraByKey[key];
    if (!issue) {
      unresolvedKeys.push(key);
      continue;
    }

    if (requiredIssueType && norm(issue.issueType) !== norm(requiredIssueType)) {
      continue;
    }
    if (
      requiredLabel &&
      !issue.labels.some((lbl) => norm(lbl) === norm(requiredLabel))
    ) {
      continue;
    }

    matchedCount += 1;
    matchedRefs.push(buildRecordRef(issue));
  }

  if (matchedCount >= min) {
    return makeCheckResult(
      rule,
      record,
      'pass',
      `${record.changeId} links to ${matchedCount} verified Jira issue(s) (${matchedRefs.map((r) => r.sourceId).join(', ')}).`,
      matchedRefs
    );
  }

  if (unresolvedKeys.length > 0) {
    return makeCheckResult(
      rule,
      record,
      'fail',
      `${record.changeId} references Jira key(s) [${unresolvedKeys.join(', ')}] that did not resolve to a matching Jira issue.`
    );
  }

  return makeCheckResult(
    rule,
    record,
    'fail',
    `${record.changeId} linked Jira issue(s) [${keys.join(', ')}] did not match the required criteria.`
  );
}

function filterMatchingApprovals(
  approvals: readonly ChangeApproval[],
  rule: Rule
): ChangeApproval[] {
  const requiredReviewers = getStringArrayParam(rule.params, 'reviewers').map(norm);
  const requiredGroup = getStringParam(rule.params, 'group');

  return approvals.filter((approval) => {
    if (requiredGroup && norm(approval.group) !== norm(requiredGroup)) {
      return false;
    }
    if (
      requiredReviewers.length > 0 &&
      !requiredReviewers.includes(norm(approval.by))
    ) {
      return false;
    }
    return true;
  });
}

/** R10: reviewer_approval */
function evalR10ReviewerApproval(
  rule: Rule,
  record: ChangeEvidence
): CheckResult {
  if (record.approvals === undefined) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Approval records were absent from ${record.changeId}.`
    );
  }

  const min = getNumberParam(rule.params, 'min', 1);
  const requiredGroup = getStringParam(rule.params, 'group');
  const matching = filterMatchingApprovals(record.approvals, rule);
  const distinctReviewers = new Set(matching.map((a) => norm(a.by)).filter(Boolean));

  if (distinctReviewers.size >= min) {
    return makeCheckResult(
      rule,
      record,
      'pass',
      `${record.changeId} received ${distinctReviewers.size} required approval(s)${requiredGroup ? ` from "${requiredGroup}"` : ''}.`
    );
  }

  return makeCheckResult(
    rule,
    record,
    'fail',
    `${record.changeId} has ${distinctReviewers.size} required approval(s) (minimum ${min}${requiredGroup ? ` from "${requiredGroup}"` : ''}).`
  );
}

/** R11: approval_before_merge */
function evalR11ApprovalBeforeMerge(
  rule: Rule,
  record: ChangeEvidence
): CheckResult {
  if (record.approvals === undefined) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Approval records were absent from ${record.changeId}; cannot verify pre-merge timing.`
    );
  }

  const matching = filterMatchingApprovals(record.approvals, rule);
  if (matching.length === 0) {
    // Missing approval itself is evaluated by R10; without an approval, timing is N/A.
    return makeCheckResult(
      rule,
      record,
      'not_applicable',
      `${record.changeId} has no matching approval to compare against merge time.`
    );
  }

  const mergedMs = parseTimestampMs(record.mergedAt);
  if (mergedMs === null) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `${record.changeId} is missing a merge timestamp; cannot verify pre-merge approval timing.`
    );
  }

  let hasMissingApprovalTimestamp = false;
  let latestAfterMergeAt: string | undefined;

  for (const approval of matching) {
    const approvedMs = parseTimestampMs(approval.at);
    if (approvedMs === null) {
      hasMissingApprovalTimestamp = true;
      continue;
    }
    if (approvedMs <= mergedMs) {
      return makeCheckResult(
        rule,
        record,
        'pass',
        `${record.changeId} was approved by ${approval.by} (${approval.at}) before merge (${record.mergedAt}).`
      );
    }
    latestAfterMergeAt = approval.at;
  }

  if (hasMissingApprovalTimestamp) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `An approval timestamp is missing on ${record.changeId}; cannot confirm approval occurred before merge.`
    );
  }

  return makeCheckResult(
    rule,
    record,
    'fail',
    `${record.changeId} was approved after merge (approved ${latestAfterMergeAt}, merged ${record.mergedAt}).`
  );
}

/** R12: exception_valid */
function evalR12ExceptionValid(
  rule: Rule,
  record: Evidence,
  ctx: RuleEvalContext
): CheckResult {
  const validation = validateRecordException(record, ctx);

  if (validation.status === 'none') {
    return makeCheckResult(rule, record, 'not_applicable', validation.reason);
  }

  const extraRefs: SourceLink[] = [];
  if (validation.exception?.sourceUrl) {
    extraRefs.push({
      label: `Exception ${validation.exception.id}`,
      url: validation.exception.sourceUrl,
      system: 'ledger',
      sourceId: validation.exception.id,
    });
  }

  if (validation.status === 'unknown') {
    return makeCheckResult(rule, record, 'unknown', validation.reason, extraRefs, {
      exceptionId: validation.exception?.id,
    });
  }

  if (validation.status === 'valid') {
    return makeCheckResult(rule, record, 'pass', validation.reason, extraRefs, {
      exceptionId: validation.exception?.id,
    });
  }

  return makeCheckResult(rule, record, 'fail', validation.reason, extraRefs, {
    exceptionId: validation.exception?.id,
  });
}

/** R13: checks_passed */
function evalR13ChecksPassed(
  rule: Rule,
  record: ChangeEvidence
): CheckResult {
  if (!record.checks || record.checks.length === 0) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Automated check evidence is missing from ${record.changeId}.`
    );
  }

  const requiredNames = getStringArrayParam(rule.params, 'requiredChecks');
  if (requiredNames.length > 0) {
    const byName = new Map(record.checks.map((c) => [norm(c.name), c]));
    const failedNames: string[] = [];
    const unknownNames: string[] = [];

    for (const reqName of requiredNames) {
      const check = byName.get(norm(reqName));
      if (!check || check.status === 'pending') {
        unknownNames.push(reqName);
      } else if (check.status === 'fail') {
        failedNames.push(reqName);
      }
    }

    if (failedNames.length > 0) {
      return makeCheckResult(
        rule,
        record,
        'fail',
        `Required check(s) failed on ${record.changeId}: ${failedNames.join(', ')}.`
      );
    }
    if (unknownNames.length > 0) {
      return makeCheckResult(
        rule,
        record,
        'unknown',
        `Required check(s) missing or pending on ${record.changeId}: ${unknownNames.join(', ')}.`
      );
    }

    return makeCheckResult(
      rule,
      record,
      'pass',
      `All ${requiredNames.length} required automated check(s) passed on ${record.changeId}.`
    );
  }

  const failed = record.checks.filter((c) => c.status === 'fail').map((c) => c.name);
  if (failed.length > 0) {
    return makeCheckResult(
      rule,
      record,
      'fail',
      `Automated check(s) failed on ${record.changeId}: ${failed.join(', ')}.`
    );
  }

  const pending = record.checks.filter((c) => c.status === 'pending').map((c) => c.name);
  if (pending.length > 0) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Automated check(s) still pending on ${record.changeId}: ${pending.join(', ')}.`
    );
  }

  return makeCheckResult(
    rule,
    record,
    'pass',
    `All ${record.checks.length} automated check(s) passed on ${record.changeId}.`
  );
}

/** R14: source_consistency */
function evalR14SourceConsistency(
  rule: Rule,
  record: ChangeEvidence,
  ctx: RuleEvalContext
): CheckResult {
  const keys = record.linkedJiraKeys.map((k) => k.trim().toUpperCase()).filter(Boolean);
  if (keys.length === 0) {
    return makeCheckResult(
      rule,
      record,
      'not_applicable',
      `${record.changeId} has no linked Jira keys to cross-check for source consistency.`
    );
  }

  const hasJiraSource =
    Object.keys(ctx.jiraByKey).length > 0 ||
    ctx.collection.sources.some((s) => s.system === 'jira');

  if (ctx.collection.jiraLookupFailed || !hasJiraSource) {
    return makeCheckResult(
      rule,
      record,
      'unknown',
      `Jira side unavailable; cannot verify cross-system link consistency for ${record.changeId}.`
    );
  }

  const missingKeys: string[] = [];
  const mismatchedKeys: string[] = [];
  const verifiedRefs: SourceLink[] = [];
  const requireBackRef = rule.params.requireBackReference === true;

  for (const key of keys) {
    const issue = ctx.jiraByKey[key];
    if (!issue) {
      missingKeys.push(key);
      continue;
    }

    verifiedRefs.push(buildRecordRef(issue));

    const linkedChangeField = issue.fields.changeId ?? issue.fields.pullRequestId;
    if (typeof linkedChangeField === 'string' && linkedChangeField.trim()) {
      if (norm(linkedChangeField) !== norm(record.changeId)) {
        mismatchedKeys.push(`${key} points to ${linkedChangeField}`);
      }
    } else if (requireBackRef) {
      const mentioned =
        issue.summary.toLowerCase().includes(norm(record.changeId)) ||
        issue.labels.some((lbl) => norm(lbl) === norm(record.changeId));
      if (!mentioned) {
        mismatchedKeys.push(`${key} does not reference ${record.changeId}`);
      }
    }
  }

  if (missingKeys.length > 0 || mismatchedKeys.length > 0) {
    const details = [
      missingKeys.length > 0 ? `missing in Jira: [${missingKeys.join(', ')}]` : null,
      mismatchedKeys.length > 0 ? `disagreements: [${mismatchedKeys.join('; ')}]` : null,
    ]
      .filter(Boolean)
      .join('; ');

    return makeCheckResult(
      rule,
      record,
      'fail',
      `Source inconsistency on ${record.changeId}: ${details}.`,
      verifiedRefs
    );
  }

  return makeCheckResult(
    rule,
    record,
    'pass',
    `Jira and change evidence agree on linked issue(s) [${keys.join(', ')}].`,
    verifiedRefs
  );
}

// ============================================================================
// 4. Single-Rule Dispatcher & Recursive Rule-Tree Evaluator
// ============================================================================

/**
 * Evaluate a single leaf Rule against a single Evidence record.
 * Handles evidence-kind matching, `when` applicability predicates, and the
 * valid-exception overlay (Section 9.2).
 */
export function evaluateSingleRule(
  rule: Rule,
  record: Evidence,
  ctx: RuleEvalContext
): CheckResult {
  if (record.kind !== rule.appliesTo) {
    return makeCheckResult(
      rule,
      record,
      'not_applicable',
      `Rule "${rule.label}" applies to ${rule.appliesTo}, not ${record.kind}.`
    );
  }

  if (rule.when && rule.when.length > 0 && !evaluatePredicates(record, rule.when)) {
    return makeCheckResult(
      rule,
      record,
      'not_applicable',
      `Record ${record.provenance.sourceId} did not match applicability conditions for "${rule.label}".`
    );
  }

  let result: CheckResult;

  switch (rule.type) {
    case 'field_required':
      result = evalR01FieldRequired(rule, record);
      break;
    case 'owner_required':
      result = evalR02OwnerRequired(rule, record);
      break;
    case 'link_required':
      result =
        record.kind === 'jira_issue'
          ? evalR03LinkRequired(rule, record)
          : makeCheckResult(rule, record, 'not_applicable', 'Rule link_required applies only to jira_issue.');
      break;
    case 'status_allowed':
      result =
        record.kind === 'jira_issue'
          ? evalR04StatusAllowed(rule, record)
          : makeCheckResult(rule, record, 'not_applicable', 'Rule status_allowed applies only to jira_issue.');
      break;
    case 'due_date_met':
      result =
        record.kind === 'jira_issue'
          ? evalR05DueDateMet(rule, record, ctx)
          : makeCheckResult(rule, record, 'not_applicable', 'Rule due_date_met applies only to jira_issue.');
      break;
    case 'within_sla_days':
      result =
        record.kind === 'jira_issue'
          ? evalR06WithinSlaDays(rule, record, ctx)
          : makeCheckResult(rule, record, 'not_applicable', 'Rule within_sla_days applies only to jira_issue.');
      break;
    case 'freshness':
      result = evalR07Freshness(rule, record, ctx);
      break;
    case 'linked_item_timing':
      result =
        record.kind === 'jira_issue'
          ? evalR08LinkedItemTiming(rule, record, ctx)
          : makeCheckResult(rule, record, 'not_applicable', 'Rule linked_item_timing applies only to jira_issue.');
      break;
    case 'linked_issue_required':
      result =
        record.kind === 'change'
          ? evalR09LinkedIssueRequired(rule, record, ctx)
          : makeCheckResult(rule, record, 'not_applicable', 'Rule linked_issue_required applies only to change.');
      break;
    case 'reviewer_approval':
      result =
        record.kind === 'change'
          ? evalR10ReviewerApproval(rule, record)
          : makeCheckResult(rule, record, 'not_applicable', 'Rule reviewer_approval applies only to change.');
      break;
    case 'approval_before_merge':
      result =
        record.kind === 'change'
          ? evalR11ApprovalBeforeMerge(rule, record)
          : makeCheckResult(rule, record, 'not_applicable', 'Rule approval_before_merge applies only to change.');
      break;
    case 'exception_valid':
      result = evalR12ExceptionValid(rule, record, ctx);
      break;
    case 'checks_passed':
      result =
        record.kind === 'change'
          ? evalR13ChecksPassed(rule, record)
          : makeCheckResult(rule, record, 'not_applicable', 'Rule checks_passed applies only to change.');
      break;
    case 'source_consistency':
      result =
        record.kind === 'change'
          ? evalR14SourceConsistency(rule, record, ctx)
          : makeCheckResult(rule, record, 'not_applicable', 'Rule source_consistency applies only to change.');
      break;
  }

  // Exception overlay (Section 9.2):
  // If a non-exception rule fails on a record carrying a valid, approved,
  // in-scope, unexpired exception, preserve `status: 'fail'` in the data while
  // marking `excepted: true` so it does not degrade the control state.
  if (result.status === 'fail' && rule.type !== 'exception_valid') {
    const exCheck = validateRecordException(record, ctx);
    if (exCheck.status === 'valid' && exCheck.exception) {
      result = {
        ...result,
        excepted: true,
        exceptionId: exCheck.exception.id,
        reason: `${result.reason} Covered by valid exception "${exCheck.exception.id}" (expires ${exCheck.exception.expiresAt}).`,
      };
    }
  }

  return result;
}

/**
 * Recursively evaluate a RuleNode tree against a single Evidence record using
 * four-outcome group semantics (ALL / ANY / AT_LEAST).
 *
 * When a failed check is covered by a valid exception (`excepted: true`), it
 * contributes `pass` to the enclosing group outcome while staying `status: 'fail'`
 * with `excepted: true` inside the emitted `checks` array.
 */
export function evaluateRuleTree(
  node: RuleNode,
  record: Evidence,
  ctx: RuleEvalContext
): RuleTreeEvalOutput {
  if (!isRuleGroup(node)) {
    const check = evaluateSingleRule(node, record, ctx);
    const effectiveOutcome: Outcome =
      check.status === 'fail' && check.excepted ? 'pass' : check.status;
    return {
      outcome: effectiveOutcome,
      checks: [check],
    };
  }

  const childOutcomes: Outcome[] = [];
  const collectedChecks: CheckResult[] = [];

  for (const child of node.children) {
    const sub = evaluateRuleTree(child, record, ctx);
    childOutcomes.push(sub.outcome);
    collectedChecks.push(...sub.checks);
  }

  return {
    outcome: combineGroupOutcomes(node.op, childOutcomes, node.min),
    checks: collectedChecks,
  };
}