/**
 * ControlTrace v3 — Jira Client & Adapter Contract Tests (WP04D)
 *
 * Verifies WP04 acceptance criteria and Section 12.1 adapter contracts:
 * 1. Secret redaction and HTTP error classification (401/403/400/429/500).
 * 2. Bounded JQL builder validation (rejects invalid project keys & unbounded scopes).
 * 3. Recorded Jira REST v3 payload normalization into `JiraIssueEvidence`,
 *    including inward/outward links, data minimization, and `fieldsReadable`.
 * 4. Multi-page `nextPageToken` pagination, `maxRecords` truncation reporting,
 *    and fail-closed behavior when any page fails (no silent partial data).
 * 5. Retry backoff on HTTP 429 for reads and non-retryable safety for writes.
 * 6. `previewJiraScope` 1-to-1 count parity with `evaluateControl` and readable
 *    errors on malformed JQL.
 * 7. Cross-system `resolveJiraIssuesByKeys` batching and `jiraLookupFailed` fallback.
 * 8. End-to-end live pipeline: collect -> evaluate -> Jira issue edit -> recheck diff.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyHttpError,
  redactSecrets,
} from '../../src/adapters/errors.ts';
import {
  DEFAULT_JIRA_EVIDENCE_FIELDS,
  buildJqlFromJiraScope,
  collectJiraEvidence,
  discoverJiraMetadata,
  normalizeJiraIssue,
  previewJiraScope,
  resolveJiraIssuesByKeys,
} from '../../src/adapters/jira.ts';
import {
  JiraClient,
  createForgeJiraTransport,
  textToAdf,
  type JiraTransport,
  type JiraTransportRequest,
  type JiraTransportResponse,
  type RawJiraIssueDto,
} from '../../src/integrations/jiraClient.ts';
import {
  diffEvaluations,
  evaluateControl,
} from '../../src/domain/evaluator.ts';
import type {
  ChangeEvidence,
  Control,
  EvalContext,
} from '../../src/domain/types.ts';

const NOW = '2026-12-10T18:00:00.000Z';
const SITE_URL = 'https://mohanonnly.atlassian.net';

// ============================================================================
// Mock Transport & Recorded Jira REST v3 Payload Builders
// ============================================================================

type RouteHandler = (
  req: JiraTransportRequest,
  callIndex: number
) => JiraTransportResponse | Promise<JiraTransportResponse>;

function jsonResponse(
  status: number,
  body: unknown,
  headersMap: Record<string, string> = {}
): JiraTransportResponse {
  const lowerHeaders = new Map<string, string>(
    Object.entries(headersMap).map(([k, v]) => [k.toLowerCase(), v])
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name: string): string | null {
        return lowerHeaders.get(name.toLowerCase()) ?? null;
      },
    },
    async text(): Promise<string> {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

function createMockTransport(handler: RouteHandler): {
  transport: JiraTransport;
  requests: JiraTransportRequest[];
} {
  const requests: JiraTransportRequest[] = [];
  const transport: JiraTransport = {
    async request(req: JiraTransportRequest): Promise<JiraTransportResponse> {
      const idx = requests.length;
      requests.push(req);
      return handler(req, idx);
    },
  };
  return { transport, requests };
}

/**
 * Build a realistic recorded Jira Cloud REST v3 issue payload matching the
 * structure returned by `POST /rest/api/3/search/jql`.
 */
function makeRecordedJiraIssue(overrides: {
  id?: string;
  key: string;
  projectKey?: string;
  issueType?: string;
  summary?: string;
  statusName?: string;
  statusCategoryKey?: 'new' | 'indeterminate' | 'done';
  priorityName?: string | null;
  labels?: string[];
  assignee?: { accountId: string; displayName: string } | null;
  duedate?: string | null;
  omitDuedateField?: boolean;
  created?: string;
  resolutiondate?: string | null;
  updated?: string;
  issuelinks?: unknown[];
  omitLinksField?: boolean;
  extraFields?: Record<string, unknown>;
}): RawJiraIssueDto {
  const projectKey = overrides.projectKey ?? overrides.key.split('-')[0] ?? 'KAN';
  const fields: Record<string, unknown> = {
    project: { id: '10000', key: projectKey, name: 'Security Ops' },
    issuetype: { id: '10003', name: overrides.issueType ?? 'Task', subtask: false },
    summary: overrides.summary ?? `Security work item ${overrides.key}`,
    status: {
      id: '3',
      name: overrides.statusName ?? 'In Progress',
      statusCategory: { key: overrides.statusCategoryKey ?? 'indeterminate' },
    },
    priority:
      overrides.priorityName === null
        ? null
        : { id: '1', name: overrides.priorityName ?? 'Critical' },
    labels: overrides.labels ?? ['security'],
    components: [{ id: '20001', name: 'identity-service' }],
    assignee:
      'assignee' in overrides
        ? overrides.assignee
        : { accountId: 'acc-101', displayName: 'Priya Nair' },
    reporter: { accountId: 'acc-102', displayName: 'Mohan Krishna' },
    created: overrides.created ?? '2026-12-01T10:00:00.000Z',
    resolutiondate: 'resolutiondate' in overrides ? overrides.resolutiondate : null,
    updated: overrides.updated ?? '2026-12-10T10:00:00.000Z',
    ...overrides.extraFields,
  };

  if (!overrides.omitDuedateField) {
    fields.duedate = 'duedate' in overrides ? overrides.duedate : '2026-12-20';
  }
  if (!overrides.omitLinksField) {
    fields.issuelinks = overrides.issuelinks ?? [];
  }

  return {
    id: overrides.id ?? '10100',
    key: overrides.key,
    self: `${SITE_URL}/rest/api/3/issue/${overrides.id ?? '10100'}`,
    fields,
  };
}

function makeC1Control(projectKey = 'KAN', maxRecords = 200): Control {
  return {
    id: 'ctl_c1_live_test',
    name: 'Critical security issues are owned, scheduled and linked',
    statement: 'Every critical security issue must have an owner, due date, and remediation link.',
    owner: 'sec-team',
    severity: 'high',
    reviewWindowDays: 30,
    scope: {
      jira: { projects: [projectKey], issueTypes: ['Task', 'Bug'] },
      populationFilter: [{ field: 'priority', op: 'eq', value: 'Critical' }],
      maxRecords,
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
        {
          id: 'r_due',
          type: 'field_required',
          label: 'Has a due date',
          severity: 'medium',
          appliesTo: 'jira_issue',
          params: { field: 'duedate' },
        },
        {
          id: 'r_link',
          type: 'link_required',
          label: 'Has a remediation link',
          severity: 'medium',
          appliesTo: 'jira_issue',
          params: { linkType: 'Relates', direction: 'any', min: 1 },
        },
        {
          id: 'r_met',
          type: 'due_date_met',
          label: 'Resolved by due date',
          severity: 'high',
          appliesTo: 'jira_issue',
          params: {},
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
  };
}

// ============================================================================
// 1. Error Taxonomy & Secret Redaction Tests
// ============================================================================

test('redactSecrets strips bearer tokens, JWTs, and secret params while classifying HTTP errors', () => {
  const leaky =
    'Authorization: Bearer super_secret_token_999999999 failed with token=abc123xyz and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signature12345';
  const clean = redactSecrets(leaky);

  assert.ok(!clean.includes('super_secret_token'));
  assert.ok(!clean.includes('abc123xyz'));
  assert.ok(!clean.includes('signature12345'));
  assert.ok(clean.includes('[REDACTED]'));
  assert.ok(clean.includes('[REDACTED_JWT]'));

  const err403 = classifyHttpError({
    system: 'jira',
    status: 403,
    body: { errorMessages: ['Missing read:jira-work scope'] },
    operation: 'Jira searchJql',
  });
  assert.equal(err403.kind, 'permission_denied');
  assert.equal(err403.isRetryable(), false);
  assert.ok(err403.message.includes('Missing read:jira-work scope'));

  const err429 = classifyHttpError({
    system: 'jira',
    status: 429,
    body: { message: 'Rate limit exceeded' },
    retryAfterHeader: '3',
  });
  assert.equal(err429.kind, 'rate_limited');
  assert.equal(err429.isRetryable(), true);
  assert.equal(err429.retryAfterMs, 3000);

  const err400 = classifyHttpError({
    system: 'jira',
    status: 400,
    body: { errorMessages: ['Error in the JQL Query: Expecting operator'] },
  });
  assert.equal(err400.kind, 'query_failed');
  assert.equal(err400.isRetryable(), false);
});

// ============================================================================
// 2. Bounded JQL Scope Builder Validation
// ============================================================================

test('buildJqlFromJiraScope builds deterministic JQL, preserves user ORDER BY, and rejects unsafe inputs', () => {
  const jql = buildJqlFromJiraScope({
    projects: ['sec', 'KAN'],
    issueTypes: ['Task', 'Bug'],
    dateField: 'updated',
    from: '2026-11-01',
    to: '2026-12-10T23:59:59Z',
    jql: 'labels = "security" ORDER BY priority DESC',
  });

  assert.equal(
    jql,
    'project in ("KAN", "SEC") AND issuetype in ("Task", "Bug") AND updated >= "2026-11-01" AND updated <= "2026-12-10" AND (labels = "security") ORDER BY priority DESC'
  );

  // Unbounded scope (no projects, no JQL) must fail
  assert.throws(
    () => buildJqlFromJiraScope({ projects: [] }),
    /unbounded queries/i
  );

  // Invalid project key injection attempt must fail
  assert.throws(
    () => buildJqlFromJiraScope({ projects: ['KAN" OR project != "X'] }),
    /Invalid Jira project key/i
  );
});

// ============================================================================
// 3. Recorded Jira REST v3 Normalization & fieldsReadable -> unknown
// ============================================================================

test('normalizeJiraIssue normalizes recorded Jira v3 payload, minimizes heavy fields, and tracks fieldsReadable', () => {
  const raw = makeRecordedJiraIssue({
    key: 'KAN-42',
    summary: 'Fix session fixation',
    statusName: 'Done',
    statusCategoryKey: 'done',
    priorityName: 'Critical',
    duedate: '2026-12-15',
    resolutiondate: '2026-12-10T09:30:00.000Z',
    issuelinks: [
      {
        id: '501',
        type: { name: 'Relates' },
        outwardIssue: {
          key: 'KAN-43',
          fields: {
            issuetype: { name: 'Task' },
            status: { statusCategory: { key: 'indeterminate' } },
          },
        },
      },
      {
        id: '502',
        type: { name: 'Blocks' },
        inwardIssue: {
          key: 'KAN-40',
          fields: {
            issuetype: { name: 'Bug' },
            status: { statusCategory: { key: 'done' } },
          },
        },
      },
    ],
    extraFields: {
      // Heavy text fields must never be retained in normalized evidence (Layer 3)
      description: { type: 'doc', version: 1, content: [] },
      comment: { comments: [{ body: 'sensitive comment' }] },
      customfield_10050: { value: 'Tier-1' },
    },
  });

  const normalized = normalizeJiraIssue(raw, {
    capturedAt: NOW,
    requestedFields: DEFAULT_JIRA_EVIDENCE_FIELDS,
    siteBaseUrl: SITE_URL,
  });

  assert.equal(normalized.id, 'jira:KAN-42');
  assert.equal(normalized.kind, 'jira_issue');
  assert.equal(normalized.provenance.mode, 'live');
  assert.equal(normalized.provenance.system, 'jira');
  assert.equal(normalized.provenance.sourceUrl, `${SITE_URL}/browse/KAN-42`);
  assert.equal(normalized.statusCategory, 'done');
  assert.equal(normalized.assignee, 'Priya Nair');
  assert.equal(normalized.links.length, 2);
  assert.equal(normalized.links[0]?.direction, 'out');
  assert.equal(normalized.links[0]?.key, 'KAN-43');
  assert.equal(normalized.links[1]?.direction, 'in');
  assert.equal(normalized.links[1]?.key, 'KAN-40');

  // Heavy fields stripped; custom scalar field preserved
  assert.equal('description' in normalized.fields, false);
  assert.equal('comment' in normalized.fields, false);
  assert.equal(normalized.fields.customfield_10050, 'Tier-1');
  assert.equal(normalized.fieldsReadable.duedate, true);
  assert.equal(normalized.fieldsReadable.issuelinks, true);

  // Field omitted from Jira response -> fieldsReadable.duedate === false -> evaluator returns unknown (not fail)
  const missingDueScreen = makeRecordedJiraIssue({
    key: 'KAN-44',
    omitDuedateField: true,
    issuelinks: [
      {
        type: { name: 'Relates' },
        outwardIssue: { key: 'KAN-45', fields: { issuetype: { name: 'Task' } } },
      },
    ],
  });
  const normMissing = normalizeJiraIssue(missingDueScreen, {
    capturedAt: NOW,
    requestedFields: DEFAULT_JIRA_EVIDENCE_FIELDS,
    siteBaseUrl: SITE_URL,
  });
  assert.equal(normMissing.fieldsReadable.duedate, false);
  assert.equal(normMissing.fieldsReadable.dueDate, false);

  const evalRes = evaluateControl(makeC1Control('KAN'), [normMissing], {
    now: NOW,
    evaluatedBy: 'user-1',
    collection: { sources: [], errors: [], truncated: false },
    triage: {},
    exceptions: [],
  });
  const dueCheck = evalRes.checks.find((c) => c.ruleId === 'r_due');
  const metCheck = evalRes.checks.find((c) => c.ruleId === 'r_met');
  assert.equal(dueCheck?.status, 'unknown');
  assert.equal(metCheck?.status, 'unknown');
  assert.equal(evalRes.state, 'insufficient_evidence');
});

// ============================================================================
// 4. Pagination (nextPageToken), Truncation & Permission Blocked Behavior
// ============================================================================

test('collectJiraEvidence paginates via nextPageToken and reports truncation accurately', async () => {
  const { transport, requests } = createMockTransport((req) => {
    const body = req.body as { nextPageToken?: string; maxResults?: number };
    if (!body.nextPageToken) {
      return jsonResponse(200, {
        issues: [
          makeRecordedJiraIssue({ key: 'KAN-1' }),
          makeRecordedJiraIssue({ key: 'KAN-2' }),
        ],
        nextPageToken: 'tok_page_2',
        isLast: false,
      });
    }
    return jsonResponse(200, {
      issues: [
        makeRecordedJiraIssue({ key: 'KAN-3' }),
        makeRecordedJiraIssue({ key: 'KAN-4' }),
      ],
      nextPageToken: 'tok_page_3',
      isLast: false,
    });
  });

  const client = new JiraClient({ transport, siteBaseUrl: SITE_URL, sleep: async () => {} });

  // Cap at 3 records across pages -> must return 3 records and truncated: true
  const collected = await collectJiraEvidence(client, {
    scope: { projects: ['KAN'] },
    maxRecords: 3,
    pageSize: 2,
    capturedAt: NOW,
    siteBaseUrl: SITE_URL,
  });

  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.path, '/rest/api/3/search/jql');
  assert.equal(collected.errors.length, 0);
  assert.equal(collected.truncated, true);
  assert.equal(collected.evidence.length, 3);
  assert.equal(collected.stats.pagesRead, 2);
  assert.equal(collected.stats.collected, 3);
  assert.ok(collected.stats.matched >= 4);

  // Feed truncated collection into pure evaluator -> never ready_for_review, confidence low
  const control = makeC1Control('KAN', 3);
  const evalRes = evaluateControl(control, collected.evidence, {
    now: NOW,
    evaluatedBy: 'user-1',
    collection: {
      sources: [collected.stats],
      errors: collected.errors,
      truncated: collected.truncated,
    },
    triage: {},
    exceptions: [],
  });
  assert.notEqual(evalRes.state, 'ready_for_review');
  assert.equal(evalRes.confidence, 'low');
});

test('permission error (HTTP 403) fails closed with no partial data and classifies control as blocked', async () => {
  const { transport } = createMockTransport((_req, callIndex) => {
    if (callIndex === 0) {
      return jsonResponse(200, {
        issues: [makeRecordedJiraIssue({ key: 'KAN-1' })],
        nextPageToken: 'tok_2',
        isLast: false,
      });
    }
    return jsonResponse(403, { errorMessages: ['User does not have permission to browse project KAN'] });
  });

  const client = new JiraClient({ transport, siteBaseUrl: SITE_URL, sleep: async () => {} });
  const collected = await collectJiraEvidence(client, {
    scope: { projects: ['KAN'] },
    pageSize: 1,
    capturedAt: NOW,
  });

  // Must not return partial page 1 data silently
  assert.equal(collected.evidence.length, 0);
  assert.equal(collected.errors.length, 1);
  assert.equal(collected.errors[0]?.kind, 'permission_denied');

  const evalRes = evaluateControl(makeC1Control('KAN'), collected.evidence, {
    now: NOW,
    evaluatedBy: 'user-1',
    collection: {
      sources: [collected.stats],
      errors: collected.errors,
      truncated: collected.truncated,
    },
    triage: {},
    exceptions: [],
  });

  assert.equal(evalRes.state, 'blocked');
  assert.equal(evalRes.confidence, 'unknown');
});

// ============================================================================
// 5. Retry Backoff on HTTP 429 & Forge Transport Namespace Guard
// ============================================================================

test('JiraClient retries HTTP 429 on reads with Retry-After, never retries writes, and guards route prefix', async () => {
  const sleepCalls: number[] = [];
  const { transport, requests } = createMockTransport((req, idx) => {
    if (req.method === 'POST' && req.path === '/rest/api/3/search/jql' && idx === 0) {
      return jsonResponse(429, { message: 'Too many requests' }, { 'Retry-After': '2' });
    }
    if (req.method === 'POST' && req.path === '/rest/api/3/issue') {
      return jsonResponse(503, { message: 'Temporary upstream outage' });
    }
    return jsonResponse(200, {
      issues: [makeRecordedJiraIssue({ key: 'KAN-9' })],
      isLast: true,
    });
  });

  const client = new JiraClient({
    transport,
    maxRetries: 2,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
  });

  const page = await client.searchJql({ jql: 'project = "KAN"', fields: ['summary'] });
  assert.equal(page.issues.length, 1);
  assert.deepEqual(sleepCalls, [2000]);

  // Write request must NOT retry on 503 (prevents duplicate Jira tickets)
  const beforeWriteCount = requests.length;
  await assert.rejects(
    () => client.createIssue({ project: { key: 'KAN' }, summary: 'Remediation' }),
    /HTTP 503/
  );
  assert.equal(requests.length - beforeWriteCount, 1);

  // Forge transport blocks arbitrary non-Jira paths
  const forgeTransport = createForgeJiraTransport({
    api: {
      asUser: () => ({
        requestJira: async () => jsonResponse(200, {}),
      }),
    },
    assumeTrustedRoute: (p) => p,
  });
  await assert.rejects(
    () => forgeTransport.request({ method: 'GET', path: 'https://evil.example/steal' }),
    /Blocked Jira request outside \/rest\/api\/3\//i
  );

  // ADF helper formats multi-line text cleanly
  const adf = textToAdf('Line 1\nLine 2');
  assert.equal(adf.type, 'doc');
  assert.equal((adf.content as unknown[]).length, 2);
});

// ============================================================================
// 6. Scope Preview Parity (F02) & Metadata Discovery
// ============================================================================

test('previewJiraScope counts match evaluator counts 1-to-1 and invalid JQL returns readable error', async () => {
  const issues = [
    makeRecordedJiraIssue({ key: 'KAN-10', priorityName: 'Critical' }),
    makeRecordedJiraIssue({ key: 'KAN-11', priorityName: 'Critical' }),
    makeRecordedJiraIssue({ key: 'KAN-12', priorityName: 'Medium' }),
  ];

  const { transport } = createMockTransport((req) => {
    if (req.path === '/rest/api/3/search/jql') {
      const body = req.body as { jql: string };
      if (body.jql.includes('BAD===JQL')) {
        return jsonResponse(400, {
          errorMessages: ['Error in the JQL Query: The operator "===" is not supported.'],
        });
      }
      return jsonResponse(200, { issues, isLast: true });
    }
    if (req.path.startsWith('/rest/api/3/project/search')) {
      return jsonResponse(200, { values: [{ id: '1', key: 'KAN', name: 'Kanban' }], isLast: true });
    }
    if (req.path === '/rest/api/3/field') {
      return jsonResponse(200, [{ id: 'assignee', name: 'Assignee', custom: false }]);
    }
    if (req.path === '/rest/api/3/issueLinkType') {
      return jsonResponse(200, { issueLinkTypes: [{ id: '1', name: 'Relates', inward: 'relates to', outward: 'relates to' }] });
    }
    if (req.path.includes('/createmeta/KAN/issuetypes')) {
      return jsonResponse(200, { issueTypes: [{ id: '10003', name: 'Task', subtask: false }] });
    }
    if (req.path.startsWith('/rest/api/3/mypermissions')) {
      return jsonResponse(200, {
        permissions: {
          BROWSE_PROJECTS: { id: '1', key: 'BROWSE_PROJECTS', name: 'Browse', havePermission: true },
          CREATE_ISSUES: { id: '2', key: 'CREATE_ISSUES', name: 'Create', havePermission: true },
          LINK_ISSUES: { id: '3', key: 'LINK_ISSUES', name: 'Link', havePermission: true },
          EDIT_ISSUES: { id: '4', key: 'EDIT_ISSUES', name: 'Edit', havePermission: false },
        },
      });
    }
    return jsonResponse(404, { message: 'Not found' });
  });

  const client = new JiraClient({ transport, siteBaseUrl: SITE_URL, sleep: async () => {} });
  const control = makeC1Control('KAN');

  const preview = await previewJiraScope(client, {
    scope: control.scope.jira!,
    populationFilter: control.scope.populationFilter,
    maxRecords: control.scope.maxRecords,
    siteBaseUrl: SITE_URL,
  });

  assert.equal(preview.ok, true);
  assert.equal(preview.scannedCount, 3);
  assert.equal(preview.populationCount, 2);
  assert.equal(preview.atLeast, false);
  assert.equal(preview.previewIssues.length, 2);

  // Run full collection + evaluation on the same scope -> exact count match
  const collected = await collectJiraEvidence(client, {
    scope: control.scope.jira!,
    maxRecords: control.scope.maxRecords,
    capturedAt: NOW,
    siteBaseUrl: SITE_URL,
  });
  const evaluated = evaluateControl(control, collected.evidence, {
    now: NOW,
    evaluatedBy: 'user-1',
    collection: { sources: [collected.stats], errors: [], truncated: false },
    triage: {},
    exceptions: [],
  });
  assert.equal(evaluated.scopeSummary.matched, preview.scannedCount);
  assert.equal(evaluated.scopeSummary.evaluated, preview.populationCount);

  // Bad JQL returns readable error instead of empty population
  const badPreview = await previewJiraScope(client, {
    scope: { projects: ['KAN'], jql: 'priority === BAD===JQL' },
  });
  assert.equal(badPreview.ok, false);
  assert.equal(badPreview.error?.kind, 'query_failed');
  assert.ok(badPreview.error?.message.includes('operator "==="'));

  // Metadata discovery works across all 5 endpoints
  const meta = await discoverJiraMetadata(client, 'KAN');
  assert.equal(meta.projects[0]?.key, 'KAN');
  assert.equal(meta.issueTypes[0]?.name, 'Task');
  assert.equal(meta.linkTypes[0]?.name, 'Relates');
  assert.equal(meta.permissions.CREATE_ISSUES, true);
  assert.equal(meta.permissions.EDIT_ISSUES, false);
});

// ============================================================================
// 7. Cross-System Key Resolution (C2 R09) & End-to-End Edit -> Recheck Diff
// ============================================================================

test('resolveJiraIssuesByKeys handles success and lookup failure, and Jira edit flows cleanly into recheck diff', async () => {
  // Part A: Cross-system lookup failure -> jiraLookupFailed: true -> R09 returns unknown
  const failingTransport = createMockTransport(() =>
    jsonResponse(500, { message: 'Jira temporarily unavailable' })
  ).transport;
  const failingClient = new JiraClient({
    transport: failingTransport,
    maxRetries: 0,
    sleep: async () => {},
  });

  const lookupFail = await resolveJiraIssuesByKeys(failingClient, ['KAN-50']);
  assert.equal(lookupFail.jiraLookupFailed, true);

  const c2Control: Control = {
    ...makeC1Control('KAN'),
    id: 'ctl_c2_cross',
    scope: {
      jira: { projects: ['KAN'] },
      ledger: { recordTypes: ['pull_request'] },
      pathPatterns: ['auth/'],
      maxRecords: 50,
    },
    rules: {
      op: 'all',
      children: [
        {
          id: 'r_linked',
          type: 'linked_issue_required',
          label: 'Linked Jira security issue exists',
          severity: 'high',
          appliesTo: 'change',
          params: {},
        },
      ],
    },
  };
  const prChange: ChangeEvidence = {
    id: 'ledger:PR-201',
    kind: 'change',
    provenance: { mode: 'imported', system: 'ledger', sourceId: 'PR-201', capturedAt: NOW },
    repository: 'identity-service',
    changeId: 'PR-201',
    title: 'Update MFA check',
    changedPaths: ['auth/mfa.ts'],
    linkedJiraKeys: ['KAN-50'],
    approvals: [{ by: 'sec-rev', group: 'security-reviewers', at: '2026-12-09T10:00:00.000Z' }],
    mergedAt: '2026-12-09T11:00:00.000Z',
  };

  const evalUnknown = evaluateControl(c2Control, [prChange], {
    now: NOW,
    evaluatedBy: 'user-1',
    collection: {
      sources: [],
      errors: lookupFail.errors,
      truncated: false,
      jiraLookupFailed: lookupFail.jiraLookupFailed,
    },
    triage: {},
    exceptions: [],
  });
  assert.equal(evalUnknown.checks[0]?.status, 'unknown');
  assert.equal(evalUnknown.state, 'insufficient_evidence');

  // Part B: End-to-end live Jira edit -> recheck diff
  let assignedInJira = false;
  const liveTransport = createMockTransport(() =>
    jsonResponse(200, {
      issues: [
        makeRecordedJiraIssue({
          key: 'KAN-77',
          priorityName: 'Critical',
          assignee: assignedInJira
            ? { accountId: 'acc-200', displayName: 'Alice Chen' }
            : null,
          duedate: '2026-12-25',
          issuelinks: [
            {
              type: { name: 'Relates' },
              outwardIssue: { key: 'KAN-78', fields: { issuetype: { name: 'Task' } } },
            },
          ],
        }),
      ],
      isLast: true,
    })
  ).transport;

  const liveClient = new JiraClient({ transport: liveTransport, siteBaseUrl: SITE_URL, sleep: async () => {} });
  const c1 = makeC1Control('KAN');

  const runOnce = async (evalId: string) => {
    const col = await collectJiraEvidence(liveClient, {
      scope: c1.scope.jira!,
      capturedAt: NOW,
      siteBaseUrl: SITE_URL,
    });
    const ctx: EvalContext = {
      now: NOW,
      evaluatedBy: 'user-1',
      evaluationId: evalId,
      collection: { sources: [col.stats], errors: col.errors, truncated: col.truncated },
      triage: {},
      exceptions: [],
    };
    return evaluateControl(c1, col.evidence, ctx);
  };

  const before = await runOnce('eval_before_edit');
  assert.equal(before.state, 'degraded');
  assert.equal(before.counts.failed, 1);

  // Simulate editing the Jira issue to assign an owner
  assignedInJira = true;

  const after = await runOnce('eval_after_edit');
  assert.equal(after.state, 'ready_for_review');
  assert.equal(after.confidence, 'high');
  assert.equal(after.counts.passed, 1);

  const diff = diffEvaluations(before, after);
  assert.equal(diff.stateFrom, 'degraded');
  assert.equal(diff.stateTo, 'ready_for_review');
  assert.equal(diff.resolved.length, 1);
  assert.equal(diff.introduced.length, 0);
});