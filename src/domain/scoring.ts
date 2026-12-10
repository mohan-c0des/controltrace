/**
 * ControlTrace v3 — Confidence, Findings, State, Priority, Planner & Describe
 *
 * Pure TypeScript module implementing Sections 9.3–9.8 of the v3 specification:
 * 1. `scoreConfidence` — Independent evidence-confidence assessment across
 *    run outcome, coverage, freshness, completeness, provenance mix, and
 *    cross-system consistency. Never inspects `provenance.displayTags`.
 * 2. `buildFindings` — Stable SHA-1 findings with triage application,
 *    automatic reopening on expired accepted risk or changed record hash,
 *    and exception preservation.
 * 3. `deriveState` — Deterministic control-state precedence:
 *    blocked > degraded > insufficient_evidence > at_risk > ready_for_review.
 * 4. `bandPriority` — Transparent priority banding with explicit reasons.
 * 5. `planRecommendedActions` — Root-cause grouped draft repair actions.
 * 6. `describeRuleNode` — Plain-language rule-tree renderer for the builder UI.
 *
 * Hard invariants:
 * - Zero Forge imports.
 * - Unknown, empty, or truncated evidence never collapses into `ready_for_review`.
 */

import {
  computeFindingKey,
  computeRecordHash,
  elapsedDays,
  isRuleGroup,
  parseTimestampMs,
} from './logic4.ts';
import type { PopulationSelection } from './population.ts';
import type {
  CheckResult,
  CollectionReport,
  Confidence,
  Control,
  ControlState,
  EvalContext,
  Evidence,
  ExceptionRecord,
  Finding,
  FindingStatus,
  RecommendedAction,
  RecordRollup,
  Rule,
  RuleNode,
  Severity,
  SourceLink,
  TriageDecision,
} from './types.ts';

const CONFIDENCE_RANK: Record<Confidence, number> = {
  unknown: 0,
  low: 1,
  moderate: 2,
  high: 3,
};

const SEVERITY_ORDER: readonly Severity[] = ['low', 'medium', 'high', 'critical'];

const SEVERITY_RANK: Record<Severity, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

function capConfidence(current: Confidence, cap: Confidence): Confidence {
  return CONFIDENCE_RANK[cap] < CONFIDENCE_RANK[current] ? cap : current;
}

function escalateSeverity(sev: Severity, steps = 1): Severity {
  const idx = Math.min(SEVERITY_ORDER.length - 1, SEVERITY_RANK[sev] + steps);
  return SEVERITY_ORDER[idx] ?? 'critical';
}

function deescalateSeverity(sev: Severity, steps = 1): Severity {
  const idx = Math.max(0, SEVERITY_RANK[sev] - steps);
  return SEVERITY_ORDER[idx] ?? 'low';
}

function isBlockingError(kind: CollectionReport['errors'][number]['kind']): boolean {
  return (
    kind === 'permission_denied' ||
    kind === 'authentication_failed' ||
    kind === 'invalid_control'
  );
}

function dedupeStrings(items: readonly string[]): string[] {
  return Array.from(new Set(items.filter(Boolean)));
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

function collectRulesById(node: RuleNode, out = new Map<string, Rule>()): Map<string, Rule> {
  if (isRuleGroup(node)) {
    for (const child of node.children) {
      collectRulesById(child, out);
    }
    return out;
  }
  out.set(node.id, node);
  return out;
}

// ============================================================================
// 1. Evidence Confidence Scoring (Section 9.5)
// ============================================================================

export interface ConfidenceAssessment {
  confidence: Confidence;
  reasons: string[];
  unknownRatio: number;
  hasBlockingError: boolean;
  hasNonBlockingError: boolean;
  isTruncated: boolean;
}

/**
 * Compute evidence confidence independently of control state.
 * Inspects `provenance.mode` strictly and never reads `provenance.displayTags`.
 */
export function scoreConfidence(
  control: Control,
  selection: PopulationSelection,
  checks: readonly CheckResult[],
  ctx: EvalContext
): ConfidenceAssessment {
  const reasons: string[] = [];
  const blockingErrors = ctx.collection.errors.filter((e) => isBlockingError(e.kind));
  const nonBlockingErrors = ctx.collection.errors.filter((e) => !isBlockingError(e.kind));
  const hasBlockingError = blockingErrors.length > 0;
  const hasNonBlockingError = nonBlockingErrors.length > 0;
  const isTruncated = ctx.collection.truncated || selection.truncatedByCap;

  const threshold =
    typeof control.unknownThresholdRatio === 'number' &&
    control.unknownThresholdRatio >= 0 &&
    control.unknownThresholdRatio <= 1
      ? control.unknownThresholdRatio
      : 0.1;

  // Compute unknown share over non-failing applicable checks so adding failing
  // records never artificially lowers the unknown ratio.
  let passedChecks = 0;
  let unknownChecks = 0;
  for (const check of checks) {
    if (check.status === 'pass') passedChecks += 1;
    else if (check.status === 'unknown') unknownChecks += 1;
  }
  const nonFailingApplicable = passedChecks + unknownChecks;
  const unknownRatio =
    unknownChecks === 0
      ? 0
      : nonFailingApplicable > 0
        ? unknownChecks / nonFailingApplicable
        : 1;

  // Dimension 6: Run outcome
  if (hasBlockingError) {
    for (const err of blockingErrors) {
      reasons.push(`Evaluation blocked (${err.kind} on ${err.system}): ${err.message}`);
    }
    return {
      confidence: 'unknown',
      reasons: dedupeStrings(reasons),
      unknownRatio,
      hasBlockingError,
      hasNonBlockingError,
      isTruncated,
    };
  }

  let confidence: Confidence = 'high';

  // Dimension 3: Coverage (truncation or failed source collection)
  if (isTruncated) {
    confidence = capConfidence(confidence, 'low');
    reasons.push(
      `Capped at low: population was truncated (${selection.population.length} of ${selection.matchedCount} matched records evaluated).`
    );
  }

  if (hasNonBlockingError) {
    confidence = capConfidence(confidence, 'low');
    for (const err of nonBlockingErrors) {
      reasons.push(`Capped at low: source ${err.system} reported ${err.kind} (${err.message}).`);
    }
  }

  if (ctx.collection.jiraLookupFailed) {
    confidence = capConfidence(confidence, 'low');
    reasons.push('Capped at low: cross-system Jira issue lookup failed.');
  }

  // Empty population handling
  if (selection.population.length === 0) {
    if (control.allowEmptyPopulation) {
      confidence = capConfidence(confidence, 'moderate');
      reasons.push('No records in scope during the window.');
    } else {
      confidence = capConfidence(confidence, 'low');
      reasons.push('Capped at low: zero records matched the control scope.');
    }
    return {
      confidence,
      reasons: dedupeStrings(reasons),
      unknownRatio,
      hasBlockingError,
      hasNonBlockingError,
      isTruncated,
    };
  }

  // Dimension 1: Freshness of evidence capture timestamps
  const maxAgeDays = Math.max(1, control.reviewWindowDays);
  let missingCaptureCount = 0;
  let staleCount = 0;
  let veryStaleCount = 0;

  for (const record of selection.population) {
    const age = elapsedDays(record.provenance.capturedAt, ctx.now);
    if (age === null) {
      missingCaptureCount += 1;
    } else if (age > maxAgeDays * 2) {
      veryStaleCount += 1;
    } else if (age > maxAgeDays) {
      staleCount += 1;
    }
  }

  if (missingCaptureCount > 0) {
    confidence = capConfidence(confidence, 'low');
    reasons.push(
      `Capped at low: ${missingCaptureCount} evaluated record(s) are missing a valid capture timestamp.`
    );
  } else if (veryStaleCount > 0) {
    confidence = capConfidence(confidence, 'low');
    reasons.push(
      `Capped at low: ${veryStaleCount} record(s) were captured more than ${maxAgeDays * 2} days ago.`
    );
  } else if (staleCount > 0) {
    confidence = capConfidence(confidence, 'moderate');
    reasons.push(
      `Capped at moderate: ${staleCount} record(s) were captured outside the ${maxAgeDays}-day evidence window.`
    );
  }

  // Dimension 2: Completeness (unknown check share)
  if (unknownChecks > 0) {
    if (unknownRatio > threshold) {
      confidence = capConfidence(confidence, 'low');
      reasons.push(
        `Capped at low: ${unknownChecks} check(s) returned unknown (${Math.round(unknownRatio * 100)}% exceeds ${Math.round(threshold * 100)}% threshold).`
      );
    } else {
      confidence = capConfidence(confidence, 'moderate');
      reasons.push(
        `Capped at moderate: ${unknownChecks} check(s) returned unknown due to missing or unreadable fields.`
      );
    }
  }

  // Dimension 4: Provenance mix (strictly reads `provenance.mode`, never `displayTags`)
  let importedCount = 0;
  let manualCount = 0;
  for (const record of selection.population) {
    if (record.provenance.mode === 'imported') importedCount += 1;
    else if (record.provenance.mode === 'manual') manualCount += 1;
  }

  if (importedCount > 0) {
    confidence = capConfidence(confidence, 'moderate');
    reasons.push('Capped at moderate: required evidence was imported, not live.');
  }
  if (manualCount > 0) {
    confidence = capConfidence(confidence, 'moderate');
    reasons.push(
      `Capped at moderate: ${manualCount} record(s) contain manually entered evidence.`
    );
  }

  // Dimension 5: Cross-system consistency
  const consistencyConflicts = checks.filter(
    (c) => c.ruleType === 'source_consistency' && c.status === 'fail'
  );
  if (consistencyConflicts.length > 0) {
    confidence = capConfidence(confidence, 'moderate');
    reasons.push(
      `Capped at moderate: ${consistencyConflicts.length} cross-system consistency conflict(s) detected.`
    );
  }

  if (confidence === 'high' && reasons.length === 0) {
    reasons.push(
      'All required evidence sources were read live with complete fields and no truncation.'
    );
  }

  return {
    confidence,
    reasons: dedupeStrings(reasons),
    unknownRatio,
    hasBlockingError,
    hasNonBlockingError,
    isTruncated,
  };
}

// ============================================================================
// 2. Finding Builder with Stable Keys & Triage Reopen Logic (Section 9.7)
// ============================================================================

function applyTriageDecision(
  decision: TriageDecision | undefined,
  currentRecordHash: string,
  now: string
): { status: FindingStatus; reopenedReason?: string } {
  if (!decision) {
    return { status: 'open' };
  }

  switch (decision.decision) {
    case 'confirm':
      return { status: 'confirmed' };

    case 'request_evidence':
      return { status: 'evidence_requested' };

    case 'assign_owner':
      return { status: 'open' };

    case 'accept_risk': {
      const expiresMs = parseTimestampMs(decision.expiresAt, true);
      const nowMs = parseTimestampMs(now);
      if (expiresMs === null || nowMs === null || expiresMs <= nowMs) {
        return {
          status: 'open',
          reopenedReason: `Accepted risk expired at ${decision.expiresAt ?? 'unknown time'} and was reopened automatically.`,
        };
      }
      return { status: 'accepted' };
    }

    case 'false_positive': {
      if (decision.recordHash !== currentRecordHash) {
        return {
          status: 'open',
          reopenedReason: 'Reopened because underlying evidence changed.',
        };
      }
      return { status: 'false_positive' };
    }
  }
}

/**
 * Build evidence-backed Findings with deterministic SHA-1 keys (`controlId|ruleId|recordId`).
 * Applies triage decisions, automatic reopening on expiry or record change,
 * and valid-exception labeling.
 */
export function buildFindings(
  control: Control,
  population: readonly Evidence[],
  checks: readonly CheckResult[],
  ctx: EvalContext
): Finding[] {
  const rulesById = collectRulesById(control.rules);
  const recordById = new Map<string, Evidence>(population.map((r) => [r.id, r]));
  const recordHashes = new Map<string, string>();
  const policyRef: SourceLink | undefined = control.policy
    ? {
        label: control.policy.section
          ? `${control.policy.title ?? 'Policy'} — ${control.policy.section}`
          : (control.policy.title ?? `Confluence Policy (${control.policy.pageId})`),
        url: control.policy.url,
        system: 'confluence',
        sourceId: control.policy.pageId,
      }
    : undefined;

  const findings: Finding[] = [];

  for (const check of checks) {
    if (check.status !== 'fail' && check.status !== 'unknown') {
      continue;
    }

    const key = computeFindingKey(control.id, check.ruleId, check.recordId);
    const rule = rulesById.get(check.ruleId);
    const record = recordById.get(check.recordId);

    let recordHash = recordHashes.get(check.recordId);
    if (!recordHash && record) {
      recordHash = computeRecordHash(record);
      recordHashes.set(check.recordId, recordHash);
    }

    let status: FindingStatus = 'open';
    let reopenedReason: string | undefined;

    if (check.excepted) {
      status = 'accepted';
    } else {
      const triaged = applyTriageDecision(
        ctx.triage[key],
        recordHash ?? '',
        ctx.now
      );
      status = triaged.status;
      reopenedReason = triaged.reopenedReason;
    }

    const sourceId = record?.provenance.sourceId ?? check.recordId;
    const ruleLabel = rule?.label ?? check.ruleType;
    const title =
      check.status === 'unknown'
        ? `${sourceId}: Unable to verify "${ruleLabel}"`
        : check.excepted
          ? `${sourceId}: "${ruleLabel}" (excepted)`
          : `${sourceId}: Failed "${ruleLabel}"`;

    const refs = policyRef ? dedupeRefs([policyRef, ...check.refs]) : dedupeRefs(check.refs);

    findings.push({
      key,
      ruleId: check.ruleId,
      ruleType: check.ruleType,
      recordId: check.recordId,
      severity: check.severity,
      title,
      explanation: check.reason,
      status,
      refs,
      humanReviewRequired: true,
      uncertaintyNote:
        check.status === 'unknown'
          ? 'Evidence was incomplete or unreadable; unknown is never treated as a pass.'
          : undefined,
      excepted: check.excepted,
      reopenedReason,
    });
  }

  return findings;
}

// ============================================================================
// 3. Control State Derivation (Section 9.4 — Strict Precedence Order)
// ============================================================================

function isFindingActiveFailure(finding: Finding, checkStatusByKey: Map<string, CheckResult>): boolean {
  if (finding.excepted) return false;
  if (finding.status === 'accepted' || finding.status === 'false_positive' || finding.status === 'resolved') {
    return false;
  }
  const check = checkStatusByKey.get(finding.key);
  return check?.status === 'fail';
}

function hasExpiringSoonException(
  control: Control,
  exceptions: readonly ExceptionRecord[],
  now: string
): boolean {
  const windowDays = Math.max(1, control.exceptionPolicy.expiringSoonDays || 14);
  for (const ex of exceptions) {
    if (ex.controlId !== control.id) continue;
    if (ex.status === 'expiring_soon') return true;
    if (ex.status === 'active' || ex.status === 'approved') {
      const remaining = elapsedDays(now, ex.expiresAt);
      if (remaining !== null && remaining > 0 && remaining <= windowDays) {
        return true;
      }
    }
  }
  return false;
}

function hasExpiringSoonAcceptedRisk(
  control: Control,
  findings: readonly Finding[],
  triage: Record<string, TriageDecision>,
  now: string
): boolean {
  const windowDays = Math.max(1, control.exceptionPolicy.expiringSoonDays || 14);
  for (const finding of findings) {
    if (finding.status !== 'accepted' || finding.excepted) continue;
    const decision = triage[finding.key];
    if (!decision || decision.decision !== 'accept_risk' || !decision.expiresAt) continue;
    const remaining = elapsedDays(now, decision.expiresAt);
    if (remaining !== null && remaining > 0 && remaining <= windowDays) {
      return true;
    }
  }
  return false;
}

export interface StateDerivationOutput {
  state: ControlState;
  incompleteReasons: string[];
}

/**
 * Derive the deterministic ControlState strictly following Section 9.4 precedence:
 * 1. `blocked`
 * 2. `degraded`
 * 3. `insufficient_evidence`
 * 4. `at_risk`
 * 5. `ready_for_review`
 */
export function deriveState(
  control: Control,
  selection: PopulationSelection,
  recordRollups: readonly RecordRollup[],
  checks: readonly CheckResult[],
  findings: readonly Finding[],
  confidenceReport: ConfidenceAssessment,
  ctx: EvalContext
): StateDerivationOutput {
  const incompleteReasons: string[] = [];

  if (confidenceReport.isTruncated) {
    incompleteReasons.push(
      `Evaluated ${selection.population.length} of ${selection.matchedCount} matching records (truncated by record cap or API limit).`
    );
  }
  for (const err of ctx.collection.errors) {
    incompleteReasons.push(`${err.system}: ${err.message}`);
  }
  if (ctx.collection.jiraLookupFailed) {
    incompleteReasons.push('Cross-system Jira issue lookup failed.');
  }

  // 1. BLOCKED
  if (confidenceReport.hasBlockingError || confidenceReport.confidence === 'unknown') {
    return {
      state: 'blocked',
      incompleteReasons: dedupeStrings(incompleteReasons),
    };
  }

  const checkByKey = new Map<string, CheckResult>();
  for (const check of checks) {
    checkByKey.set(computeFindingKey(control.id, check.ruleId, check.recordId), check);
  }

  const activeFailures = findings.filter((f) => isFindingActiveFailure(f, checkByKey));

  // 2. DEGRADED — never hidden by missing evidence elsewhere
  const hasHighOrCriticalFailure = activeFailures.some(
    (f) => f.severity === 'high' || f.severity === 'critical'
  );
  if (hasHighOrCriticalFailure) {
    return {
      state: 'degraded',
      incompleteReasons: dedupeStrings(incompleteReasons),
    };
  }

  // 3. INSUFFICIENT_EVIDENCE
  const threshold =
    typeof control.unknownThresholdRatio === 'number'
      ? control.unknownThresholdRatio
      : 0.1;

  const emptyByRule =
    selection.population.length === 0 && !control.allowEmptyPopulation;
  if (emptyByRule) {
    incompleteReasons.push('No records matched the configured control scope.');
  }

  const unknownExceedsThreshold =
    confidenceReport.unknownRatio > threshold ||
    (recordRollups.length > 0 && recordRollups.every((r) => r.status === 'unknown'));

  if (unknownExceedsThreshold) {
    incompleteReasons.push(
      `Unknown evaluation results (${Math.round(confidenceReport.unknownRatio * 100)}%) exceeded the allowed threshold (${Math.round(threshold * 100)}%).`
    );
  }

  if (
    confidenceReport.isTruncated ||
    emptyByRule ||
    confidenceReport.hasNonBlockingError ||
    ctx.collection.jiraLookupFailed ||
    unknownExceedsThreshold
  ) {
    return {
      state: 'insufficient_evidence',
      incompleteReasons: dedupeStrings(incompleteReasons),
    };
  }

  // 4. AT_RISK
  const hasLowOrMediumFailure = activeFailures.length > 0;
  const hasMinorUnknowns = checks.some((c) => c.status === 'unknown');
  const hasExpiring =
    hasExpiringSoonException(control, ctx.exceptions, ctx.now) ||
    hasExpiringSoonAcceptedRisk(control, findings, ctx.triage, ctx.now);

  if (hasLowOrMediumFailure || hasMinorUnknowns || hasExpiring) {
    return {
      state: 'at_risk',
      incompleteReasons: dedupeStrings(incompleteReasons),
    };
  }

  // 5. READY_FOR_REVIEW requires at least moderate confidence (Section 9.4)
  if (confidenceReport.confidence === 'low') {
    incompleteReasons.push(
      'Evidence confidence is low; control cannot be marked Ready for review.'
    );
    return {
      state: 'insufficient_evidence',
      incompleteReasons: dedupeStrings(incompleteReasons),
    };
  }

  return {
    state: 'ready_for_review',
    incompleteReasons: dedupeStrings(incompleteReasons),
  };
}

// ============================================================================
// 4. Explainable Priority Banding (Section 9.6)
// ============================================================================

export interface PriorityResult {
  priority: Severity;
  reasons: string[];
}

/**
 * Derive an explainable priority band without ever de-escalating for low confidence.
 */
export function bandPriority(
  control: Control,
  state: ControlState,
  checks: readonly CheckResult[],
  findings: readonly Finding[],
  confidence: Confidence
): PriorityResult {
  const checkByKey = new Map<string, CheckResult>();
  for (const check of checks) {
    checkByKey.set(computeFindingKey(control.id, check.ruleId, check.recordId), check);
  }

  const activeFailures = findings.filter((f) => isFindingActiveFailure(f, checkByKey));
  const acceptedFailures = findings.filter(
    (f) => f.status === 'accepted' && !f.excepted && checkByKey.get(f.key)?.status === 'fail'
  );

  if (state === 'blocked') {
    return {
      priority: control.severity === 'critical' ? 'critical' : 'high',
      reasons: ['evaluation blocked', `control severity ${control.severity}`],
    };
  }

  if (activeFailures.length === 0) {
    if (acceptedFailures.length > 0) {
      let worstAccepted: Severity = 'low';
      for (const f of acceptedFailures) {
        if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[worstAccepted]) {
          worstAccepted = f.severity;
        }
      }
      const deescalated = deescalateSeverity(worstAccepted, 1);
      return {
        priority: deescalated,
        reasons: [
          `severity ${worstAccepted}`,
          'accepted risk active (de-escalated one band)',
        ],
      };
    }

    if (state === 'insufficient_evidence') {
      const reasons = ['insufficient evidence to verify control'];
      if (confidence === 'low') reasons.push('low evidence confidence warning');
      return {
        priority: control.severity === 'critical' ? 'high' : 'medium',
        reasons,
      };
    }

    if (state === 'at_risk') {
      return {
        priority: 'medium',
        reasons: ['minor unknown results or expiring exceptions require review'],
      };
    }

    return {
      priority: 'low',
      reasons: ['no active failures'],
    };
  }

  // Start from worst active failed rule severity
  let worstSeverity: Severity = 'low';
  const countByRule = new Map<string, number>();
  let hasExpiredExceptionFailure = false;

  for (const f of activeFailures) {
    if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[worstSeverity]) {
      worstSeverity = f.severity;
    }
    countByRule.set(f.ruleId, (countByRule.get(f.ruleId) ?? 0) + 1);
    if (f.ruleType === 'exception_valid') {
      hasExpiredExceptionFailure = true;
    }
  }

  let band: Severity = worstSeverity;
  const reasons: string[] = [`severity ${worstSeverity}`];

  let maxRecordsOnSingleRule = 0;
  for (const count of countByRule.values()) {
    if (count > maxRecordsOnSingleRule) {
      maxRecordsOnSingleRule = count;
    }
  }

  const shouldEscalateForVolume = maxRecordsOnSingleRule >= 3;
  if (shouldEscalateForVolume) {
    reasons.push(`${maxRecordsOnSingleRule} records affected on a single rule`);
  }
  if (hasExpiredExceptionFailure) {
    reasons.push('exception expired or invalid');
  }

  if (shouldEscalateForVolume || hasExpiredExceptionFailure) {
    band = escalateSeverity(band, 1);
  }

  if (confidence === 'low') {
    reasons.push('low evidence confidence (priority not de-escalated)');
  }

  return {
    priority: band,
    reasons,
  };
}

// ============================================================================
// 5. Draft Repair Planner (Section 10 F08 — Grouped by Root Cause)
// ============================================================================

/**
 * Group active findings by rule (root cause) into the smallest useful set of
 * draft remediation actions. Never executes external writes.
 */
export function planRecommendedActions(
  control: Control,
  checks: readonly CheckResult[],
  findings: readonly Finding[]
): RecommendedAction[] {
  const rulesById = collectRulesById(control.rules);
  const checkByKey = new Map<string, CheckResult>();
  for (const check of checks) {
    checkByKey.set(computeFindingKey(control.id, check.ruleId, check.recordId), check);
  }

  const actionable = findings.filter((f) => isFindingActiveFailure(f, checkByKey));
  if (actionable.length === 0) {
    return [
      {
        id: `plan:${control.id}:evidence_doc`,
        actionType: 'confluence_page',
        title: `Publish Confluence evidence report for "${control.name}"`,
        description:
          'Create or update the dated Confluence readiness evidence document with evaluation results and provenance.',
        affectedRecordIds: [],
        affectedFindingKeys: [],
        reversible: true,
      },
    ];
  }

  const byRule = new Map<string, Finding[]>();
  for (const finding of actionable) {
    const list = byRule.get(finding.ruleId) ?? [];
    list.push(finding);
    byRule.set(finding.ruleId, list);
  }

  const actions: RecommendedAction[] = [];

  for (const [ruleId, group] of byRule.entries()) {
    const rule = rulesById.get(ruleId);
    const recordIds = dedupeStrings(group.map((f) => f.recordId));
    const findingKeys = group.map((f) => f.key);
    const label = rule?.label ?? group[0]?.ruleType ?? ruleId;

    actions.push({
      id: `plan:${control.id}:rule:${ruleId}`,
      actionType: 'jira_issue',
      ruleId,
      title: `Remediate "${label}" across ${recordIds.length} record(s)`,
      description: `Create a traceable Jira remediation task addressing ${group.length} finding(s) for rule "${label}" (${recordIds.join(', ')}).`,
      affectedRecordIds: recordIds,
      affectedFindingKeys: findingKeys,
      reversible: true,
    });
  }

  actions.push({
    id: `plan:${control.id}:evidence_doc`,
    actionType: 'confluence_page',
    title: `Publish Confluence evidence report for "${control.name}"`,
    description:
      'Create or update the Confluence evidence document recording findings, triage decisions, exceptions, and remediation links.',
    affectedRecordIds: dedupeStrings(actionable.map((f) => f.recordId)),
    affectedFindingKeys: actionable.map((f) => f.key),
    reversible: true,
  });

  return actions;
}

// ============================================================================
// 6. Plain-Language Rule-Tree Renderer (Section 9.8)
// ============================================================================

function formatRuleSentence(rule: Rule): string {
  const p = rule.params;
  switch (rule.type) {
    case 'field_required':
      return p.allowedValues
        ? `field "${String(p.field)}" is set to one of [${Array.isArray(p.allowedValues) ? p.allowedValues.join(', ') : String(p.allowedValues)}]`
        : `field "${String(p.field)}" is populated`;
    case 'owner_required':
      return `an owner is assigned in "${String(p.ownerField ?? 'assignee')}"`;
    case 'link_required': {
      const min = typeof p.min === 'number' ? p.min : 1;
      const typePart = p.linkType ? ` of type "${String(p.linkType)}"` : '';
      const targetPart = p.targetIssueType ? ` targeting "${String(p.targetIssueType)}"` : '';
      return `at least ${min} linked Jira issue${min === 1 ? '' : 's'}${typePart}${targetPart} exist`;
    }
    case 'status_allowed': {
      const vals = Array.isArray(p.statuses)
        ? p.statuses.join(', ')
        : Array.isArray(p.categories)
          ? p.categories.join(', ')
          : 'allowed statuses';
      return `status is in [${vals}]`;
    }
    case 'due_date_met':
      return 'issue is resolved on or before its due date (or open and not yet overdue)';
    case 'within_sla_days':
      return `elapsed time from "${String(p.from ?? 'createdAt')}" to "${String(p.to ?? 'resolvedAt')}" is within ${String(p.days ?? 0)} days`;
    case 'freshness':
      return `"${String(p.dateField ?? 'lastUpdatedAt')}" is within the last ${String(p.maxAgeDays ?? 30)} days`;
    case 'linked_item_timing':
      return `a linked follow-up item is created within ${String(p.maxDaysAfterResolved ?? 14)} days of resolution`;
    case 'linked_issue_required': {
      const typePart = p.issueType ? ` of type "${String(p.issueType)}"` : '';
      const labelPart = p.label ? ` with label "${String(p.label)}"` : '';
      return `a linked Jira issue${typePart}${labelPart} exists`;
    }
    case 'reviewer_approval': {
      const min = typeof p.min === 'number' ? p.min : 1;
      const who = p.group
        ? `a member of "${String(p.group)}"`
        : Array.isArray(p.reviewers)
          ? `one of [${p.reviewers.join(', ')}]`
          : 'a required reviewer';
      return `${who} approved (minimum ${min})`;
    }
    case 'approval_before_merge':
      return 'the required approval occurred on or before the merge timestamp';
    case 'exception_valid':
      return 'any exception is approved, owned, in scope, and unexpired at event time';
    case 'checks_passed':
      return Array.isArray(p.requiredChecks) && p.requiredChecks.length > 0
        ? `required checks [${p.requiredChecks.join(', ')}] passed`
        : 'all automated checks passed';
    case 'source_consistency':
      return 'Jira and change evidence agree on linked issue references';
  }
}

/**
 * Render a recursive RuleNode tree into readable plain language for the
 * Control Builder preview and documentation (Section 9.8).
 */
export function describeRuleNode(
  node: RuleNode,
  subject = 'An in-scope record',
  indent = 0
): string {
  const pad = '  '.repeat(indent);

  if (!isRuleGroup(node)) {
    const whenSuffix =
      node.when && node.when.length > 0
        ? ` (when ${node.when.map((w) => `${w.field} ${w.op} ${JSON.stringify(w.value ?? true)}`).join(' and ')})`
        : '';
    return `${pad}- ${formatRuleSentence(node)}${whenSuffix} [${node.severity}]`;
  }

  const headerOp =
    node.op === 'all'
      ? 'ALL of'
      : node.op === 'any'
        ? 'ANY of'
        : `AT LEAST ${node.min ?? 1} of`;

  const header =
    indent === 0
      ? `${subject} passes when ${headerOp}:`
      : `${pad}- ${headerOp}:`;

  const childLines = node.children.map((child) =>
    describeRuleNode(child, subject, indent + 1)
  );

  return [header, ...childLines].join('\n');
}