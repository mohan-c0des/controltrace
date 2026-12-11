/**
 * ControlTrace v3 — Triage, Exception Lifecycle & Remediation Tests (WP08B)
 *
 * Verifies WP08 acceptance criteria (Sections 10 F07/F08/F13 & 15.2):
 * 1. TriageService validation, persistence, audit logging, and live Recheck
 *    integration (`false_positive` auto-reopen on evidence mutation;
 *    `accept_risk` auto-reopen on expiry).
 * 2. ExceptionService policy enforcement (distinct approver, max duration,
 *    allowExceptions toggle), time-based status progression (`requested` ->
 *    `active` -> `expiring_soon` -> `expired` -> `closed`), and evaluation
 *    overlay behavior on Recheck.
 * 3. RemediationService two-step confirmed Jira writes via `draft_repair_plan`
 *    and `confirm_repair_plan`:
 *    - Zero external writes during draft step.
 *    - Dynamic discovery of Jira issue types, create-screen fields (omitting
 *      fields absent from screen to avoid HTTP 400), and issue link types.
 *    - Automatic Jira issue creation with ADF body + links to affected issues.
 *    - Strict idempotency: repeated confirmations create zero duplicates.
 *    - Honest partial-failure reporting & safe retry of failed items only.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { InMemoryKvStore } from '../../src/storage/keys';
import { createRepositories } from '../../src/storage/repo';
import {
  ServiceValidationError,
  createCoreServices,
  type CreateControlInput,
} from '../../src/services/core';
import { EvaluationService } from '../../src/services/evaluation';
import {
  computeEffectiveExceptionStatus,
  createGovernanceServices,
} from '../../src/services/remediation';
import {
  JiraClient,
  type JiraTransport,
  type JiraTransportRequest,
  type JiraTransportResponse,
  type RawJiraIssueDto,
} from '../../src/integrations/jiraClient';
import { buildToolDataProvider } from '../../src/resolvers/index';
import { createToolHandlers } from '../../src/tools/contract';

const SITE_ID = 'site-wp08-test';
const SITE_URL = 'https://mohanonnly.atlassian.net';

// ============================================================================
// 1. Test Helpers & Stateful Mock Jira REST v3 Server
// ============================================================================

function jsonResponse(status: number, body: unknown): JiraTransportResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async text(): Promise<string> {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

function makeRawIssue(
  key: string,
  overrides: {
    summary?: string;
    assignee?: { accountId: string; displayName: string } | null;
    duedate?: string | null;
  } = {}
): RawJiraIssueDto {
  return {
    id: `40${key.replace(/\D/g, '') || '1'}`,
    key,
    self: `${SITE_URL}/rest/api/3/issue/${key}`,
    fields: {
      project: { id: '10000', key: 'KAN', name: 'Kanban Security' },
      issuetype: { id: '10003', name: 'Task', subtask: false },
      summary: overrides.summary ?? `Security item ${key}`,
      status: {
        id: '3',
        name: 'In Progress',
        statusCategory: { key: 'indeterminate' },
      },
      priority: { id: '1', name: 'Critical' },
      labels: ['security'],
      components: [],
      assignee:
        'assignee' in overrides
          ? overrides.assignee
          : { accountId: 'acc-alice', displayName: 'Alice Chen' },
      reporter: { accountId: 'acc-mohan', displayName: 'Mohan Krishna' },
      duedate: 'duedate' in overrides ? overrides.duedate : '2026-12-25',
      created: '2026-12-01T10:00:00.000Z',
      resolutiondate: null,
      updated: '2026-12-11T10:00:00.000Z',
      issuelinks: [],
    },
  };
}

function makeControlInput(
  overrides: Partial<CreateControlInput> = {}
): CreateControlInput {
  return {
    id: overrides.id ?? 'ctl_wp08_owner',
    name: overrides.name ?? 'Critical KAN tasks require an assignee',
    statement:
      overrides.statement ??
      'Every critical Jira task in KAN must have an assigned owner.',
    owner: 'sec-ops',
    severity: 'high',
    reviewWindowDays: 30,
    scope: {
      jira: { projects: ['KAN'], issueTypes: ['Task'] },
      populationFilter: [{ field: 'priority', op: 'eq', value: 'Critical' }],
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
    exceptionPolicy: overrides.exceptionPolicy ?? {
      allowExceptions: true,
      requireDistinctApprover: true,
      maxDurationDays: 30,
      expiringSoonDays: 14,
    },
    allowEmptyPopulation: false,
  };
}

interface MockJiraState {
  issues: RawJiraIssueDto[];
  createScreenFieldIds: string[];
  createdPayloads: Record<string, unknown>[];
  createdLinks: { typeName: string; inward: string; outward: string }[];
  failLinkForOutwardKeyOnce?: string;
}

function createMockJiraHarness(initialIssues: RawJiraIssueDto[]) {
  const state: MockJiraState = {
    issues: initialIssues,
    createScreenFieldIds: ['summary', 'description', 'labels'], // Intentionally omits 'duedate'
    createdPayloads: [],
    createdLinks: [],
  };

  let nextCreatedNum = 500;

  const transport: JiraTransport = {
    async request(req: JiraTransportRequest): Promise<JiraTransportResponse> {
      if (req.path === '/rest/api/3/search/jql') {
        return jsonResponse(200, { issues: state.issues, isLast: true });
      }

      if (req.path.includes('/createmeta/KAN/issuetypes/')) {
        return jsonResponse(200, {
          fields: state.createScreenFieldIds.map((fieldId) => ({
            fieldId,
            name: fieldId,
            required: fieldId === 'summary',
          })),
        });
      }

      if (req.path.includes('/createmeta/KAN/issuetypes')) {
        return jsonResponse(200, {
          issueTypes: [
            { id: '10002', name: 'Sub-task', subtask: true },
            { id: '10003', name: 'Task', subtask: false },
            { id: '10004', name: 'Bug', subtask: false },
          ],
        });
      }

      if (req.path === '/rest/api/3/issueLinkType') {
        return jsonResponse(200, {
          issueLinkTypes: [
            { id: '100', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
            { id: '101', name: 'Relates', inward: 'relates to', outward: 'relates to' },
          ],
        });
      }

      if (req.method === 'POST' && req.path === '/rest/api/3/issue') {
        const body = (req.body ?? {}) as { fields: Record<string, unknown> };
        state.createdPayloads.push(body.fields);
        nextCreatedNum += 1;
        const key = `KAN-${nextCreatedNum}`;
        return jsonResponse(201, {
          id: String(90000 + nextCreatedNum),
          key,
          self: `${SITE_URL}/rest/api/3/issue/${90000 + nextCreatedNum}`,
        });
      }

      if (req.method === 'POST' && req.path === '/rest/api/3/issueLink') {
        const body = (req.body ?? {}) as {
          type?: { name?: string };
          inwardIssue?: { key?: string };
          outwardIssue?: { key?: string };
        };
        const outward = body.outwardIssue?.key ?? '';
        if (
          state.failLinkForOutwardKeyOnce &&
          outward === state.failLinkForOutwardKeyOnce
        ) {
          state.failLinkForOutwardKeyOnce = undefined;
          return jsonResponse(503, { message: 'Temporary link service outage' });
        }
        state.createdLinks.push({
          typeName: body.type?.name ?? '',
          inward: body.inwardIssue?.key ?? '',
          outward,
        });
        return jsonResponse(201, {});
      }

      return jsonResponse(404, { message: `Unhandled mock path ${req.path}` });
    },
  };

  const jiraClient = new JiraClient({
    transport,
    siteBaseUrl: SITE_URL,
    maxRetries: 0,
    sleep: async () => {},
  });

  return { state, jiraClient };
}

// ============================================================================
// 2. TriageService Tests (Validation, Expiry & False-Positive Auto-Reopen)
// ============================================================================

test('TriageService validates decisions, keeps false_positive stable on unchanged recheck, and auto-reopens on evidence edit or risk expiry', async () => {
  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  let currentTime = '2026-12-11T10:00:00.000Z';
  const clock = () => currentTime;

  const { state, jiraClient } = createMockJiraHarness([
    makeRawIssue('KAN-1', { assignee: null, summary: 'Original security alert' }),
  ]);

  const core = createCoreServices(repos, clock);
  const governance = createGovernanceServices({
    repos,
    audit: core.audit,
    idempotency: core.idempotency,
    jiraClient,
    now: clock,
  });
  const evalService = new EvaluationService({
    repos,
    audit: core.audit,
    jiraClient,
    siteBaseUrl: SITE_URL,
    now: clock,
  });

  const control = await core.controls.create(makeControlInput(), 'acc-mohan');
  const run1 = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });
  assert.equal(run1.evaluation?.state, 'degraded');
  const findingKey = run1.evaluation!.findings[0]!.key;

  // Validation guards: accept_risk requires reason + future expiry <= maxDurationDays (30d)
  await assert.rejects(
    () =>
      governance.triage.decide(
        {
          controlId: control.id,
          findingKey,
          decision: 'accept_risk',
          expiresAt: '2026-12-20',
        },
        'acc-mohan'
      ),
    ServiceValidationError
  );
  await assert.rejects(
    () =>
      governance.triage.decide(
        {
          controlId: control.id,
          findingKey,
          decision: 'accept_risk',
          reason: 'Too far out',
          expiresAt: '2027-03-01', // > 30 days maxDurationDays
        },
        'acc-mohan'
      ),
    ServiceValidationError
  );
  await assert.rejects(
    () =>
      governance.triage.decide(
        {
          controlId: control.id,
          findingKey,
          decision: 'false_positive',
        },
        'acc-mohan'
      ),
    ServiceValidationError
  );

  // Mark as false_positive with valid reason
  const fpDecision = await governance.triage.decide(
    {
      controlId: control.id,
      findingKey,
      decision: 'false_positive',
      reason: 'Automated test ticket outside production scope',
    },
    'acc-mohan'
  );
  assert.equal(fpDecision.decision, 'false_positive');
  assert.ok(fpDecision.recordHash.length === 40);

  // Recheck with unchanged Jira data (later timestamp) -> remains false_positive, control ready_for_review
  currentTime = '2026-12-11T12:00:00.000Z';
  const run2 = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });
  assert.equal(run2.evaluation?.state, 'ready_for_review');
  assert.equal(run2.evaluation?.findings[0]?.status, 'false_positive');

  // Now mutate the underlying Jira issue summary -> recordHash changes -> auto-reopens to open/degraded!
  state.issues = [
    makeRawIssue('KAN-1', {
      assignee: null,
      summary: 'Production auth regression — real security issue',
    }),
  ];
  currentTime = '2026-12-11T14:00:00.000Z';
  const run3 = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });
  assert.equal(run3.evaluation?.state, 'degraded');
  assert.equal(run3.evaluation?.findings[0]?.status, 'open');
  assert.ok(run3.evaluation?.findings[0]?.reopenedReason?.includes('evidence changed'));

  // Now accept_risk with 10-day expiry -> active prevents degraded (expiring_soon -> at_risk), then expired reopens!
  await governance.triage.decide(
    {
      controlId: control.id,
      findingKey,
      decision: 'accept_risk',
      reason: 'Scheduled for next sprint staffing',
      expiresAt: '2026-12-21',
    },
    'acc-sec-lead'
  );

  currentTime = '2026-12-12T10:00:00.000Z';
  const runAccepted = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });
  assert.equal(runAccepted.evaluation?.findings[0]?.status, 'accepted');
  assert.notEqual(runAccepted.evaluation?.state, 'degraded');

  // Advance clock past 2026-12-21 -> automatically reopens to open & degraded
  currentTime = '2026-12-22T10:00:00.000Z';
  const runExpired = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });
  assert.equal(runExpired.evaluation?.findings[0]?.status, 'open');
  assert.equal(runExpired.evaluation?.state, 'degraded');
  assert.ok(runExpired.evaluation?.findings[0]?.reopenedReason?.includes('expired'));

  // Clear triage & verify audit trail
  const cleared = await governance.triage.clear(control.id, findingKey, 'acc-mohan');
  assert.equal(cleared.cleared, true);
  assert.deepEqual(await governance.triage.listForControl(control.id), {});

  const auditEvents = await core.audit.list({ controlId: control.id });
  assert.ok(auditEvents.some((e) => e.type === 'finding_triaged'));
  assert.ok(auditEvents.some((e) => e.type === 'finding_triage_cleared'));
});

// ============================================================================
// 3. ExceptionService Tests (Policy Enforcement, Separation of Duties & Overlay)
// ============================================================================

test('ExceptionService enforces control policy, distinct approver, expiry transitions, and evaluation overlay', async () => {
  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  let currentTime = '2026-12-01T10:00:00.000Z';
  const clock = () => currentTime;

  const { jiraClient } = createMockJiraHarness([
    makeRawIssue('KAN-7', { assignee: null }),
  ]);

  const core = createCoreServices(repos, clock);
  const governance = createGovernanceServices({
    repos,
    audit: core.audit,
    idempotency: core.idempotency,
    jiraClient,
    now: clock,
  });
  const evalService = new EvaluationService({
    repos,
    audit: core.audit,
    jiraClient,
    siteBaseUrl: SITE_URL,
    now: clock,
  });

  // Control that disallows exceptions altogether
  const strictControl = await core.controls.create(
    makeControlInput({
      id: 'ctl_no_exceptions',
      exceptionPolicy: {
        allowExceptions: false,
        requireDistinctApprover: true,
        maxDurationDays: 30,
        expiringSoonDays: 14,
      },
    }),
    'acc-mohan'
  );
  await assert.rejects(
    () =>
      governance.exceptions.create(
        {
          controlId: strictControl.id,
          scope: { recordIds: ['KAN-7'] },
          reason: 'Should fail',
          owner: 'eng-lead',
          expiresAt: '2026-12-20',
        },
        'acc-dev'
      ),
    ServiceValidationError
  );

  // Control that permits exceptions up to 30 days with distinct approver
  const control = await core.controls.create(makeControlInput(), 'acc-mohan');

  // Duration > 30 days rejected
  await assert.rejects(
    () =>
      governance.exceptions.create(
        {
          controlId: control.id,
          scope: { recordIds: ['KAN-7'] },
          reason: 'Too long',
          owner: 'eng-lead',
          expiresAt: '2027-02-15',
        },
        'acc-dev'
      ),
    ServiceValidationError
  );

  // Create valid requested exception (expires in 25 days)
  const reqEx = await governance.exceptions.create(
    {
      controlId: control.id,
      scope: { recordIds: ['KAN-7'] },
      reason: 'Temporary staffing transition while security hire onboards',
      owner: 'eng-manager',
      expiresAt: '2026-12-26',
      compensatingControl: 'Daily manual triage review by SecOps',
    },
    'acc-dev'
  );
  assert.equal(reqEx.status, 'requested');

  // Separation of duties: requester cannot self-approve
  await assert.rejects(
    () => governance.exceptions.approve(reqEx.id, 'acc-dev'),
    /Self-approval is blocked/i
  );

  // Distinct approver approves -> active (> 14 days remaining)
  const approved = await governance.exceptions.approve(
    reqEx.id,
    'acc-sec-director',
    'Approved with daily review'
  );
  assert.equal(approved.status, 'active');
  assert.equal(approved.approver, 'acc-sec-director');

  // Evaluate while active -> KAN-7 failure is overlaid (`excepted: true`) -> ready_for_review!
  const evalActive = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });
  assert.equal(evalActive.evaluation?.state, 'ready_for_review');
  assert.equal(evalActive.evaluation?.checks[0]?.status, 'fail');
  assert.equal(evalActive.evaluation?.checks[0]?.excepted, true);

  // Advance clock within 14-day expiringSoonDays window -> live status becomes expiring_soon
  currentTime = '2026-12-18T10:00:00.000Z';
  const fetchedSoon = await governance.exceptions.get(reqEx.id);
  assert.equal(fetchedSoon?.status, 'expiring_soon');
  assert.equal(
    computeEffectiveExceptionStatus(approved, '2026-12-28T10:00:00.000Z', 14),
    'expired'
  );

  // Close exception early -> Recheck sees KAN-7 fail without exception -> degraded
  const closed = await governance.exceptions.close(
    reqEx.id,
    'acc-sec-director',
    'No longer needed'
  );
  assert.equal(closed.status, 'closed');

  const evalAfterClose = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });
  assert.equal(evalAfterClose.evaluation?.state, 'degraded');
});

// ============================================================================
// 4. RemediationService Two-Step Confirmed Jira Writes, Idempotency & Retry
// ============================================================================

test('RemediationService executes draft -> confirm with dynamic createmeta, Jira linking, idempotency, and partial-failure retry', async () => {
  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  let tick = Date.parse('2026-12-11T15:00:00.000Z');
  const clock = () => {
    tick += 1000;
    return new Date(tick).toISOString();
  };

  // Two unassigned Jira issues -> grouped into 1 root-cause remediation task linked to both issues
  const { state, jiraClient } = createMockJiraHarness([
    makeRawIssue('KAN-11', { assignee: null }),
    makeRawIssue('KAN-12', { assignee: null }),
  ]);

  const core = createCoreServices(repos, clock);
  const governance = createGovernanceServices({
    repos,
    audit: core.audit,
    idempotency: core.idempotency,
    jiraClient,
    now: clock,
  });
  const evalService = new EvaluationService({
    repos,
    audit: core.audit,
    jiraClient,
    siteBaseUrl: SITE_URL,
    now: clock,
  });

  const control = await core.controls.create(makeControlInput(), 'acc-mohan');
  const run = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });
  assert.equal(run.evaluation?.state, 'degraded');
  assert.equal(run.evaluation?.findings.length, 2);

  // Wire shared tool contract directly to RemediationService (identical to UI, Rovo & MCP)
  const provider = buildToolDataProvider({
    repos,
    now: clock,
    executeRepairPlan: (draft, auth) =>
      governance.remediation.executeRepairPlan(draft, auth),
  });
  const tools = createToolHandlers(provider);

  // Step 1: Draft repair plan (Jira-only for WP08, passing a dueDate that is NOT on the create screen)
  const draft = await tools.draftRepairPlan({
    controlId: control.id,
    targetProjectKey: 'KAN',
    dueDate: '2026-12-20',
    includeConfluenceEvidencePage: false,
  });

  assert.equal(draft.requiresExplicitConfirmation, true);
  assert.equal(draft.actions.length, 1, 'Findings on same rule group into 1 minimal remediation task');
  assert.equal(state.createdPayloads.length, 0, 'Step 1 draft must never write to Jira');
  assert.equal(state.createdLinks.length, 0);

  // Inject a transient failure on the second link (`KAN-12`) to test honest partial failure & safe retry
  state.failLinkForOutwardKeyOnce = 'KAN-12';

  // Step 2 (Attempt 1): Confirm repair plan -> creates 1 Jira task + links KAN-11, fails link to KAN-12
  const attempt1 = await tools.confirmRepairPlan({
    planId: draft.planId,
    confirmed: true,
    authorizedBy: 'Mohan Krishna',
    confirmationNote: 'Approved in security standup',
  });

  assert.equal(attempt1.overallStatus, 'partial_failure');
  assert.equal(attempt1.completedCount, 2, '1 created Jira issue + 1 successful link');
  assert.equal(attempt1.failedCount, 1, '1 failed link to KAN-12');
  assert.equal(state.createdPayloads.length, 1);

  // Verify dynamic createmeta filtering: labels included, duedate omitted (not on create screen), Task ID chosen
  const sentFields = state.createdPayloads[0]!;
  assert.deepEqual(sentFields.issuetype, { id: '10003' });
  assert.deepEqual(sentFields.labels, ['controltrace-remediation']);
  assert.equal('duedate' in sentFields, false, 'Hidden create-screen field duedate must be omitted');
  assert.equal((sentFields.description as { type?: string }).type, 'doc', 'Description must be Jira v3 ADF');

  // Verify link used discovered "Relates" type
  assert.equal(state.createdLinks.length, 1);
  assert.equal(state.createdLinks[0]?.typeName, 'Relates');
  assert.equal(state.createdLinks[0]?.inward, 'KAN-501');
  assert.equal(state.createdLinks[0]?.outward, 'KAN-11');

  // Step 2 (Attempt 2 — Safe Retry): Re-confirm exact same planId -> must NOT create a duplicate issue or re-link KAN-11, ONLY retries KAN-12!
  const attempt2 = await tools.confirmRepairPlan({
    planId: draft.planId,
    confirmed: true,
    authorizedBy: 'Mohan Krishna',
  });

  assert.equal(attempt2.overallStatus, 'completed');
  assert.equal(attempt2.completedCount, 3);
  assert.equal(attempt2.failedCount, 0);
  assert.equal(state.createdPayloads.length, 1, 'Idempotency must prevent duplicate Jira issue creation');
  assert.equal(state.createdLinks.length, 2, 'Only the previously failed link KAN-12 should be created on retry');
  assert.equal(state.createdLinks[1]?.outward, 'KAN-12');

  // Step 2 (Attempt 3 — Double-click): Zero additional Jira API writes!
  const attempt3 = await tools.confirmRepairPlan({
    planId: draft.planId,
    confirmed: true,
    authorizedBy: 'Mohan Krishna',
  });
  assert.equal(attempt3.overallStatus, 'completed');
  assert.equal(state.createdPayloads.length, 1);
  assert.equal(state.createdLinks.length, 2);

  // Verify full audit trail
  const auditEvents = await core.audit.list({ controlId: control.id });
  const types = auditEvents.map((e) => e.type);
  assert.ok(types.includes('repair_plan_confirmed'));
  assert.ok(types.includes('remediation_created'));
  assert.ok(types.includes('action_failed'));
});