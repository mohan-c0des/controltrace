/**
 * ControlTrace v3 — Domain Engine Unit & Property Test Suite (Gate A)
 *
 * Covers WP02 + WP03 acceptance criteria and Section 12.1–12.3 invariants:
 * - Four-outcome tests (pass, fail, unknown, not_applicable) for all 14 rules (R01–R14)
 * - Group truth tables (ALL, ANY, AT_LEAST)
 * - State precedence, independent confidence scoring, and explainable priority bands
 * - Exception lifecycle distinctions and valid-exception overlay
 * - Finding triage auto-reopen (expired accepted risk & mutated evidence hash)
 * - Plain-language describeRuleNode() rendering and diffEvaluations() recheck diff
 * - Anti-fixture Guard G4 (custom non-template control with arbitrary IDs)
 * - All 8 fast-check property invariants from Section 12.2
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';

import {
  combineGroupOutcomes,
  computeFindingKey,
  computeIdempotencyKey,
  computeRecordHash,
} from '../../src/domain/logic4.ts';
import { evaluateSingleRule } from '../../src/domain/rules.ts';
import {
  describeRuleNode,
  diffEvaluations,
  evaluateControl,
  validateControl,
} from '../../src/domain/evaluator.ts';
import type {
  ChangeEvidence,
  CollectionReport,
  ConfluencePageEvidence,
  Control,
  ControlState,
  EvalContext,
  Evidence,
  ExceptionRecord,
  JiraIssueEvidence,
  Outcome,
  Rule,
  RuleNode,
} from '../../src/domain/types.ts';

const NOW = '2026-12-10T12:00:00.000Z';

// ============================================================================
// Test Helpers & Factories
// ============================================================================

function makeCollection(overrides: Partial<CollectionReport> = {}): CollectionReport {
  return {
    sources: [],
    errors: [],
    truncated: false,
    ...overrides,
  };
}

function makeEvalContext(overrides: Partial<EvalContext> = {}): EvalContext {
  return {
    now: NOW,
    evaluatedBy: 'user-tester',
    collection: makeCollection(),
    triage: {},
    exceptions: [],
    ...overrides,
  };
}

function makeControl(overrides: Partial<Control> = {}): Control {
  return {
    id: 'ctl_test_1',
    name: 'Test Security Control',
    statement: 'In-scope records must satisfy all configured security rules.',
    owner: 'sec-team',
    severity: 'high',
    reviewWindowDays: 30,
    scope: {
      maxRecords: 200,
    },
    rules: {
      op: 'all',
      children: [
        {
          id: 'r_owner',
          type: 'owner_required',
          label: 'Has an owner',
          severity: 'high',
          appliesTo: 'jira_issue',
          params: { ownerField: 'assignee' },
        },
      ],
    },
    exceptionPolicy: {
      allowExceptions: true,
      requireDistinctApprover: true,
      maxDurationDays: 30,
      expiringSoonDays: 14,
    },
    allowEmptyPopulation: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    version: 1,
    ...overrides,
  };
}

function makeJiraIssue(overrides: Partial<JiraIssueEvidence> = {}): JiraIssueEvidence {
  const key = overrides.key ?? 'SEC-1';
  return {
    id: overrides.id ?? `jira:${key}`,
    kind: 'jira_issue',
    provenance: {
      mode: 'live',
      system: 'jira',
      sourceId: key,
      sourceUrl: `https://example.atlassian.net/browse/${key}`,
      capturedAt: NOW,
      ...overrides.provenance,
    },
    key,
    projectKey: overrides.projectKey ?? 'SEC',
    issueType: overrides.issueType ?? 'Task',
    summary: overrides.summary ?? 'Security task',
    status: overrides.status ?? 'In Progress',
    statusCategory: overrides.statusCategory ?? 'inprogress',
    priority: overrides.priority ?? 'Critical',
    labels: overrides.labels ?? [],
    components: overrides.components ?? [],
    assignee: 'assignee' in overrides ? overrides.assignee : 'alice',
    reporter: overrides.reporter ?? 'bob',
    dueDate: 'dueDate' in overrides ? overrides.dueDate : '2026-12-20',
    createdAt: 'createdAt' in overrides ? overrides.createdAt : '2026-12-01T10:00:00.000Z',
    resolvedAt: overrides.resolvedAt,
    updatedAt: overrides.updatedAt ?? NOW,
    links: overrides.links ?? [],
    fields: overrides.fields ?? {},
    fieldsReadable: overrides.fieldsReadable ?? {},
  };
}

function makeChange(overrides: Partial<ChangeEvidence> = {}): ChangeEvidence {
  const changeId = overrides.changeId ?? 'PR-101';
  return {
    id: overrides.id ?? `ledger:${changeId}`,
    kind: 'change',
    provenance: {
      mode: 'imported',
      system: 'ledger',
      sourceId: changeId,
      sourceUrl: `https://bitbucket.org/org/identity-service/pull-requests/${changeId}`,
      capturedAt: NOW,
      ...overrides.provenance,
    },
    repository: overrides.repository ?? 'identity-service',
    changeId,
    title: overrides.title ?? 'Update auth flow',
    author: overrides.author ?? 'dev1',
    changedPaths: overrides.changedPaths ?? ['auth/login.ts'],
    linkedJiraKeys: overrides.linkedJiraKeys ?? ['SEC-1'],
    approvals:
      'approvals' in overrides
        ? overrides.approvals
        : [{ by: 'sec-reviewer', group: 'security-reviewers', at: '2026-12-05T09:00:00.000Z' }],
    checks: overrides.checks ?? [{ name: 'ci-security', status: 'pass' }],
    mergedAt: 'mergedAt' in overrides ? overrides.mergedAt : '2026-12-05T10:00:00.000Z',
    exceptionId: overrides.exceptionId,
    inlineException: overrides.inlineException,
  };
}

function makeConfluencePage(
  overrides: Partial<ConfluencePageEvidence> = {}
): ConfluencePageEvidence {
  const pageId = overrides.pageId ?? '10001';
  return {
    id: overrides.id ?? `confluence:${pageId}`,
    kind: 'confluence_page',
    provenance: {
      mode: 'live',
      system: 'confluence',
      sourceId: pageId,
      sourceUrl: `https://example.atlassian.net/wiki/spaces/SEC/pages/${pageId}`,
      capturedAt: NOW,
      ...overrides.provenance,
    },
    pageId,
    title: overrides.title ?? 'Security Policy',
    spaceKey: overrides.spaceKey ?? 'SEC',
    labels: overrides.labels ?? ['owner:platform-sec'],
    ownerAccountId: overrides.ownerAccountId,
    ownerLabel: overrides.ownerLabel,
    lastUpdatedAt: overrides.lastUpdatedAt ?? '2026-11-25T10:00:00.000Z',
    versionNumber: overrides.versionNumber ?? 3,
    fieldsReadable: overrides.fieldsReadable,
  };
}

function makeException(overrides: Partial<ExceptionRecord> = {}): ExceptionRecord {
  return {
    id: overrides.id ?? 'EXC-1',
    controlId: overrides.controlId ?? 'ctl_test_1',
    scope: overrides.scope ?? { repository: 'identity-service', recordIds: ['PR-101'] },
    reason: overrides.reason ?? 'Emergency outage mitigation',
    requester: overrides.requester ?? 'dev1',
    approver: 'approver' in overrides ? overrides.approver : 'sec-lead',
    owner: 'owner' in overrides ? overrides.owner : 'eng-manager',
    createdAt: overrides.createdAt ?? '2026-12-01T00:00:00.000Z',
    expiresAt: overrides.expiresAt ?? '2026-12-30T00:00:00.000Z',
    compensatingControl: overrides.compensatingControl ?? 'Post-deploy audit log review',
    status: overrides.status ?? 'active',
  };
}

function evalRule(
  rule: Rule,
  record: Evidence,
  opts: {
    control?: Control;
    jiraByKey?: Record<string, JiraIssueEvidence>;
    exceptions?: ExceptionRecord[];
    collection?: CollectionReport;
  } = {}
) {
  return evaluateSingleRule(rule, record, {
    control: opts.control ?? makeControl(),
    now: NOW,
    collection: opts.collection ?? makeCollection(),
    jiraByKey: opts.jiraByKey ?? {},
    exceptions: opts.exceptions ?? [],
  });
}

// ============================================================================
// 1. Four-Outcome Group Truth Tables (Section 9.1)
// ============================================================================

test('four-outcome group logic truth tables: ALL, ANY, AT_LEAST', () => {
  // ALL
  assert.equal(combineGroupOutcomes('all', ['pass', 'pass']), 'pass');
  assert.equal(combineGroupOutcomes('all', ['pass', 'not_applicable']), 'pass');
  assert.equal(combineGroupOutcomes('all', ['pass', 'unknown']), 'unknown');
  assert.equal(combineGroupOutcomes('all', ['pass', 'unknown', 'fail']), 'fail');
  assert.equal(combineGroupOutcomes('all', ['not_applicable', 'not_applicable']), 'not_applicable');

  // ANY
  assert.equal(combineGroupOutcomes('any', ['fail', 'unknown', 'pass']), 'pass');
  assert.equal(combineGroupOutcomes('any', ['fail', 'unknown']), 'unknown');
  assert.equal(combineGroupOutcomes('any', ['fail', 'fail']), 'fail');
  assert.equal(combineGroupOutcomes('any', ['not_applicable']), 'not_applicable');

  // AT_LEAST(2)
  assert.equal(combineGroupOutcomes('at_least', ['pass', 'pass', 'fail'], 2), 'pass');
  assert.equal(combineGroupOutcomes('at_least', ['pass', 'unknown', 'fail'], 2), 'unknown');
  assert.equal(combineGroupOutcomes('at_least', ['pass', 'fail', 'fail'], 2), 'fail');
  assert.equal(combineGroupOutcomes('at_least', ['unknown', 'unknown', 'fail'], 2), 'unknown');
  assert.equal(combineGroupOutcomes('at_least', ['not_applicable'], 2), 'not_applicable');
});

// ============================================================================
// 2. Unit Tests for All 14 Rules (R01–R14) Across All Four Outcomes
// ============================================================================

test('R01 field_required: pass, fail, unknown, not_applicable', () => {
  const rule: Rule = {
    id: 'r01',
    type: 'field_required',
    label: 'Due date set',
    severity: 'medium',
    appliesTo: 'jira_issue',
    when: [{ field: 'priority', op: 'eq', value: 'Critical' }],
    params: { field: 'duedate' },
  };

  assert.equal(evalRule(rule, makeJiraIssue({ dueDate: '2026-12-20' })).status, 'pass');
  assert.equal(evalRule(rule, makeJiraIssue({ dueDate: undefined })).status, 'fail');
  assert.equal(
    evalRule(rule, makeJiraIssue({ dueDate: undefined, fieldsReadable: { duedate: false } })).status,
    'unknown'
  );
  assert.equal(evalRule(rule, makeJiraIssue({ priority: 'Low' })).status, 'not_applicable');
});

test('R02 owner_required: pass, fail, unknown, not_applicable', () => {
  const rule: Rule = {
    id: 'r02',
    type: 'owner_required',
    label: 'Has owner',
    severity: 'high',
    appliesTo: 'jira_issue',
    params: { ownerField: 'assignee' },
  };

  assert.equal(evalRule(rule, makeJiraIssue({ assignee: 'alice' })).status, 'pass');
  assert.equal(evalRule(rule, makeJiraIssue({ assignee: undefined })).status, 'fail');
  assert.equal(
    evalRule(rule, makeJiraIssue({ assignee: undefined, fieldsReadable: { assignee: false } })).status,
    'unknown'
  );
  assert.equal(evalRule(rule, makeChange()).status, 'not_applicable');
});

test('R03 link_required: pass, fail, unknown, not_applicable', () => {
  const rule: Rule = {
    id: 'r03',
    type: 'link_required',
    label: 'Has remediation link',
    severity: 'medium',
    appliesTo: 'jira_issue',
    params: { linkType: 'Relates', direction: 'any', min: 1, targetIssueType: 'Task' },
  };

  assert.equal(
    evalRule(
      rule,
      makeJiraIssue({
        links: [{ type: 'Relates', direction: 'out', key: 'SEC-9', issueType: 'Task' }],
      })
    ).status,
    'pass'
  );
  assert.equal(evalRule(rule, makeJiraIssue({ links: [] })).status, 'fail');
  assert.equal(
    evalRule(rule, makeJiraIssue({ fieldsReadable: { issuelinks: false } })).status,
    'unknown'
  );
  assert.equal(evalRule(rule, makeConfluencePage()).status, 'not_applicable');
});

test('R04 status_allowed: pass, fail, unknown, not_applicable', () => {
  const rule: Rule = {
    id: 'r04',
    type: 'status_allowed',
    label: 'Allowed workflow status',
    severity: 'medium',
    appliesTo: 'jira_issue',
    params: { statuses: ['In Progress', 'Done'] },
  };

  assert.equal(evalRule(rule, makeJiraIssue({ status: 'Done' })).status, 'pass');
  assert.equal(evalRule(rule, makeJiraIssue({ status: 'Backlog' })).status, 'fail');
  assert.equal(evalRule(rule, makeJiraIssue({ status: '' })).status, 'unknown');
  assert.equal(evalRule(rule, makeChange()).status, 'not_applicable');
});

test('R05 due_date_met: pass, fail (overdue, done late, missing due), unknown, not_applicable', () => {
  const rule: Rule = {
    id: 'r05',
    type: 'due_date_met',
    label: 'Resolved by due date',
    severity: 'high',
    appliesTo: 'jira_issue',
    params: {},
  };

  // Open and not yet due -> pass
  assert.equal(
    evalRule(rule, makeJiraIssue({ statusCategory: 'inprogress', dueDate: '2026-12-20' })).status,
    'pass'
  );
  // Done on or before due date -> pass
  assert.equal(
    evalRule(
      rule,
      makeJiraIssue({
        statusCategory: 'done',
        dueDate: '2026-12-10',
        resolvedAt: '2026-12-10T10:00:00.000Z',
      })
    ).status,
    'pass'
  );
  // Open and overdue -> fail
  assert.equal(
    evalRule(rule, makeJiraIssue({ statusCategory: 'inprogress', dueDate: '2026-12-05' })).status,
    'fail'
  );
  // Done late -> fail
  assert.equal(
    evalRule(
      rule,
      makeJiraIssue({
        statusCategory: 'done',
        dueDate: '2026-12-05',
        resolvedAt: '2026-12-10T10:00:00.000Z',
      })
    ).status,
    'fail'
  );
  // Done but resolution date missing -> unknown
  assert.equal(
    evalRule(
      rule,
      makeJiraIssue({ statusCategory: 'done', dueDate: '2026-12-20', resolvedAt: undefined })
    ).status,
    'unknown'
  );
  assert.equal(evalRule(rule, makeChange()).status, 'not_applicable');
});

test('R06 within_sla_days: pass, fail, unknown, not_applicable', () => {
  const rule: Rule = {
    id: 'r06',
    type: 'within_sla_days',
    label: 'Resolved within 14 days',
    severity: 'high',
    appliesTo: 'jira_issue',
    params: { days: 14, from: 'createdAt', to: 'resolvedAt' },
  };

  assert.equal(
    evalRule(
      rule,
      makeJiraIssue({
        statusCategory: 'done',
        createdAt: '2026-12-01T00:00:00.000Z',
        resolvedAt: '2026-12-10T00:00:00.000Z',
      })
    ).status,
    'pass'
  );
  assert.equal(
    evalRule(
      rule,
      makeJiraIssue({
        statusCategory: 'inprogress',
        createdAt: '2026-11-01T00:00:00.000Z',
      })
    ).status,
    'fail'
  );
  assert.equal(
    evalRule(rule, makeJiraIssue({ createdAt: undefined })).status,
    'unknown'
  );
  assert.equal(evalRule(rule, makeChange()).status, 'not_applicable');
});

test('R07 freshness: pass, fail (including 0-day window mutation), unknown, not_applicable', () => {
  const rule: Rule = {
    id: 'r07',
    type: 'freshness',
    label: 'Reviewed within 365 days',
    severity: 'medium',
    appliesTo: 'confluence_page',
    params: { dateField: 'lastUpdatedAt', maxAgeDays: 365 },
  };

  assert.equal(evalRule(rule, makeConfluencePage({ lastUpdatedAt: '2026-11-25T10:00:00.000Z' })).status, 'pass');
  assert.equal(evalRule(rule, makeConfluencePage({ lastUpdatedAt: '2024-01-01T00:00:00.000Z' })).status, 'fail');
  assert.equal(
    evalRule(
      { ...rule, params: { dateField: 'lastUpdatedAt', maxAgeDays: 0 } },
      makeConfluencePage({ lastUpdatedAt: '2026-12-09T10:00:00.000Z' })
    ).status,
    'fail'
  );
  assert.equal(
    evalRule(rule, makeConfluencePage({ lastUpdatedAt: '' })).status,
    'unknown'
  );
  assert.equal(evalRule(rule, makeJiraIssue()).status, 'not_applicable');
});

test('R08 linked_item_timing: pass, fail, unknown, not_applicable (open incident)', () => {
  const rule: Rule = {
    id: 'r08',
    type: 'linked_item_timing',
    label: 'Follow-up created within 14 days',
    severity: 'medium',
    appliesTo: 'jira_issue',
    params: { linkType: 'Relates', maxDaysAfterResolved: 14 },
  };

  const resolvedInc = makeJiraIssue({
    statusCategory: 'done',
    resolvedAt: '2026-11-20T00:00:00.000Z',
    links: [{ type: 'Relates', direction: 'out', key: 'SEC-99', createdAt: '2026-11-25T00:00:00.000Z' }],
  });
  assert.equal(evalRule(rule, resolvedInc).status, 'pass');

  const lateInc = makeJiraIssue({
    statusCategory: 'done',
    resolvedAt: '2026-11-01T00:00:00.000Z',
    links: [{ type: 'Relates', direction: 'out', key: 'SEC-99', createdAt: '2026-11-25T00:00:00.000Z' }],
  });
  assert.equal(evalRule(rule, lateInc).status, 'fail');

  const unknownDateInc = makeJiraIssue({
    statusCategory: 'done',
    resolvedAt: '2026-11-20T00:00:00.000Z',
    links: [{ type: 'Relates', direction: 'out', key: 'SEC-99' }],
  });
  assert.equal(evalRule(rule, unknownDateInc).status, 'unknown');

  const openInc = makeJiraIssue({ statusCategory: 'inprogress' });
  assert.equal(evalRule(rule, openInc).status, 'not_applicable');
});

test('R09 linked_issue_required: pass, fail, unknown (Jira lookup failed), not_applicable', () => {
  const rule: Rule = {
    id: 'r09',
    type: 'linked_issue_required',
    label: 'Linked Jira security issue exists',
    severity: 'high',
    appliesTo: 'change',
    params: { label: 'security-review' },
  };

  const secIssue = makeJiraIssue({ key: 'SEC-10', labels: ['security-review'] });

  assert.equal(
    evalRule(rule, makeChange({ linkedJiraKeys: ['SEC-10'] }), { jiraByKey: { 'SEC-10': secIssue } }).status,
    'pass'
  );
  assert.equal(evalRule(rule, makeChange({ linkedJiraKeys: [] })).status, 'fail');
  assert.equal(
    evalRule(rule, makeChange({ linkedJiraKeys: ['SEC-10'] }), {
      collection: makeCollection({ jiraLookupFailed: true }),
    }).status,
    'unknown'
  );
  assert.equal(evalRule(rule, makeJiraIssue()).status, 'not_applicable');
});

test('R10 reviewer_approval: pass, fail, unknown (approvals absent), not_applicable', () => {
  const rule: Rule = {
    id: 'r10',
    type: 'reviewer_approval',
    label: 'Security reviewer approved',
    severity: 'critical',
    appliesTo: 'change',
    params: { group: 'security-reviewers', min: 1 },
  };

  assert.equal(evalRule(rule, makeChange()).status, 'pass');
  assert.equal(evalRule(rule, makeChange({ approvals: [] })).status, 'fail');
  assert.equal(evalRule(rule, makeChange({ approvals: undefined })).status, 'unknown');
  assert.equal(evalRule(rule, makeJiraIssue()).status, 'not_applicable');
});

test('R11 approval_before_merge: pass, fail (after merge), unknown (missing timestamp), not_applicable', () => {
  const rule: Rule = {
    id: 'r11',
    type: 'approval_before_merge',
    label: 'Approval occurred before merge',
    severity: 'critical',
    appliesTo: 'change',
    params: { group: 'security-reviewers' },
  };

  assert.equal(evalRule(rule, makeChange()).status, 'pass');
  assert.equal(
    evalRule(
      rule,
      makeChange({
        approvals: [{ by: 'sec-rev', group: 'security-reviewers', at: '2026-12-05T12:00:00.000Z' }],
        mergedAt: '2026-12-05T10:00:00.000Z',
      })
    ).status,
    'fail'
  );
  assert.equal(
    evalRule(
      rule,
      makeChange({
        approvals: [{ by: 'sec-rev', group: 'security-reviewers', at: undefined }],
        mergedAt: '2026-12-05T10:00:00.000Z',
      })
    ).status,
    'unknown'
  );
  assert.equal(evalRule(rule, makeChange({ approvals: [] })).status, 'not_applicable');
});

test('R12 exception_valid: valid, expired, missing owner, self-approved, out of scope, unknown, N/A', () => {
  const rule: Rule = {
    id: 'r12',
    type: 'exception_valid',
    label: 'Exception is valid and active',
    severity: 'high',
    appliesTo: 'change',
    params: {},
  };

  // No exception -> N/A
  assert.equal(evalRule(rule, makeChange()).status, 'not_applicable');

  // Valid exception -> pass
  const validEx = makeException({ expiresAt: '2026-12-20T00:00:00.000Z' });
  assert.equal(
    evalRule(rule, makeChange({ exceptionId: 'EXC-1' }), { exceptions: [validEx] }).status,
    'pass'
  );

  // Expired before merge -> fail
  const expiredEx = makeException({ expiresAt: '2026-12-04T00:00:00.000Z' });
  assert.equal(
    evalRule(rule, makeChange({ exceptionId: 'EXC-1' }), { exceptions: [expiredEx] }).status,
    'fail'
  );

  // Missing owner -> fail
  const unownedEx = makeException({ owner: '' });
  assert.equal(
    evalRule(rule, makeChange({ exceptionId: 'EXC-1' }), { exceptions: [unownedEx] }).status,
    'fail'
  );

  // Self-approved -> fail
  const selfApprovedEx = makeException({ requester: 'dev1', approver: 'dev1' });
  assert.equal(
    evalRule(rule, makeChange({ exceptionId: 'EXC-1' }), { exceptions: [selfApprovedEx] }).status,
    'fail'
  );

  // Out-of-scope repository -> fail
  const wrongRepoEx = makeException({ scope: { repository: 'billing-service', recordIds: ['PR-101'] } });
  assert.equal(
    evalRule(rule, makeChange({ exceptionId: 'EXC-1' }), { exceptions: [wrongRepoEx] }).status,
    'fail'
  );

  // Referenced exception missing -> unknown
  assert.equal(evalRule(rule, makeChange({ exceptionId: 'EXC-MISSING' })).status, 'unknown');
});

test('R13 checks_passed: pass, fail, unknown (pending/missing), not_applicable', () => {
  const rule: Rule = {
    id: 'r13',
    type: 'checks_passed',
    label: 'Required CI checks passed',
    severity: 'medium',
    appliesTo: 'change',
    params: { requiredChecks: ['ci-security'] },
  };

  assert.equal(evalRule(rule, makeChange({ checks: [{ name: 'ci-security', status: 'pass' }] })).status, 'pass');
  assert.equal(evalRule(rule, makeChange({ checks: [{ name: 'ci-security', status: 'fail' }] })).status, 'fail');
  assert.equal(evalRule(rule, makeChange({ checks: [{ name: 'ci-security', status: 'pending' }] })).status, 'unknown');
  assert.equal(evalRule(rule, makeJiraIssue()).status, 'not_applicable');
});

test('R14 source_consistency: pass, fail (disagreement), unknown (Jira unavailable), not_applicable', () => {
  const rule: Rule = {
    id: 'r14',
    type: 'source_consistency',
    label: 'Jira and change evidence agree',
    severity: 'medium',
    appliesTo: 'change',
    params: {},
  };

  const agreeing = makeJiraIssue({ key: 'SEC-1', fields: { changeId: 'PR-101' } });
  const disagreeing = makeJiraIssue({ key: 'SEC-1', fields: { changeId: 'PR-999' } });

  assert.equal(
    evalRule(rule, makeChange({ linkedJiraKeys: ['SEC-1'] }), { jiraByKey: { 'SEC-1': agreeing } }).status,
    'pass'
  );
  assert.equal(
    evalRule(rule, makeChange({ linkedJiraKeys: ['SEC-1'] }), { jiraByKey: { 'SEC-1': disagreeing } }).status,
    'fail'
  );
  assert.equal(
    evalRule(rule, makeChange({ linkedJiraKeys: ['SEC-1'] }), {
      collection: makeCollection({ jiraLookupFailed: true }),
    }).status,
    'unknown'
  );
  assert.equal(evalRule(rule, makeChange({ linkedJiraKeys: [] })).status, 'not_applicable');
});

// ============================================================================
// 3. State Precedence, Confidence Separation, Exceptions & Triage Reopen
// ============================================================================

test('control state precedence: blocked > degraded > insufficient_evidence > at_risk > ready_for_review', () => {
  const control = makeControl();

  // Blocked on permission error
  const blocked = evaluateControl(
    control,
    [makeJiraIssue()],
    makeEvalContext({
      collection: makeCollection({
        errors: [{ system: 'jira', kind: 'permission_denied', message: 'Missing read:jira-work' }],
      }),
    })
  );
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.confidence, 'unknown');

  // Degraded beats truncation (known high failure is never hidden by missing evidence)
  const degradedEvenIfTruncated = evaluateControl(
    control,
    [makeJiraIssue({ assignee: undefined })],
    makeEvalContext({
      collection: makeCollection({ truncated: true }),
    })
  );
  assert.equal(degradedEvenIfTruncated.state, 'degraded');
  assert.equal(degradedEvenIfTruncated.confidence, 'low');

  // Insufficient evidence on empty population when allowEmptyPopulation=false
  const empty = evaluateControl(control, [], makeEvalContext());
  assert.equal(empty.state, 'insufficient_evidence');

  // Ready for review with moderate confidence when allowEmptyPopulation=true
  const emptyAllowed = evaluateControl(
    makeControl({ allowEmptyPopulation: true }),
    [],
    makeEvalContext()
  );
  assert.equal(emptyAllowed.state, 'ready_for_review');
  assert.equal(emptyAllowed.confidence, 'moderate');

  // At risk on medium-severity failure only
  const medControl = makeControl({
    rules: {
      op: 'all',
      children: [
        {
          id: 'r_due',
          type: 'field_required',
          label: 'Due date set',
          severity: 'medium',
          appliesTo: 'jira_issue',
          params: { field: 'duedate' },
        },
      ],
    },
  });
  const atRisk = evaluateControl(
    medControl,
    [makeJiraIssue({ dueDate: undefined })],
    makeEvalContext()
  );
  assert.equal(atRisk.state, 'at_risk');
  assert.equal(atRisk.confidence, 'high');

  // Ready for review when all live Jira records pass
  const ready = evaluateControl(control, [makeJiraIssue({ assignee: 'alice' })], makeEvalContext());
  assert.equal(ready.state, 'ready_for_review');
  assert.equal(ready.confidence, 'high');
});

test('confidence ignores displayTags and caps imported evidence at moderate', () => {
  const control = makeControl({
    rules: {
      op: 'all',
      children: [
        {
          id: 'r_rev',
          type: 'reviewer_approval',
          label: 'Security reviewer approved',
          severity: 'critical',
          appliesTo: 'change',
          params: { group: 'security-reviewers', min: 1 },
        },
      ],
    },
  });

  const tagged = makeChange({
    provenance: {
      mode: 'imported',
      system: 'ledger',
      sourceId: 'PR-101',
      capturedAt: NOW,
      displayTags: ['Custom tag A', 'Custom tag B'],
    },
  });
  const untagged = makeChange({
    provenance: {
      mode: 'imported',
      system: 'ledger',
      sourceId: 'PR-101',
      capturedAt: NOW,
    },
  });

  const r1 = evaluateControl(control, [tagged], makeEvalContext());
  const r2 = evaluateControl(control, [untagged], makeEvalContext());

  assert.equal(r1.state, 'ready_for_review');
  assert.equal(r1.confidence, 'moderate');
  assert.deepEqual(r1.confidenceReasons, r2.confidenceReasons);
  assert.equal(r1.state, r2.state);
});

test('valid exception overlays failed check without degrading control state; expired exception fails', () => {
  const control = makeControl({
    rules: {
      op: 'all',
      children: [
        {
          id: 'r_rev',
          type: 'reviewer_approval',
          label: 'Security reviewer approved',
          severity: 'critical',
          appliesTo: 'change',
          params: { group: 'security-reviewers', min: 1 },
        },
        {
          id: 'r_exc',
          type: 'exception_valid',
          label: 'Exception valid',
          severity: 'high',
          appliesTo: 'change',
          params: {},
        },
      ],
    },
  });

  const prWithoutApproval = makeChange({ approvals: [], exceptionId: 'EXC-1' });
  const validEx = makeException({ expiresAt: '2027-02-01T00:00:00.000Z' });
  const resValid = evaluateControl(
    control,
    [prWithoutApproval],
    makeEvalContext({ exceptions: [validEx] })
  );

  assert.equal(resValid.state, 'ready_for_review');
  const revCheck = resValid.checks.find((c) => c.ruleId === 'r_rev');
  assert.equal(revCheck?.status, 'fail');
  assert.equal(revCheck?.excepted, true);

  // Now expire the exception -> both R10 and R12 count -> degraded + critical priority
  const expiredEx = makeException({ expiresAt: '2026-12-01T00:00:00.000Z' });
  const resExpired = evaluateControl(
    control,
    [prWithoutApproval],
    makeEvalContext({ exceptions: [expiredEx] })
  );
  assert.equal(resExpired.state, 'degraded');
  assert.equal(resExpired.priority, 'critical');
});

test('triage semantics: accepted risk reopens on expiry; false positive reopens when evidence changes', () => {
  const control = makeControl();
  const issue = makeJiraIssue({ key: 'SEC-7', assignee: undefined });
  const findingKey = computeFindingKey(control.id, 'r_owner', issue.id);
  const originalHash = computeRecordHash(issue);

  // Active accepted risk prevents degraded and de-escalates priority
  const acceptedActive = evaluateControl(
    control,
    [issue],
    makeEvalContext({
      triage: {
        [findingKey]: {
          findingKey,
          decision: 'accept_risk',
          reason: 'Temporary coverage gap',
          expiresAt: '2027-02-01',
          owner: 'sec-lead',
          recordHash: originalHash,
          decidedBy: 'sec-lead',
          decidedAt: '2026-12-09T00:00:00.000Z',
          evaluationId: 'eval_prev',
        },
      },
    })
  );
  assert.equal(acceptedActive.state, 'ready_for_review');
  assert.equal(acceptedActive.findings[0]?.status, 'accepted');
  assert.equal(acceptedActive.priority, 'medium');

  // Expired accepted risk reopens automatically -> degraded
  const acceptedExpired = evaluateControl(
    control,
    [issue],
    makeEvalContext({
      triage: {
        [findingKey]: {
          findingKey,
          decision: 'accept_risk',
          reason: 'Temporary coverage gap',
          expiresAt: '2026-12-01',
          owner: 'sec-lead',
          recordHash: originalHash,
          decidedBy: 'sec-lead',
          decidedAt: '2026-11-20T00:00:00.000Z',
          evaluationId: 'eval_prev',
        },
      },
    })
  );
  assert.equal(acceptedExpired.state, 'degraded');
  assert.equal(acceptedExpired.findings[0]?.status, 'open');
  assert.ok(acceptedExpired.findings[0]?.reopenedReason?.includes('expired'));

  // False positive stays excluded when only capturedAt changes
  const issueRecaptured = makeJiraIssue({
    key: 'SEC-7',
    assignee: undefined,
    provenance: { mode: 'live', system: 'jira', sourceId: 'SEC-7', capturedAt: '2026-12-10T11:55:00.000Z' },
  });
  const fpStable = evaluateControl(
    control,
    [issueRecaptured],
    makeEvalContext({
      triage: {
        [findingKey]: {
          findingKey,
          decision: 'false_positive',
          reason: 'Bot ticket',
          recordHash: originalHash,
          decidedBy: 'sec-lead',
          decidedAt: '2026-12-09T00:00:00.000Z',
          evaluationId: 'eval_prev',
        },
      },
    })
  );
  assert.equal(fpStable.findings[0]?.status, 'false_positive');
  assert.equal(fpStable.state, 'ready_for_review');

  // Changing real evidence field (summary) invalidates hash and reopens false positive
  const issueMutated = makeJiraIssue({
    key: 'SEC-7',
    assignee: undefined,
    summary: 'Actually a real prod auth incident',
  });
  const fpReopened = evaluateControl(
    control,
    [issueMutated],
    makeEvalContext({
      triage: {
        [findingKey]: {
          findingKey,
          decision: 'false_positive',
          reason: 'Bot ticket',
          recordHash: originalHash,
          decidedBy: 'sec-lead',
          decidedAt: '2026-12-09T00:00:00.000Z',
          evaluationId: 'eval_prev',
        },
      },
    })
  );
  assert.equal(fpReopened.findings[0]?.status, 'open');
  assert.equal(fpReopened.state, 'degraded');
  assert.ok(fpReopened.findings[0]?.reopenedReason?.includes('evidence changed'));
});

test('describeRuleNode renders plain language & validateControl catches mismatched kinds', () => {
  const tree: RuleNode = {
    op: 'all',
    children: [
      {
        id: 'r1',
        type: 'linked_issue_required',
        label: 'Linked Jira issue',
        severity: 'high',
        appliesTo: 'change',
        params: { issueType: 'Security Review' },
      },
      {
        id: 'r2',
        type: 'reviewer_approval',
        label: 'Security approval',
        severity: 'critical',
        appliesTo: 'change',
        params: { group: 'security-reviewers', min: 1 },
      },
    ],
  };

  const text = describeRuleNode(tree, 'A production authentication change');
  assert.ok(text.includes('A production authentication change passes when ALL of:'));
  assert.ok(text.includes('Security Review'));
  assert.ok(text.includes('security-reviewers'));

  const badControl = makeControl({
    rules: {
      op: 'all',
      children: [
        {
          id: 'bad_rule',
          type: 'approval_before_merge',
          label: 'Invalid kind',
          severity: 'high',
          appliesTo: 'jira_issue',
          params: {},
        },
      ],
    },
  });
  const errs = validateControl(badControl);
  assert.ok(errs.length > 0);
  const res = evaluateControl(badControl, [makeJiraIssue()], makeEvalContext());
  assert.equal(res.state, 'blocked');
});

test('diffEvaluations detects resolved, introduced, changed, and unchanged items accurately', () => {
  const control = makeControl();
  const beforeIssues = [
    makeJiraIssue({ key: 'OPS-1', assignee: undefined }),
    makeJiraIssue({ key: 'OPS-2', assignee: 'carol' }),
  ];
  const afterIssues = [
    makeJiraIssue({ key: 'OPS-1', assignee: 'dave' }), // fixed!
    makeJiraIssue({ key: 'OPS-2', assignee: 'carol' }), // unchanged
    makeJiraIssue({ key: 'OPS-3', assignee: undefined }), // newly introduced failure
  ];

  const prev = evaluateControl(control, beforeIssues, makeEvalContext({ evaluationId: 'eval_1' }));
  const curr = evaluateControl(control, afterIssues, makeEvalContext({ evaluationId: 'eval_2' }));
  const diff = diffEvaluations(prev, curr);

  const key1 = computeFindingKey(control.id, 'r_owner', 'jira:OPS-1');
  const key3 = computeFindingKey(control.id, 'r_owner', 'jira:OPS-3');

  assert.equal(diff.fromId, 'eval_1');
  assert.equal(diff.toId, 'eval_2');
  assert.deepEqual(diff.resolved, [key1]);
  assert.deepEqual(diff.introduced, [key3]);
  assert.equal(diff.unchanged, 1);
  assert.equal(
    computeIdempotencyKey('c1', 'e1', 'jira_issue', 'r_owner'),
    computeIdempotencyKey('c1', 'e1', 'jira_issue', 'r_owner')
  );
});

// ============================================================================
// 4. Anti-Fixture Guard G4: Brand-New Custom Control With Arbitrary IDs
// ============================================================================

test('G4: evaluates a brand-new user control on arbitrary project and random IDs', () => {
  const randSuffix = Math.random().toString(36).slice(2, 8).toUpperCase();
  const projKey = `Z${randSuffix.slice(0, 4)}`;
  const customControl = makeControl({
    id: `ctl_custom_${randSuffix}`,
    name: `Custom Audit Gate ${randSuffix}`,
    scope: {
      jira: { projects: [projKey], issueTypes: ['Bug'] },
      populationFilter: [{ field: 'labels', op: 'contains', value: 'prod-sev1' }],
      maxRecords: 50,
    },
    rules: {
      op: 'all',
      children: [
        {
          id: `rule_owner_${randSuffix}`,
          type: 'owner_required',
          label: 'Bug has assignee',
          severity: 'high',
          appliesTo: 'jira_issue',
          params: { ownerField: 'assignee' },
        },
        {
          id: `rule_due_${randSuffix}`,
          type: 'due_date_met',
          label: 'Bug meets due date',
          severity: 'high',
          appliesTo: 'jira_issue',
          params: {},
        },
      ],
    },
  });

  const records: Evidence[] = [
    makeJiraIssue({
      key: `${projKey}-11`,
      projectKey: projKey,
      issueType: 'Bug',
      labels: ['prod-sev1'],
      assignee: 'maya',
      dueDate: '2026-12-25',
    }),
    makeJiraIssue({
      key: `${projKey}-12`,
      projectKey: projKey,
      issueType: 'Bug',
      labels: ['prod-sev1'],
      assignee: undefined,
      dueDate: '2026-12-01',
    }),
    makeJiraIssue({
      key: `${projKey}-13`,
      projectKey: projKey,
      issueType: 'Bug',
      labels: ['minor'], // filtered out by populationFilter
      assignee: undefined,
    }),
  ];

  const result = evaluateControl(customControl, records, makeEvalContext());
  assert.equal(result.scopeSummary.matched, 3);
  assert.equal(result.scopeSummary.evaluated, 2);
  assert.equal(result.counts.passed, 1);
  assert.equal(result.counts.failed, 1);
  assert.equal(result.state, 'degraded');
  assert.equal(result.confidence, 'high');
});

// ============================================================================
// 5. Property-Based Invariants (Section 12.2 — All 8 Properties via fast-check)
// ============================================================================

const OUTCOME_RANK: Record<Outcome, number> = {
  fail: 0,
  unknown: 1,
  pass: 2,
  not_applicable: -1,
};

const STATE_QUALITY: Record<ControlState, number> = {
  blocked: 0,
  degraded: 1,
  insufficient_evidence: 2,
  at_risk: 3,
  ready_for_review: 4,
};

const outcomeArb = fc.constantFrom<Outcome>('pass', 'fail', 'unknown', 'not_applicable');

test('Property 1: replacing pass with unknown never improves group result; unknown never becomes pass', () => {
  fc.assert(
    fc.property(
      fc.constantFrom<'all' | 'any' | 'at_least'>('all', 'any', 'at_least'),
      fc.array(outcomeArb, { minLength: 1, maxLength: 10 }),
      fc.integer({ min: 1, max: 5 }),
      (op, outcomes, min) => {
        const before = combineGroupOutcomes(op, outcomes, min);
        const replaced = outcomes.map((o) => (o === 'pass' ? 'unknown' : o));
        const after = combineGroupOutcomes(op, replaced, min);

        if (before !== 'not_applicable' && after !== 'not_applicable') {
          assert.ok(OUTCOME_RANK[after] <= OUTCOME_RANK[before]);
        }
        // Without any pass, none of ALL / ANY / AT_LEAST(min>=1) can ever return pass.
        assert.notEqual(after, 'pass');
      }
    )
  );
});

test('Property 2: adding a failing record to an evaluated population never improves control state', () => {
  const control = makeControl();

  fc.assert(
    fc.property(
      fc.array(fc.constantFrom<'pass' | 'fail' | 'unknown'>('pass', 'fail', 'unknown'), {
        minLength: 1,
        maxLength: 8,
      }),
      (kinds) => {
        const baseEvidence: JiraIssueEvidence[] = kinds.map((k, idx) =>
          makeJiraIssue({
            key: `P2-${idx + 1}`,
            assignee: k === 'pass' ? 'alice' : undefined,
            fieldsReadable: k === 'unknown' ? { assignee: false } : {},
          })
        );

        const extraFailure = makeJiraIssue({
          key: 'P2-999',
          assignee: undefined,
        });

        const before = evaluateControl(control, baseEvidence, makeEvalContext());
        const after = evaluateControl(control, [...baseEvidence, extraFailure], makeEvalContext());

        assert.ok(
          STATE_QUALITY[after.state] <= STATE_QUALITY[before.state],
          `State unexpectedly improved from ${before.state} to ${after.state}`
        );
      }
    )
  );
});

test('Property 3 & 4 & 8: order independence, determinism, and finding-key stability', () => {
  const control = makeControl({
    rules: {
      op: 'all',
      children: [
        {
          id: 'r_owner',
          type: 'owner_required',
          label: 'Owner',
          severity: 'high',
          appliesTo: 'jira_issue',
          params: { ownerField: 'assignee' },
        },
        {
          id: 'r_due',
          type: 'field_required',
          label: 'Due date',
          severity: 'medium',
          appliesTo: 'jira_issue',
          params: { field: 'duedate' },
        },
      ],
    },
  });

  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          hasOwner: fc.boolean(),
          hasDue: fc.boolean(),
          weight: fc.integer(),
        }),
        { minLength: 1, maxLength: 10 }
      ),
      (specs) => {
        const issues = specs.map((s, idx) =>
          makeJiraIssue({
            key: `ORD-${idx + 1}`,
            assignee: s.hasOwner ? 'alice' : undefined,
            dueDate: s.hasDue ? '2026-12-20' : undefined,
          })
        );

        const shuffled = [...issues]
          .map((item, idx) => ({ item, w: specs[idx]?.weight ?? 0 }))
          .sort((a, b) => a.w - b.w)
          .map((x) => x.item);

        const resA = evaluateControl(control, issues, makeEvalContext());
        const resB = evaluateControl(control, issues, makeEvalContext());
        const resShuffled = evaluateControl(control, shuffled, makeEvalContext());

        // Property 4: deterministic on identical input
        assert.deepEqual(resA, resB);

        // Property 3: order-independent
        assert.deepEqual(resA, resShuffled);

        // Property 8: finding keys identical across reorder and recheck
        assert.deepEqual(
          resA.findings.map((f) => f.key),
          resShuffled.findings.map((f) => f.key)
        );
      }
    )
  );
});

test('Property 5: truncated evaluation is never ready_for_review and confidence is never above low', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 5 }),
      fc.integer({ min: 1, max: 5 }),
      (cap, extra) => {
        const total = cap + extra;
        const control = makeControl({ scope: { maxRecords: cap } });
        const allPassing = Array.from({ length: total }, (_, idx) =>
          makeJiraIssue({ key: `CAP-${idx + 1}`, assignee: 'alice' })
        );

        const res = evaluateControl(control, allPassing, makeEvalContext());
        assert.equal(res.scopeSummary.truncated, true);
        assert.notEqual(res.state, 'ready_for_review');
        assert.ok(res.confidence === 'low' || res.confidence === 'unknown');
      }
    )
  );
});

test('Property 6: empty population is never ready_for_review unless allowEmptyPopulation is true', () => {
  fc.assert(
    fc.property(fc.boolean(), (allowEmpty) => {
      const control = makeControl({ allowEmptyPopulation: allowEmpty });
      const res = evaluateControl(control, [], makeEvalContext());

      if (!allowEmpty) {
        assert.notEqual(res.state, 'ready_for_review');
        assert.equal(res.state, 'insufficient_evidence');
      } else {
        assert.equal(res.state, 'ready_for_review');
        assert.equal(res.confidence, 'moderate');
      }
    })
  );
});

test('Property 7: AT_LEAST(n) is monotonic — raising n never turns fail into pass', () => {
  fc.assert(
    fc.property(
      fc.array(outcomeArb, { minLength: 1, maxLength: 10 }),
      fc.integer({ min: 1, max: 10 }),
      fc.integer({ min: 1, max: 10 }),
      (outcomes, a, b) => {
        const lowN = Math.min(a, b);
        const highN = Math.max(a, b);
        const resLow = combineGroupOutcomes('at_least', outcomes, lowN);
        const resHigh = combineGroupOutcomes('at_least', outcomes, highN);

        if (resLow !== 'not_applicable' && resHigh !== 'not_applicable') {
          assert.ok(OUTCOME_RANK[resHigh] <= OUTCOME_RANK[resLow]);
        }
        if (resLow === 'fail') {
          assert.notEqual(resHigh, 'pass');
        }
      }
    )
  );
});