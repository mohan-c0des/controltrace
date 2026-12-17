/**
 * ControlTrace v3 — Evidence Ledger & Cross-System C2 Tests (WP09B)
 *
 * Verifies WP09 acceptance criteria (Sections 10 F11 & 15.2 WP09):
 * 1. JSON batch import (`importJson`): supports array, `{ records: [...] }`,
 *    and single-object payloads; stamps `provenance.mode = 'imported'`; tracks
 *    new vs updated counts; deduplicates repeated IDs within a batch.
 * 2. Atomic validation rejection: syntax errors, bad timestamps, unsafe IDs,
 *    invalid URLs, oversized payloads, or >200 records reject the entire batch
 *    before persisting anything to storage.
 * 3. Four-outcome fidelity: omitted `approvals` remains `undefined` (`unknown`
 *    on R10/R11), while explicit `approvals: []` produces `fail` on R10.
 * 4. Manual record entry & editing (`upsertManualRecord`): stamps
 *    `provenance.mode = 'manual'`, `editedBy`, and `lastEditedAt` while
 *    preserving original `capturedAt` on edits; supports generic `kind: 'ledger'`
 *    records as well as `ChangeEvidence`.
 * 5. Cross-system `C2` evaluation (`R09`–`R14`) against live Jira issue lookup:
 *    verifies `pathPatterns` filtering, `moderate` confidence cap for imported
 *    and manual evidence, and manual edit -> Recheck diff resolution.
 * 6. Record & ledger deletion with complete append-only audit logging.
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
  LedgerService,
  MAX_LEDGER_IMPORT_BYTES,
  MAX_LEDGER_IMPORT_RECORDS,
} from '../../src/services/ledger';
import {
  JiraClient,
  type JiraTransport,
  type JiraTransportRequest,
  type JiraTransportResponse,
  type RawJiraIssueDto,
} from '../../src/integrations/jiraClient';
import type { ChangeEvidence, LedgerEvidence } from '../../src/domain/types';

const SITE_ID = 'site-wp09-ledger';
const SITE_URL = 'https://mohanonnly.atlassian.net';

// ============================================================================
// 1. Test Helpers & Mock Jira REST v3 Lookup Transport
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

function makeRawJiraIssue(
  key: string,
  overrides: {
    labels?: string[];
    summary?: string;
    changeIdField?: string;
  } = {}
): RawJiraIssueDto {
  const extraFields: Record<string, unknown> = {};
  if (overrides.changeIdField) {
    extraFields.changeId = overrides.changeIdField;
  }

  return {
    id: `50${key.replace(/\D/g, '') || '1'}`,
    key,
    self: `${SITE_URL}/rest/api/3/issue/${key}`,
    fields: {
      project: { id: '10000', key: key.split('-')[0] ?? 'KAN', name: 'Kanban Security' },
      issuetype: { id: '10003', name: 'Task', subtask: false },
      summary: overrides.summary ?? `Security review ticket ${key}`,
      status: {
        id: '3',
        name: 'In Progress',
        statusCategory: { key: 'indeterminate' },
      },
      priority: { id: '1', name: 'Critical' },
      labels: overrides.labels ?? ['security-review'],
      components: [],
      assignee: { accountId: 'acc-priya', displayName: 'Priya Nair' },
      reporter: { accountId: 'acc-mohan', displayName: 'Mohan Krishna' },
      duedate: '2026-12-25',
      created: '2026-12-01T10:00:00.000Z',
      resolutiondate: null,
      updated: '2026-12-10T10:00:00.000Z',
      issuelinks: [],
      ...extraFields,
    },
  };
}

function createKeyLookupJiraClient(issues: RawJiraIssueDto[]): JiraClient {
  const byKey = new Map<string, RawJiraIssueDto>(
    issues.map((i) => [i.key.toUpperCase(), i])
  );

  const transport: JiraTransport = {
    async request(req: JiraTransportRequest): Promise<JiraTransportResponse> {
      if (req.path === '/rest/api/3/search/jql') {
        const body = (req.body ?? {}) as { jql?: string };
        if (body.jql && body.jql.startsWith('key in (')) {
          const requestedKeys = Array.from(
            body.jql.matchAll(/"([A-Z][A-Z0-9_]+-\d+)"/g)
          ).map((m) => (m[1] ?? '').toUpperCase());
          const matched = requestedKeys
            .map((k) => byKey.get(k))
            .filter((item): item is RawJiraIssueDto => Boolean(item));
          return jsonResponse(200, { issues: matched, isLast: true });
        }
        return jsonResponse(200, { issues, isLast: true });
      }
      return jsonResponse(404, { message: `Unhandled path ${req.path}` });
    },
  };

  return new JiraClient({
    transport,
    siteBaseUrl: SITE_URL,
    maxRetries: 0,
    sleep: async () => {},
  });
}

function makeC2ControlInput(): CreateControlInput {
  return {
    id: 'ctl_c2_auth_changes',
    name: 'Production auth changes require Jira link, pre-merge approval, and passing checks',
    statement:
      'Every code change touching auth/ paths must link to a Jira security-review issue, have pre-merge approval from security-reviewers, pass required CI checks, and agree across systems.',
    owner: 'identity-sec',
    severity: 'critical',
    reviewWindowDays: 30,
    scope: {
      jira: { projects: ['KAN'] },
      ledger: {
        recordTypes: ['pull_request'],
        repositories: ['identity-service'],
      },
      pathPatterns: ['auth/', 'identity/'],
      maxRecords: 200,
    },
    rules: {
      op: 'all',
      children: [
        {
          id: 'r09_jira_link',
          type: 'linked_issue_required',
          label: 'Linked Jira security review issue exists',
          severity: 'high',
          appliesTo: 'change',
          params: { label: 'security-review' },
        },
        {
          id: 'r10_sec_approval',
          type: 'reviewer_approval',
          label: 'Security reviewer approved',
          severity: 'critical',
          appliesTo: 'change',
          params: { group: 'security-reviewers', min: 1 },
        },
        {
          id: 'r11_before_merge',
          type: 'approval_before_merge',
          label: 'Approval occurred before merge',
          severity: 'critical',
          appliesTo: 'change',
          params: { group: 'security-reviewers' },
        },
        {
          id: 'r13_checks',
          type: 'checks_passed',
          label: 'Required CI security checks passed',
          severity: 'medium',
          appliesTo: 'change',
          params: { requiredChecks: ['ci-security'] },
        },
        {
          id: 'r14_consistency',
          type: 'source_consistency',
          label: 'Jira and change evidence agree on linked keys',
          severity: 'medium',
          appliesTo: 'change',
          params: {},
        },
      ],
    },
    allowEmptyPopulation: false,
  };
}

// ============================================================================
// 2. JSON Batch Import, Deduplication & Atomic Rejection Tests
// ============================================================================

test('LedgerService imports JSON batches (array, wrapper, single), tracks counts, and rejects invalid batches atomically', async () => {
  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  let nowIso = '2026-12-17T10:00:00.000Z';
  const clock = () => nowIso;
  const core = createCoreServices(repos, clock);
  const ledger = new LedgerService(repos, core.audit, clock);

  // 1. Array import with duplicate changeId (last wins) & normalized Jira key casing
  const batchJson = JSON.stringify([
    {
      changeId: 'PR-101',
      repository: 'identity-service',
      title: 'Initial draft title',
      changedPaths: ['auth/login.ts'],
      linkedJiraKeys: ['kan-41'],
      approvals: [],
      mergedAt: '2026-12-15T10:00:00.000Z',
    },
    {
      changeId: 'PR-101',
      repository: 'identity-service',
      title: 'Updated auth token check',
      changedPaths: ['auth/login.ts', 'auth/login.ts'],
      linkedJiraKeys: ['kan-41', 'KAN-41'],
      approvals: [
        { by: 'priya', group: 'security-reviewers', at: '2026-12-15T09:00:00.000Z' },
      ],
      checks: [{ name: 'ci-security', status: 'pass' }],
      mergedAt: '2026-12-15T10:00:00.000Z',
      sourceUrl: 'https://bitbucket.org/acme/identity-service/pull-requests/101',
    },
    {
      changeId: 'PR-102',
      repository: 'identity-service',
      title: 'Change with missing approval evidence',
      changedPaths: ['auth/session.ts'],
      linkedJiraKeys: ['KAN-41'],
      // approvals intentionally omitted -> must stay undefined!
      mergedAt: '2026-12-16T11:00:00.000Z',
    },
  ]);

  const res1 = await ledger.importJson(
    { ledgerId: 'auth-prs', jsonText: batchJson },
    'acc-mohan'
  );
  assert.equal(res1.importedCount, 2);
  assert.equal(res1.updatedCount, 0);
  assert.equal(res1.totalProcessed, 2);
  assert.equal(res1.mode, 'imported');

  const records = await ledger.listRecords('auth-prs');
  assert.equal(records.length, 2);

  const pr101 = records.find((r) => r.recordId === 'PR-101')?.record as ChangeEvidence;
  assert.equal(pr101.title, 'Updated auth token check');
  assert.deepEqual(pr101.changedPaths, ['auth/login.ts']);
  assert.deepEqual(pr101.linkedJiraKeys, ['KAN-41']);
  assert.equal(pr101.provenance.mode, 'imported');
  assert.equal(pr101.provenance.editedBy, undefined);

  const pr102 = records.find((r) => r.recordId === 'PR-102')?.record as ChangeEvidence;
  assert.equal(pr102.approvals, undefined, 'Omitted approvals must stay undefined for four-outcome fidelity');

  // 2. Wrapper `{ records: [...] }` updating PR-102 and adding generic ledger record
  nowIso = '2026-12-17T11:00:00.000Z';
  const res2 = await ledger.importJson(
    {
      ledgerId: 'auth-prs',
      jsonText: JSON.stringify({
        records: [
          {
            changeId: 'PR-102',
            repository: 'identity-service',
            title: 'Change with explicit zero approvals',
            changedPaths: ['auth/session.ts'],
            linkedJiraKeys: ['KAN-41'],
            approvals: [],
            mergedAt: '2026-12-16T11:00:00.000Z',
          },
          {
            kind: 'ledger',
            recordId: 'ACC-2026-Q4',
            recordType: 'access_review',
            subject: 'prod-iam-admins',
            occurredAt: '2026-12-12T00:00:00.000Z',
            attributes: { reviewer: 'sec-director', revocations: 2, completed: true },
          },
        ],
      }),
    },
    'acc-mohan'
  );
  assert.equal(res2.importedCount, 1);
  assert.equal(res2.updatedCount, 1);

  const summaries = await ledger.listLedgers();
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]?.changeCount, 2);
  assert.equal(summaries[0]?.genericCount, 1);
  assert.deepEqual(summaries[0]?.modes, ['imported']);

  // 3. Atomic rejection: 1 valid record + 1 invalid record -> ZERO records persisted into 'bad-batch'
  await assert.rejects(
    () =>
      ledger.importJson(
        {
          ledgerId: 'bad-batch',
          jsonText: JSON.stringify([
            {
              changeId: 'PR-GOOD',
              repository: 'identity-service',
              title: 'Valid record',
              changedPaths: ['auth/ok.ts'],
              linkedJiraKeys: [],
            },
            {
              changeId: 'PR-BAD',
              repository: 'identity-service',
              title: 'Invalid URL and timestamp',
              changedPaths: ['auth/bad.ts'],
              linkedJiraKeys: [],
              sourceUrl: 'javascript:alert(1)',
              mergedAt: 'not-a-timestamp',
            },
          ]),
        },
        'acc-mohan'
      ),
    ServiceValidationError
  );
  assert.deepEqual(await ledger.listRecords('bad-batch'), []);

  // 4. Reject invalid JSON syntax, oversized payloads, and batch count > MAX_LEDGER_IMPORT_RECORDS
  await assert.rejects(
    () => ledger.importJson({ ledgerId: 'bad-json', jsonText: '{ broken json' }, 'acc-mohan'),
    ServiceValidationError
  );
  await assert.rejects(
    () =>
      ledger.importJson(
        { ledgerId: 'too-big', jsonText: ' '.repeat(MAX_LEDGER_IMPORT_BYTES + 10) },
        'acc-mohan'
      ),
    ServiceValidationError
  );
  const tooMany = Array.from({ length: MAX_LEDGER_IMPORT_RECORDS + 1 }, (_, i) => ({
    changeId: `PR-${i + 1}`,
    repository: 'identity-service',
    title: `Bulk ${i + 1}`,
    changedPaths: [],
    linkedJiraKeys: [],
  }));
  await assert.rejects(
    () =>
      ledger.importJson(
        { ledgerId: 'too-many', jsonText: JSON.stringify(tooMany) },
        'acc-mohan'
      ),
    ServiceValidationError
  );
});

// ============================================================================
// 3. Manual Record Creation, Editing Provenance & Deletion Audit Trail
// ============================================================================

test('LedgerService manual create/edit stamps mode=manual, editedBy, lastEditedAt, preserves capturedAt, and audits deletions', async () => {
  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  let nowIso = '2026-12-17T08:00:00.000Z';
  const clock = () => nowIso;
  const core = createCoreServices(repos, clock);
  const ledger = new LedgerService(repos, core.audit, clock);

  // Create manual generic ledger record
  const createdGeneric = await ledger.upsertManualRecord(
    {
      ledgerId: 'manual-ops',
      record: {
        kind: 'ledger',
        recordType: 'backup_restore_drill',
        subject: 'prod-db-primary',
        occurredAt: '2026-12-15T06:00:00.000Z',
        attributes: { rtoMinutes: 18, verified: true },
      },
    },
    'Mohan Krishna'
  );

  const genericRec = createdGeneric.record as LedgerEvidence;
  assert.equal(genericRec.kind, 'ledger');
  assert.equal(genericRec.provenance.mode, 'manual');
  assert.equal(genericRec.provenance.editedBy, 'Mohan Krishna');
  assert.equal(genericRec.provenance.capturedAt, '2026-12-17T08:00:00.000Z');
  assert.equal(genericRec.provenance.lastEditedAt, '2026-12-17T08:00:00.000Z');

  // Edit the exact same record later -> capturedAt preserved, lastEditedAt & editedBy updated
  nowIso = '2026-12-17T09:30:00.000Z';
  const updatedGeneric = await ledger.upsertManualRecord(
    {
      ledgerId: 'manual-ops',
      record: {
        kind: 'ledger',
        recordId: createdGeneric.recordId,
        recordType: 'backup_restore_drill',
        subject: 'prod-db-primary',
        occurredAt: '2026-12-15T06:00:00.000Z',
        attributes: { rtoMinutes: 14, verified: true },
      },
    },
    'Priya Nair'
  );
  assert.equal(updatedGeneric.record.provenance.capturedAt, '2026-12-17T08:00:00.000Z');
  assert.equal(updatedGeneric.record.provenance.lastEditedAt, '2026-12-17T09:30:00.000Z');
  assert.equal(updatedGeneric.record.provenance.editedBy, 'Priya Nair');

  // Delete single record & verify audit trail
  const delOne = await ledger.deleteRecord('manual-ops', createdGeneric.recordId, 'Priya Nair');
  assert.equal(delOne.deleted, true);
  assert.equal((await ledger.listRecords('manual-ops')).length, 0);

  // Import and delete entire ledger
  await ledger.importJson(
    {
      ledgerId: 'temp-ledger',
      jsonText: JSON.stringify({
        changeId: 'PR-TEMP',
        repository: 'identity-service',
        title: 'Temp PR',
        changedPaths: ['auth/tmp.ts'],
        linkedJiraKeys: [],
      }),
    },
    'Mohan Krishna'
  );
  const delAll = await ledger.deleteLedger('temp-ledger', 'Mohan Krishna');
  assert.equal(delAll.deletedCount, 1);

  const auditEvents = await core.audit.list();
  const types = auditEvents.map((e) => e.type);
  assert.ok(types.includes('ledger_record_created'));
  assert.ok(types.includes('ledger_record_updated'));
  assert.ok(types.includes('ledger_record_deleted'));
  assert.ok(types.includes('ledger_imported'));
  assert.ok(types.includes('ledger_deleted'));
});

// ============================================================================
// 4. End-to-End Cross-System C2 Evaluation + Manual Edit -> Live Recheck Diff
// ============================================================================

test('cross-system C2 evaluates imported Ledger PRs against live Jira keys, distinguishes unknown vs fail, and resolves via manual edit + Recheck', async () => {
  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  let tick = Date.parse('2026-12-17T12:00:00.000Z');
  const clock = () => {
    tick += 1000;
    return new Date(tick).toISOString();
  };

  const jiraClient = createKeyLookupJiraClient([
    makeRawJiraIssue('KAN-41', {
      labels: ['security-review'],
      summary: 'Auth token rotation security review',
    }),
  ]);

  const core = createCoreServices(repos, clock);
  const ledger = new LedgerService(repos, core.audit, clock);
  const evalService = new EvaluationService({
    repos,
    audit: core.audit,
    jiraClient,
    siteBaseUrl: SITE_URL,
    now: clock,
  });

  const c2 = await core.controls.create(makeC2ControlInput(), 'acc-mohan');

  // Import 4 PRs:
  // - PR-201: passes all 5 rules (linked to live KAN-41, pre-merge approval, ci-security pass)
  // - PR-202: fails (no Jira link, explicit zero approvals [], failing CI check)
  // - PR-203: unknown approvals (approvals omitted)
  // - PR-204: out-of-scope path (docs/readme.md) -> excluded by pathPatterns ['auth/', 'identity/']
  await ledger.importJson(
    {
      ledgerId: 'identity-prs',
      jsonText: JSON.stringify([
        {
          changeId: 'PR-201',
          repository: 'identity-service',
          title: 'Enforce PKCE on OAuth callback',
          changedPaths: ['auth/oauth/callback.ts'],
          linkedJiraKeys: ['KAN-41'],
          approvals: [
            { by: 'priya', group: 'security-reviewers', at: '2026-12-14T09:00:00.000Z' },
          ],
          checks: [{ name: 'ci-security', status: 'pass' }],
          mergedAt: '2026-12-14T10:00:00.000Z',
        },
        {
          changeId: 'PR-202',
          repository: 'identity-service',
          title: 'Emergency token fallback',
          changedPaths: ['auth/token/fallback.ts'],
          linkedJiraKeys: [],
          approvals: [],
          checks: [{ name: 'ci-security', status: 'fail' }],
          mergedAt: '2026-12-15T10:00:00.000Z',
        },
        {
          changeId: 'PR-203',
          repository: 'identity-service',
          title: 'Session cookie flags',
          changedPaths: ['identity/cookie.ts'],
          linkedJiraKeys: ['KAN-41'],
          // approvals omitted -> unknown!
          checks: [{ name: 'ci-security', status: 'pass' }],
          mergedAt: '2026-12-15T12:00:00.000Z',
        },
        {
          changeId: 'PR-204',
          repository: 'identity-service',
          title: 'Update README formatting',
          changedPaths: ['docs/README.md'],
          linkedJiraKeys: [],
          approvals: [],
          mergedAt: '2026-12-15T13:00:00.000Z',
        },
      ]),
    },
    'acc-mohan'
  );

  // Evaluation 1: 3 in-scope PRs (PR-204 filtered out): 1 pass, 1 fail, 1 unknown
  const run1 = await evalService.startEvaluation({
    controlId: c2.id,
    actor: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });

  assert.equal(run1.mode, 'sync');
  const ev1 = run1.evaluation!;
  assert.equal(ev1.scopeSummary.evaluated, 3, 'Only auth/ and identity/ PRs are in scope');
  assert.equal(ev1.counts.passed, 1);
  assert.equal(ev1.counts.failed, 1);
  assert.equal(ev1.counts.unknown, 1);
  assert.equal(ev1.state, 'degraded');
  assert.equal(
    ev1.confidence,
    'low',
    'Unknown ratio on PR-203 exceeds default 10% threshold alongside imported evidence'
  );

  const pr202ApprovalCheck = ev1.checks.find(
    (c) => c.recordId === 'ledger:PR-202' && c.ruleId === 'r10_sec_approval'
  );
  const pr203ApprovalCheck = ev1.checks.find(
    (c) => c.recordId === 'ledger:PR-203' && c.ruleId === 'r10_sec_approval'
  );
  assert.equal(pr202ApprovalCheck?.status, 'fail', 'Explicit approvals: [] yields fail');
  assert.equal(pr203ApprovalCheck?.status, 'unknown', 'Omitted approvals yields unknown');

  // Manually remediate PR-202 and supply missing approval record on PR-203 via LedgerService
  await ledger.upsertManualRecord(
    {
      ledgerId: 'identity-prs',
      record: {
        changeId: 'PR-202',
        repository: 'identity-service',
        title: 'Emergency token fallback (remediated)',
        changedPaths: ['auth/token/fallback.ts'],
        linkedJiraKeys: ['KAN-41'],
        approvals: [
          { by: 'sec-lead', group: 'security-reviewers', at: '2026-12-15T09:30:00.000Z' },
        ],
        checks: [{ name: 'ci-security', status: 'pass' }],
        mergedAt: '2026-12-15T10:00:00.000Z',
      },
    },
    'Mohan Krishna'
  );

  await ledger.upsertManualRecord(
    {
      ledgerId: 'identity-prs',
      record: {
        changeId: 'PR-203',
        repository: 'identity-service',
        title: 'Session cookie flags',
        changedPaths: ['identity/cookie.ts'],
        linkedJiraKeys: ['KAN-41'],
        approvals: [
          { by: 'priya', group: 'security-reviewers', at: '2026-12-15T11:30:00.000Z' },
        ],
        checks: [{ name: 'ci-security', status: 'pass' }],
        mergedAt: '2026-12-15T12:00:00.000Z',
      },
    },
    'Mohan Krishna'
  );

  // Evaluation 2 (Recheck): all 3 in-scope PRs pass, state flips degraded -> ready_for_review,
  // and confidence stays capped at moderate because evidence is imported/manual (never high).
  const run2 = await evalService.startEvaluation({
    controlId: c2.id,
    actor: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });

  const ev2 = run2.evaluation!;
  assert.equal(ev2.counts.passed, 3);
  assert.equal(ev2.counts.failed, 0);
  assert.equal(ev2.counts.unknown, 0);
  assert.equal(ev2.state, 'ready_for_review');
  assert.equal(
    ev2.confidence,
    'moderate',
    'Imported/manual ledger evidence must cap confidence at moderate'
  );

  assert.ok(run2.diff);
  assert.equal(run2.diff?.stateFrom, 'degraded');
  assert.equal(run2.diff?.stateTo, 'ready_for_review');
  assert.ok((run2.diff?.resolved.length ?? 0) >= 4);
  assert.equal(run2.diff?.introduced.length, 0);
});