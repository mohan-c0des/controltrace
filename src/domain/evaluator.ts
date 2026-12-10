/**
 * ControlTrace v3 — Deterministic Control Evaluator & Recheck Diff Engine
 *
 * Pure TypeScript orchestrator for the domain layer (Sections 7.2, 9.8, 9.9).
 * Composes:
 *   1. Control structural validation (`validateControl`)
 *   2. Population selection & canonical ordering (`selectPopulation`)
 *   3. Recursive four-outcome rule-tree evaluation (`evaluateRuleTree`)
 *   4. Per-record rollups and population outcome counts
 *   5. Independent evidence confidence scoring (`scoreConfidence`)
 *   6. Stable-key finding construction with triage & exception overlays (`buildFindings`)
 *   7. Deterministic state precedence (`deriveState`)
 *   8. Explainable priority banding (`bandPriority`)
 *   9. Root-cause draft repair planning (`planRecommendedActions`)
 *  10. Before/after evaluation diffing (`diffEvaluations`)
 *
 * Hard invariants:
 * - Zero Forge imports or runtime side effects.
 * - Identical pipeline regardless of evidence mode (live, imported, or manual).
 * - Order-independent, deterministic output for identical inputs.
 */

import { createHash } from 'node:crypto';
import { computeFindingKey, isRuleGroup } from './logic4.ts';
import { selectPopulation } from './population.ts';
import { evaluateRuleTree } from './rules.ts';
import {
  bandPriority,
  buildFindings,
  describeRuleNode,
  deriveState,
  planRecommendedActions,
  scoreConfidence,
} from './scoring.ts';
import type {
  CheckResult,
  CollectionError,
  Control,
  DiffChange,
  EvalContext,
  EvaluationDiff,
  EvaluationResult,
  Evidence,
  JiraIssueEvidence,
  Mode,
  Outcome,
  OutcomeCounts,
  RecordRollup,
  Rule,
  RuleNode,
  ScopeSummary,
  System,
} from './types.ts';

// Re-export plain-language renderer so callers have one domain entry point.
export { describeRuleNode };

// ============================================================================
// 1. Control Structural Validation
// ============================================================================

const VALID_RULE_KINDS: Record<Rule['type'], readonly Evidence['kind'][]> = {
  field_required: ['jira_issue', 'confluence_page', 'change', 'ledger'],
  owner_required: ['jira_issue', 'confluence_page', 'ledger'],
  link_required: ['jira_issue'],
  status_allowed: ['jira_issue'],
  due_date_met: ['jira_issue'],
  within_sla_days: ['jira_issue'],
  freshness: ['jira_issue', 'confluence_page', 'change', 'ledger'],
  linked_item_timing: ['jira_issue'],
  linked_issue_required: ['change'],
  reviewer_approval: ['change'],
  approval_before_merge: ['change'],
  exception_valid: ['jira_issue', 'confluence_page', 'change', 'ledger'],
  checks_passed: ['change'],
  source_consistency: ['change'],
};

function validateRuleNode(node: RuleNode, errors: string[], seenRuleIds: Set<string>): void {
  if (isRuleGroup(node)) {
    if (node.children.length === 0) {
      errors.push(`Rule group "${node.label ?? node.op}" must contain at least one rule.`);
      return;
    }
    if (node.op === 'at_least') {
      if (typeof node.min !== 'number' || !Number.isInteger(node.min) || node.min < 1) {
        errors.push(`Rule group "${node.label ?? 'at_least'}" requires a positive integer "min".`);
      } else if (node.min > node.children.length) {
        errors.push(
          `Rule group "${node.label ?? 'at_least'}" has min=${node.min}, exceeding its ${node.children.length} child rule(s).`
        );
      }
    }
    for (const child of node.children) {
      validateRuleNode(child, errors, seenRuleIds);
    }
    return;
  }

  if (!node.id || !node.id.trim()) {
    errors.push('Every rule must have a non-empty id.');
  } else if (seenRuleIds.has(node.id)) {
    errors.push(`Duplicate rule id "${node.id}" found in control rule tree.`);
  } else {
    seenRuleIds.add(node.id);
  }

  const allowedKinds = VALID_RULE_KINDS[node.type];
  if (!allowedKinds) {
    errors.push(`Unknown rule type "${String(node.type)}" on rule "${node.id}".`);
  } else if (!allowedKinds.includes(node.appliesTo)) {
    errors.push(
      `Rule "${node.id}" (${node.type}) cannot apply to evidence kind "${node.appliesTo}". Allowed: [${allowedKinds.join(', ')}].`
    );
  }
}

/**
 * Validate a Control definition before saving in the Control Builder or running
 * an evaluation. Returns an empty array when valid.
 */
export function validateControl(control: Control): string[] {
  const errors: string[] = [];

  if (!control.id || !control.id.trim()) {
    errors.push('Control id is required.');
  }
  if (!control.name || !control.name.trim()) {
    errors.push('Control name is required.');
  }
  if (!control.statement || !control.statement.trim()) {
    errors.push('Control statement is required.');
  }
  if (!Number.isFinite(control.reviewWindowDays) || control.reviewWindowDays < 0) {
    errors.push('Control reviewWindowDays must be zero or a positive number.');
  }
  if (!control.scope || !Number.isFinite(control.scope.maxRecords) || control.scope.maxRecords < 1) {
    errors.push('Control scope.maxRecords must be a positive integer.');
  }
  if (!control.rules) {
    errors.push('Control rules tree is required.');
  } else {
    validateRuleNode(control.rules, errors, new Set<string>());
  }

  return errors;
}

// ============================================================================
// 2. Helpers for IDs, Jira Index & Scope Summary
// ============================================================================

function buildDeterministicEvalId(control: Control, now: string): string {
  const digest = createHash('sha1')
    .update(`${control.id}|${control.version}|${now}`, 'utf8')
    .digest('hex')
    .slice(0, 12);
  return `eval_${digest}`;
}

function mergeJiraIndex(
  fromEvidence: Record<string, JiraIssueEvidence>,
  fromCollection?: Record<string, JiraIssueEvidence>
): Record<string, JiraIssueEvidence> {
  const merged: Record<string, JiraIssueEvidence> = {};

  if (fromCollection) {
    for (const [key, issue] of Object.entries(fromCollection)) {
      merged[key.toUpperCase()] = issue;
    }
  }
  for (const [key, issue] of Object.entries(fromEvidence)) {
    merged[key.toUpperCase()] = issue;
  }

  return merged;
}

function summarizeSources(
  deduplicated: readonly Evidence[],
  ctx: EvalContext
): ScopeSummary['sources'] {
  if (ctx.collection.sources.length > 0) {
    return ctx.collection.sources.map((s) => ({
      system: s.system,
      mode: s.mode,
      count: s.collected,
      capturedAt: s.capturedAt,
    }));
  }

  const grouped = new Map<
    string,
    { system: System; mode: Mode; count: number; capturedAt: string }
  >();

  for (const rec of deduplicated) {
    const key = `${rec.provenance.system}|${rec.provenance.mode}`;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, {
        system: rec.provenance.system,
        mode: rec.provenance.mode,
        count: 1,
        capturedAt: rec.provenance.capturedAt,
      });
    } else {
      existing.count += 1;
      if (rec.provenance.capturedAt > existing.capturedAt) {
        existing.capturedAt = rec.provenance.capturedAt;
      }
    }
  }

  return Array.from(grouped.values()).sort((a, b) =>
    `${a.system}|${a.mode}`.localeCompare(`${b.system}|${b.mode}`)
  );
}

function computeOutcomeCounts(rollups: readonly RecordRollup[]): OutcomeCounts {
  const counts: OutcomeCounts = {
    passed: 0,
    failed: 0,
    unknown: 0,
    notApplicable: 0,
  };

  for (const rollup of rollups) {
    if (rollup.status === 'pass') counts.passed += 1;
    else if (rollup.status === 'fail') counts.failed += 1;
    else if (rollup.status === 'unknown') counts.unknown += 1;
    else counts.notApplicable += 1;
  }

  return counts;
}

function isBlockingCollectionError(err: CollectionError): boolean {
  return (
    err.kind === 'permission_denied' ||
    err.kind === 'authentication_failed' ||
    err.kind === 'invalid_control'
  );
}

// ============================================================================
// 3. Main Pure Evaluation Pipeline (Sections 7.2 & 9.8)
// ============================================================================

/**
 * Deterministically evaluate a Control against normalized Evidence records.
 *
 * Pipeline:
 *   1. Validate control structure (invalid controls fail closed as `blocked`).
 *   2. Deduplicate, sort canonically, and select in-scope population.
 *   3. Evaluate the recursive four-outcome rule tree for every in-scope record.
 *   4. Compute per-record rollups and population outcome counts.
 *   5. Score evidence confidence independently of control state.
 *   6. Build stable-key findings with triage and exception semantics.
 *   7. Derive deterministic control state (strict precedence order).
 *   8. Compute explainable priority band and root-cause draft repair actions.
 */
export function evaluateControl(
  control: Control,
  evidence: readonly Evidence[],
  ctx: EvalContext
): EvaluationResult {
  const evaluationId = ctx.evaluationId ?? buildDeterministicEvalId(control, ctx.now);
  const validationErrors = validateControl(control);

  const effectiveErrors: CollectionError[] = [...ctx.collection.errors];
  for (const message of validationErrors) {
    effectiveErrors.push({
      system: 'user',
      kind: 'invalid_control',
      message,
      required: true,
    });
  }

  const effectiveCtx: EvalContext =
    effectiveErrors.length === ctx.collection.errors.length
      ? ctx
      : {
          ...ctx,
          collection: {
            ...ctx.collection,
            errors: effectiveErrors,
          },
        };

  const hasBlockingError = effectiveErrors.some(isBlockingCollectionError);

  // When evaluation is blocked (missing permissions, auth failure, or invalid control),
  // fail closed without evaluating partial or untrusted records.
  if (hasBlockingError) {
    const emptySelection = {
      deduplicated: [],
      duplicateCount: 0,
      targetKinds: [],
      matchedCount: 0,
      population: [],
      filteredOutCount: 0,
      omittedByCapCount: 0,
      truncatedByCap: false,
      jiraByKey: {},
    };
    const confidenceReport = scoreConfidence(control, emptySelection, [], effectiveCtx);
    const stateOut = deriveState(
      control,
      emptySelection,
      [],
      [],
      [],
      confidenceReport,
      effectiveCtx
    );
    const priorityOut = bandPriority(
      control,
      stateOut.state,
      [],
      [],
      confidenceReport.confidence
    );

    return {
      id: evaluationId,
      controlId: control.id,
      controlVersion: control.version,
      evaluatedAt: effectiveCtx.now,
      evaluatedBy: effectiveCtx.evaluatedBy,
      state: stateOut.state,
      confidence: confidenceReport.confidence,
      confidenceReasons: confidenceReport.reasons,
      priority: priorityOut.priority,
      priorityReasons: priorityOut.reasons,
      scopeSummary: {
        matched: 0,
        evaluated: 0,
        omitted: 0,
        truncated: false,
        sources: summarizeSources([], effectiveCtx),
        permissionNote: effectiveCtx.collection.permissionNote,
      },
      counts: { passed: 0, failed: 0, unknown: 0, notApplicable: 0 },
      recordRollups: [],
      checks: [],
      findings: [],
      actions: [],
      incompleteReasons: stateOut.incompleteReasons,
    };
  }

  // Step 1: Select canonical, deduplicated in-scope population
  const selection = selectPopulation(control, evidence);
  const jiraByKey = mergeJiraIndex(
    selection.jiraByKey,
    effectiveCtx.collection.resolvedJiraIndex
  );

  // Step 2: Evaluate rule tree per record using four-outcome group semantics
  const allChecks: CheckResult[] = [];
  const findingEligibleChecks: CheckResult[] = [];
  const recordRollups: RecordRollup[] = [];

  for (const record of selection.population) {
    const treeOut = evaluateRuleTree(control.rules, record, {
      control,
      now: effectiveCtx.now,
      collection: effectiveCtx.collection,
      jiraByKey,
      exceptions: effectiveCtx.exceptions,
    });

    allChecks.push(...treeOut.checks);

    // Only records whose rule-tree outcome did not pass (or checks explicitly
    // covered by a valid exception) emit findings, ensuring ANY / AT_LEAST
    // groups never raise false findings on non-decisive branches.
    for (const check of treeOut.checks) {
      if (treeOut.outcome !== 'pass' || check.excepted === true) {
        findingEligibleChecks.push(check);
      }
    }

    let failedCount = 0;
    let unknownCount = 0;
    let exceptedCount = 0;
    for (const check of treeOut.checks) {
      if (check.status === 'fail') {
        if (check.excepted) exceptedCount += 1;
        else failedCount += 1;
      } else if (check.status === 'unknown') {
        unknownCount += 1;
      }
    }

    recordRollups.push({
      recordId: record.id,
      kind: record.kind,
      status: treeOut.outcome,
      provenance: record.provenance,
      checkCount: treeOut.checks.length,
      failedCount,
      unknownCount,
      exceptedCount,
    });
  }

  // Step 3: Aggregate per-record outcome counts
  const counts = computeOutcomeCounts(recordRollups);

  // Step 4: Score confidence independently from control state
  const confidenceReport = scoreConfidence(
    control,
    selection,
    findingEligibleChecks.length > 0 || allChecks.length === 0
      ? allChecks.map((c) => {
          // If the record's enclosing group passed despite an unknown branch
          // (e.g. ANY(pass, unknown)), do not let the superseded branch lower
          // completeness confidence.
          const rollup = recordRollups.find((r) => r.recordId === c.recordId);
          if (rollup?.status === 'pass' && c.status === 'unknown') {
            return { ...c, status: 'not_applicable' as Outcome };
          }
          return c;
        })
      : allChecks,
    effectiveCtx
  );

  // Step 5: Build stable-key findings with triage & exception overlays
  const findings = buildFindings(
    control,
    selection.population,
    findingEligibleChecks,
    effectiveCtx
  );

  // Step 6: Derive deterministic control state
  const stateOut = deriveState(
    control,
    selection,
    recordRollups,
    findingEligibleChecks,
    findings,
    confidenceReport,
    effectiveCtx
  );

  // Step 7: Band explainable priority
  const priorityOut = bandPriority(
    control,
    stateOut.state,
    findingEligibleChecks,
    findings,
    confidenceReport.confidence
  );

  // Step 8: Generate draft root-cause remediation actions
  const actions = planRecommendedActions(control, findingEligibleChecks, findings);

  // Step 9: Compute accurate scope accounting (matched = evaluated + omitted)
  const targetSystemSet = new Set<System>();
  for (const kind of selection.targetKinds) {
    if (kind === 'jira_issue') targetSystemSet.add('jira');
    else if (kind === 'confluence_page') targetSystemSet.add('confluence');
    else if (kind === 'change') {
      targetSystemSet.add('bitbucket');
      targetSystemSet.add('ledger');
    } else if (kind === 'ledger') {
      targetSystemSet.add('ledger');
    }
  }

  const adapterMatched = effectiveCtx.collection.sources
    .filter((s) => targetSystemSet.has(s.system))
    .reduce((sum, s) => sum + Math.max(s.matched, s.collected), 0);

  const matched = Math.max(selection.matchedCount, adapterMatched);
  const evaluated = selection.population.length;
  const omitted = Math.max(0, matched - evaluated);

  return {
    id: evaluationId,
    controlId: control.id,
    controlVersion: control.version,
    evaluatedAt: effectiveCtx.now,
    evaluatedBy: effectiveCtx.evaluatedBy,
    state: stateOut.state,
    confidence: confidenceReport.confidence,
    confidenceReasons: confidenceReport.reasons,
    priority: priorityOut.priority,
    priorityReasons: priorityOut.reasons,
    scopeSummary: {
      matched,
      evaluated,
      omitted,
      truncated: confidenceReport.isTruncated,
      sources: summarizeSources(selection.deduplicated, effectiveCtx),
      permissionNote: effectiveCtx.collection.permissionNote,
    },
    counts,
    recordRollups,
    checks: allChecks,
    findings,
    actions,
    incompleteReasons: stateOut.incompleteReasons,
  };
}

// ============================================================================
// 4. Before/After Recheck Diff Engine (Section 9.9)
// ============================================================================

function isProblemOutcome(status: Outcome): boolean {
  return status === 'fail' || status === 'unknown';
}

/**
 * Compute a deterministic diff between two evaluations of the same control,
 * matching checks by stable SHA-1 finding key (`controlId|ruleId|recordId`).
 */
export function diffEvaluations(
  previous: EvaluationResult,
  current: EvaluationResult
): EvaluationDiff {
  const prevByKey = new Map<string, CheckResult>();
  for (const check of previous.checks) {
    const key = computeFindingKey(previous.controlId, check.ruleId, check.recordId);
    prevByKey.set(key, check);
  }

  const currByKey = new Map<string, CheckResult>();
  for (const check of current.checks) {
    const key = computeFindingKey(current.controlId, check.ruleId, check.recordId);
    currByKey.set(key, check);
  }

  const allKeys = Array.from(new Set([...prevByKey.keys(), ...currByKey.keys()])).sort();

  const resolved: string[] = [];
  const introduced: string[] = [];
  const changed: DiffChange[] = [];
  let unchanged = 0;

  for (const key of allKeys) {
    const prev = prevByKey.get(key);
    const curr = currByKey.get(key);

    if (prev && curr) {
      const sameStatus = prev.status === curr.status;
      const sameExcepted = Boolean(prev.excepted) === Boolean(curr.excepted);

      if (sameStatus && sameExcepted) {
        unchanged += 1;
        continue;
      }

      changed.push({
        key,
        ruleId: curr.ruleId,
        recordId: curr.recordId,
        from: prev.status,
        to: curr.status,
        reason: curr.reason,
      });

      const prevWasProblem = isProblemOutcome(prev.status) && !prev.excepted;
      const currIsProblem = isProblemOutcome(curr.status) && !curr.excepted;

      if (prevWasProblem && !currIsProblem) {
        resolved.push(key);
      } else if (!prevWasProblem && currIsProblem) {
        introduced.push(key);
      }
      continue;
    }

    if (!prev && curr) {
      changed.push({
        key,
        ruleId: curr.ruleId,
        recordId: curr.recordId,
        from: 'not_applicable',
        to: curr.status,
        reason: curr.reason,
      });

      if (isProblemOutcome(curr.status) && !curr.excepted) {
        introduced.push(key);
      }
      continue;
    }

    if (prev && !curr) {
      const prevWasProblem = isProblemOutcome(prev.status) && !prev.excepted;
      if (prevWasProblem) {
        resolved.push(key);
        changed.push({
          key,
          ruleId: prev.ruleId,
          recordId: prev.recordId,
          from: prev.status,
          to: 'not_applicable',
          reason: `Record ${prev.recordId} is no longer in scope or failing.`,
        });
      } else {
        unchanged += 1;
      }
    }
  }

  return {
    fromId: previous.id,
    toId: current.id,
    resolved,
    introduced,
    changed,
    unchanged,
    stateFrom: previous.state,
    stateTo: current.state,
    confidenceFrom: previous.confidence,
    confidenceTo: current.confidence,
  };
}