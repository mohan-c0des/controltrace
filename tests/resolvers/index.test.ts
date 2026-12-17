/**
 * ControlTrace v3 — Forge Resolvers Integration Test Suite (WP07B)
 *
 * Verifies WP07 acceptance criteria and Defense-in-Depth Layers 2, 4, 5, 8 & 9:
 * 1. Tenant isolation via `context.cloudId` (missing cloudId fails closed; two
 *    sites sharing a KvStore never see each other's controls or audit events).
 * 2. End-to-end live-like Jira flow: workspace context -> metadata discovery ->
 *    scope preview -> non-persisted Builder dry-run -> control creation ->
 *    live evaluation -> Jira issue edit -> recheck diff -> detail & audit export.
 * 3. Async chunked job flow through resolvers (`runEvaluation`, `getJobStatus`,
 *    `cancelEvaluation`) with queue draining.
 * 4. Shared read-only Rovo/MCP tool parity via `invokeReadOnlyTool`.
 * 5. Graceful degradation when Jira returns HTTP 403, strict Zod payload
 *    validation, secret redaction in error envelopes, and `@forge/resolver`
 *    registration binding.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createControlTraceResolvers,
  registerControlTraceResolvers,
  type ForgeResolverContext,
  type ForgeResolverLike,
  type ResolverDeps,
} from '../../src/resolvers/index';
import { InMemoryKvStore } from '../../src/storage/keys';
import { createRepositories } from '../../src/storage/repo';
import {
  InMemoryEvaluationQueue,
  createQueueEventProcessor,
} from '../../src/queue/consumer';
import {
  JiraClient,
  type JiraTransport,
  type JiraTransportRequest,
  type JiraTransportResponse,
  type RawJiraIssueDto,
} from '../../src/integrations/jiraClient';
import {
  ConfluenceClient,
  type ConfluencePageDto,
  type ConfluenceTransport,
  type ConfluenceTransportRequest,
  type ConfluenceTransportResponse,
} from '../../src/integrations/confluenceClient';

const SITE_A = 'site-alpha-wp07';
const SITE_B = 'site-beta-wp07';
const SITE_URL = 'https://mohanonnly.atlassian.net';

// ============================================================================
// 1. Test Harness & Recorded Jira REST v3 Mock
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
  index: number,
  overrides: {
    key?: string;
    projectKey?: string;
    priority?: string;
    assignee?: { accountId: string; displayName: string } | null;
    duedate?: string | null;
    summary?: string;
  } = {}
): RawJiraIssueDto {
  const projectKey = overrides.projectKey ?? 'KAN';
  const key = overrides.key ?? `${projectKey}-${index}`;
  return {
    id: String(30000 + index),
    key,
    self: `${SITE_URL}/rest/api/3/issue/${30000 + index}`,
    fields: {
      project: { id: '10000', key: projectKey, name: 'Kanban Security' },
      issuetype: { id: '10003', name: 'Task', subtask: false },
      summary: overrides.summary ?? `Security item ${key}`,
      status: {
        id: '3',
        name: 'In Progress',
        statusCategory: { key: 'indeterminate' },
      },
      priority: { id: '1', name: overrides.priority ?? 'Critical' },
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

interface HarnessOptions {
  kvStore?: InMemoryKvStore;
  getIssues?: () => RawJiraIssueDto[];
  failJiraWithStatus?: number;
  failJiraMessage?: string;
  pageSize?: number;
}

function createResolverHarness(options: HarnessOptions = {}) {
  const kvStore = options.kvStore ?? new InMemoryKvStore();
  const queue = new InMemoryEvaluationQueue();
  let tick = Date.parse('2026-12-11T12:00:00.000Z');
  const clock = () => {
    tick += 1000;
    return new Date(tick).toISOString();
  };

  let issues: RawJiraIssueDto[] = options.getIssues
    ? options.getIssues()
    : [
        makeRawJiraIssue(1, {
          assignee: { accountId: 'acc-alice', displayName: 'Alice Chen' },
          duedate: '2026-12-25',
        }),
        makeRawJiraIssue(2, {
          assignee: null,
          duedate: '2026-12-25',
        }),
      ];

  const getCurrentIssues = () => (options.getIssues ? options.getIssues() : issues);
  const createdIssues: { key: string; fields: Record<string, unknown> }[] = [];
  const createdLinks: { typeName: string; inward: string; outward: string }[] = [];
  const confluencePages = new Map<string, ConfluencePageDto>();
  let nextConfluencePageId = 9101;
  let policyPage2Labels = ['security-policy'];
  let policyPage2UpdatedAt = '2024-01-01T10:00:00.000Z';

  const transport: JiraTransport = {
    async request(req: JiraTransportRequest): Promise<JiraTransportResponse> {
      if (options.failJiraWithStatus) {
        return jsonResponse(options.failJiraWithStatus, {
          errorMessages: [
            options.failJiraMessage ?? 'Missing read:jira-work scope',
          ],
        });
      }

      if (req.path === '/rest/api/3/myself') {
        return jsonResponse(200, {
          accountId: 'acc-mohan',
          displayName: 'Mohan Krishna',
        });
      }

      if (req.path.startsWith('/rest/api/3/project/search')) {
        return jsonResponse(200, {
          values: [{ id: '10000', key: 'KAN', name: 'Kanban Security' }],
          startAt: 0,
          maxResults: 100,
          total: 1,
          isLast: true,
        });
      }

      if (req.path === '/rest/api/3/field') {
        return jsonResponse(200, [
          { id: 'assignee', name: 'Assignee', custom: false },
          { id: 'duedate', name: 'Due date', custom: false },
          { id: 'priority', name: 'Priority', custom: false },
        ]);
      }

      if (req.path === '/rest/api/3/issueLinkType') {
        return jsonResponse(200, {
          issueLinkTypes: [
            { id: '1', name: 'Relates', inward: 'relates to', outward: 'relates to' },
          ],
        });
      }

      if (req.path.includes('/createmeta/KAN/issuetypes/')) {
        return jsonResponse(200, {
          fields: [
            { fieldId: 'summary', name: 'Summary', required: true },
            { fieldId: 'description', name: 'Description', required: false },
            { fieldId: 'labels', name: 'Labels', required: false },
            { fieldId: 'duedate', name: 'Due date', required: false },
          ],
        });
      }

      if (req.path.includes('/createmeta/KAN/issuetypes')) {
        return jsonResponse(200, {
          issueTypes: [
            { id: '10003', name: 'Task', subtask: false },
            { id: '10004', name: 'Bug', subtask: false },
          ],
        });
      }

      if (req.method === 'POST' && req.path === '/rest/api/3/issue') {
        const body = (req.body ?? {}) as { fields: Record<string, unknown> };
        const key = `KAN-${501 + createdIssues.length}`;
        createdIssues.push({ key, fields: body.fields });
        return jsonResponse(201, {
          id: String(80000 + createdIssues.length),
          key,
          self: `${SITE_URL}/rest/api/3/issue/${80000 + createdIssues.length}`,
        });
      }

      if (req.method === 'POST' && req.path === '/rest/api/3/issueLink') {
        const body = (req.body ?? {}) as {
          type?: { name?: string };
          inwardIssue?: { key?: string };
          outwardIssue?: { key?: string };
        };
        createdLinks.push({
          typeName: body.type?.name ?? '',
          inward: body.inwardIssue?.key ?? '',
          outward: body.outwardIssue?.key ?? '',
        });
        return jsonResponse(201, {});
      }

      if (req.path.startsWith('/rest/api/3/mypermissions')) {
        return jsonResponse(200, {
          permissions: {
            BROWSE_PROJECTS: { id: '1', key: 'BROWSE_PROJECTS', name: 'Browse', havePermission: true },
            CREATE_ISSUES: { id: '2', key: 'CREATE_ISSUES', name: 'Create', havePermission: true },
            LINK_ISSUES: { id: '3', key: 'LINK_ISSUES', name: 'Link', havePermission: true },
            EDIT_ISSUES: { id: '4', key: 'EDIT_ISSUES', name: 'Edit', havePermission: true },
          },
        });
      }

      if (req.path === '/rest/api/3/search/jql') {
        const body = (req.body ?? {}) as {
          jql?: string;
          nextPageToken?: string;
          maxResults?: number;
        };
        const all = getCurrentIssues();
        if (body.jql && body.jql.startsWith('key in (')) {
          const requestedKeys = Array.from(
            body.jql.matchAll(/"([A-Z][A-Z0-9_]+-\d+)"/g)
          ).map((m) => (m[1] ?? '').toUpperCase());
          const keySet = new Set(requestedKeys);
          const matched = all.filter((i) => keySet.has(i.key.toUpperCase()));
          return jsonResponse(200, { issues: matched, isLast: true });
        }

        const offset = body.nextPageToken?.startsWith('offset:')
          ? Number(body.nextPageToken.slice('offset:'.length)) || 0
          : 0;
        const limit = Math.max(1, Math.min(100, body.maxResults ?? 50));
        const slice = all.slice(offset, offset + limit);
        const nextOffset = offset + slice.length;
        const hasMore = nextOffset < all.length;

        return jsonResponse(200, {
          issues: slice,
          nextPageToken: hasMore ? `offset:${nextOffset}` : undefined,
          isLast: !hasMore,
        });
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

  const confluenceTransport: ConfluenceTransport = {
    async request(
      req: ConfluenceTransportRequest
    ): Promise<ConfluenceTransportResponse> {
      if (req.method === 'GET' && req.path.startsWith('/wiki/api/v2/spaces?')) {
        return jsonResponse(200, {
          results: [
            {
              id: '65827',
              key: 'SD',
              name: 'Security Documentation',
              type: 'global',
              status: 'current',
            },
          ],
          _links: { base: `${SITE_URL}/wiki` },
        });
      }
      if (
        req.method === 'GET' &&
        req.path.startsWith('/wiki/api/v2/spaces/65827/pages?')
      ) {
        return jsonResponse(200, {
          results: [
            {
              id: '2001',
              spaceId: '65827',
              title: 'Vulnerability Management Policy',
              status: 'current',
              version: { number: 3, createdAt: '2026-12-01T10:00:00.000Z' },
              _links: { webui: '/spaces/SD/pages/2001' },
            },
            {
              id: '2002',
              spaceId: '65827',
              title: 'Access Control Policy',
              status: 'current',
              version: { number: 1, createdAt: policyPage2UpdatedAt },
              _links: { webui: '/spaces/SD/pages/2002' },
            },
          ],
          _links: { base: `${SITE_URL}/wiki` },
        });
      }
      if (req.method === 'GET' && req.path.includes('/pages/2001/labels')) {
        return jsonResponse(200, {
          results: [{ name: 'security-policy' }, { name: 'owner:sec-ops' }],
        });
      }
      if (req.method === 'GET' && req.path.includes('/pages/2002/labels')) {
        return jsonResponse(200, {
          results: policyPage2Labels.map((name) => ({ name })),
        });
      }
      if (req.method === 'POST' && req.path === '/wiki/api/v2/pages') {
        const body = req.body as {
          spaceId: string;
          title: string;
          body: { value: string };
        };
        const id = String(nextConfluencePageId++);
        const dto: ConfluencePageDto = {
          id,
          spaceId: body.spaceId,
          title: body.title,
          status: 'current',
          version: { number: 1, createdAt: clock() },
          body: { storage: { representation: 'storage', value: body.body.value } },
          _links: { webui: `/spaces/SD/pages/${id}` },
        };
        confluencePages.set(id, dto);
        return jsonResponse(200, dto);
      }
      if (req.method === 'GET' && req.path.startsWith('/wiki/api/v2/pages/')) {
        const match = req.path.match(/\/wiki\/api\/v2\/pages\/(\d+)/);
        const page = confluencePages.get(match?.[1] ?? '');
        if (!page) return jsonResponse(404, { message: 'Page not found' });
        return jsonResponse(200, page);
      }
      if (req.method === 'PUT' && req.path.startsWith('/wiki/api/v2/pages/')) {
        const match = req.path.match(/\/wiki\/api\/v2\/pages\/(\d+)/);
        const pageId = match?.[1] ?? '';
        const existing = confluencePages.get(pageId);
        if (!existing) return jsonResponse(404, { message: 'Page not found' });
        const body = req.body as {
          title: string;
          version: { number: number };
          body: { value: string };
        };
        const updated: ConfluencePageDto = {
          ...existing,
          title: body.title,
          version: { number: body.version.number, createdAt: clock() },
          body: { storage: { representation: 'storage', value: body.body.value } },
        };
        confluencePages.set(pageId, updated);
        return jsonResponse(200, updated);
      }
      if (req.method === 'POST' && req.path.includes('/wiki/rest/api/content/')) {
        return jsonResponse(200, { results: [] });
      }
      return jsonResponse(404, { message: `Unhandled confluence mock ${req.path}` });
    },
  };

  const confluenceClient = new ConfluenceClient({
    transport: confluenceTransport,
    siteBaseUrl: SITE_URL,
    maxRetries: 0,
    sleep: async () => {},
  });

  const getDeps = (context: ForgeResolverContext): ResolverDeps => ({
    siteId: context.cloudId!,
    actorAccountId: context.accountId ?? 'acc-mohan',
    siteBaseUrl: context.siteUrl ?? SITE_URL,
    repos: createRepositories(kvStore, context.cloudId!),
    jiraClient,
    confluenceClient,
    queue,
    pageSize: options.pageSize ?? 50,
    now: clock,
  });

  const resolvers = createControlTraceResolvers(getDeps);
  const processEvent = createQueueEventProcessor({
    kvStore,
    queue,
    createJiraClient: () => jiraClient,
    siteBaseUrl: SITE_URL,
    pageSize: options.pageSize ?? 50,
    now: clock,
  });

  return {
    kvStore,
    queue,
    resolvers,
    processEvent,
    getDeps,
    createdIssues,
    createdLinks,
    confluencePages,
    setIssues(next: RawJiraIssueDto[]) {
      issues = next;
    },
    fixPolicyPage2() {
      policyPage2Labels = ['security-policy', 'owner:iam-lead'];
      policyPage2UpdatedAt = '2026-12-11T09:00:00.000Z';
    },
  };
}

function makeContext(cloudId = SITE_A, accountId = 'acc-mohan'): ForgeResolverContext {
  return {
    cloudId,
    accountId,
    siteUrl: SITE_URL,
    extension: {
      project: { id: '10000', key: 'KAN' },
    },
  };
}

function makeControlPayload(id = 'ctl_kan_owner') {
  return {
    id,
    name: 'Critical KAN tasks require an assignee',
    statement: 'Every critical Jira task in KAN must have an assigned owner.',
    owner: 'sec-ops',
    severity: 'high' as const,
    reviewWindowDays: 30,
    scope: {
      jira: { projects: ['KAN'], issueTypes: ['Task'] },
      populationFilter: [{ field: 'priority', op: 'eq' as const, value: 'Critical' }],
      maxRecords: 200,
    },
    rules: {
      op: 'all' as const,
      children: [
        {
          id: 'r_owner',
          type: 'owner_required' as const,
          label: 'Has an owner',
          severity: 'high' as const,
          appliesTo: 'jira_issue' as const,
          params: { ownerField: 'assignee' },
        },
      ],
    },
    allowEmptyPopulation: false,
  };
}

// ============================================================================
// 2. End-to-End Live Jira Flow Through Resolvers
// ============================================================================

test('full live Jira resolver flow: discover -> preview -> dryRun -> create -> evaluate -> edit -> recheck diff -> audit', async () => {
  const harness = createResolverHarness();
  const ctx = makeContext();

  // 1. Workspace context
  const ws = await harness.resolvers.getWorkspaceContext({ context: ctx });
  assert.equal(ws.ok, true);
  if (!ws.ok) return;
  assert.equal(ws.data.jiraConnected, true);
  assert.equal(ws.data.actor.displayName, 'Mohan Krishna');
  assert.equal(ws.data.extensionProjectKey, 'KAN');
  assert.equal(ws.data.projects[0]?.key, 'KAN');
  assert.equal(ws.data.permissions.CREATE_ISSUES, true);

  // 2. Discover live Jira metadata
  const meta = await harness.resolvers.discoverJiraMetadata({
    context: ctx,
    payload: { projectKey: 'KAN' },
  });
  assert.equal(meta.ok, true);
  if (!meta.ok) return;
  assert.equal(meta.data.issueTypes.length, 2);
  assert.equal(meta.data.linkTypes[0]?.name, 'Relates');

  // 3. Preview Jira scope
  const preview = await harness.resolvers.previewJiraScope({
    context: ctx,
    payload: {
      scope: { projects: ['KAN'], issueTypes: ['Task'] },
      populationFilter: [{ field: 'priority', op: 'eq', value: 'Critical' }],
    },
  });
  assert.equal(preview.ok, true);
  if (!preview.ok) return;
  assert.equal(preview.data.ok, true);
  assert.equal(preview.data.populationCount, 2);

  // 4. Dry-run candidate control (must NOT persist control or evaluation)
  const dryRun = await harness.resolvers.dryRunControl({
    context: ctx,
    payload: { control: makeControlPayload('ctl_preview_only') },
  });
  assert.equal(dryRun.ok, true);
  if (!dryRun.ok) return;
  assert.equal(dryRun.data.validationErrors.length, 0);
  assert.equal(dryRun.data.previewResult.state, 'degraded');
  assert.ok(dryRun.data.ruleDescription.includes('Critical KAN tasks require an assignee'));

  const listAfterDryRun = await harness.resolvers.listControls({ context: ctx });
  assert.equal(listAfterDryRun.ok, true);
  if (listAfterDryRun.ok) {
    assert.equal(listAfterDryRun.data.length, 0, 'dryRunControl must never persist');
  }

  // 5. Create control
  const created = await harness.resolvers.createControl({
    context: ctx,
    payload: makeControlPayload(),
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.equal(created.data.control.version, 1);

  // 6. Run live evaluation (sync fast-path) -> degraded (KAN-2 unassigned)
  const eval1 = await harness.resolvers.runEvaluation({
    context: ctx,
    payload: { controlId: 'ctl_kan_owner' },
  });
  assert.equal(eval1.ok, true);
  if (!eval1.ok) return;
  assert.equal(eval1.data.mode, 'sync');
  assert.equal(eval1.data.evaluation?.state, 'degraded');
  assert.equal(eval1.data.evaluation?.counts.failed, 1);

  // 7. Edit KAN-2 in Jira to assign an owner and run Recheck
  harness.setIssues([
    makeRawJiraIssue(1, { assignee: { accountId: 'acc-alice', displayName: 'Alice Chen' } }),
    makeRawJiraIssue(2, { assignee: { accountId: 'acc-priya', displayName: 'Priya Nair' } }),
  ]);

  const eval2 = await harness.resolvers.runEvaluation({
    context: ctx,
    payload: { controlId: 'ctl_kan_owner' },
  });
  assert.equal(eval2.ok, true);
  if (!eval2.ok) return;
  assert.equal(eval2.data.evaluation?.state, 'ready_for_review');
  assert.equal(eval2.data.evaluation?.confidence, 'high');
  assert.equal(eval2.data.diff?.stateFrom, 'degraded');
  assert.equal(eval2.data.diff?.stateTo, 'ready_for_review');
  assert.equal(eval2.data.diff?.resolved.length, 1);

  // 8. Control detail exposes latest eval, previous eval, diff, evidence, and history
  const detail = await harness.resolvers.getControlDetail({
    context: ctx,
    payload: { controlId: 'ctl_kan_owner' },
  });
  assert.equal(detail.ok, true);
  if (!detail.ok) return;
  assert.equal(detail.data.latestEvaluation?.state, 'ready_for_review');
  assert.equal(detail.data.previousEvaluation?.state, 'degraded');
  assert.equal(detail.data.diff?.resolved.length, 1);
  assert.equal(detail.data.evidence.length, 2);
  assert.equal(detail.data.history.length, 2);

  // 9. Update control increments version & audit trail exports cleanly
  const updated = await harness.resolvers.updateControl({
    context: ctx,
    payload: {
      controlId: 'ctl_kan_owner',
      patch: { name: 'Critical KAN tasks require an assignee (v2)' },
    },
  });
  assert.equal(updated.ok, true);
  if (updated.ok) {
    assert.equal(updated.data.control.version, 2);
  }

  const auditList = await harness.resolvers.listAuditEvents({
    context: ctx,
    payload: { controlId: 'ctl_kan_owner' },
  });
  assert.equal(auditList.ok, true);
  if (auditList.ok) {
    const types = auditList.data.map((e) => e.type);
    assert.ok(types.includes('control_created'));
    assert.ok(types.includes('evaluation_completed'));
    assert.ok(types.includes('recheck_completed'));
    assert.ok(types.includes('control_updated'));
  }

  const exported = await harness.resolvers.exportAuditJson({
    context: ctx,
    payload: { controlId: 'ctl_kan_owner' },
  });
  assert.equal(exported.ok, true);
  if (exported.ok) {
    assert.ok(exported.data.filename.endsWith('.json'));
    const parsedJson = JSON.parse(exported.data.json) as { siteId: string; count: number };
    assert.equal(parsedJson.siteId, SITE_A);
    assert.ok(parsedJson.count >= 4);
  }
});

// ============================================================================
// 3. Async Chunked Evaluation Polling & Cancellation via Resolvers
// ============================================================================

test('async chunked evaluation supports getJobStatus polling and cancelEvaluation through resolvers', async () => {
  const bigIssues = Array.from({ length: 120 }, (_, i) => makeRawJiraIssue(i + 1));
  const harness = createResolverHarness({
    getIssues: () => bigIssues,
    pageSize: 50,
  });
  const ctx = makeContext();

  await harness.resolvers.createControl({
    context: ctx,
    payload: makeControlPayload('ctl_async_kan'),
  });

  const started = await harness.resolvers.runEvaluation({
    context: ctx,
    payload: { controlId: 'ctl_async_kan', pageSize: 50 },
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  assert.equal(started.data.mode, 'async');
  const jobId = started.data.job.jobId;

  // Poll mid-run status
  const midStatus = await harness.resolvers.getJobStatus({
    context: ctx,
    payload: { jobId },
  });
  assert.equal(midStatus.ok, true);
  if (midStatus.ok) {
    assert.equal(midStatus.data.job.status, 'running');
    assert.equal(midStatus.data.job.pagesRead, 1);
    assert.equal(midStatus.data.evaluation, null);
  }

  // Drain remaining 2 pages through the real queue processor
  while (harness.queue.pendingCount() > 0) {
    const next = harness.queue.shift()!;
    await harness.processEvent({ body: next });
  }

  // Poll completed status -> returns evaluation automatically
  const doneStatus = await harness.resolvers.getJobStatus({
    context: ctx,
    payload: { jobId },
  });
  assert.equal(doneStatus.ok, true);
  if (doneStatus.ok) {
    assert.equal(doneStatus.data.job.status, 'completed');
    assert.equal(doneStatus.data.job.recordsCollected, 120);
    assert.equal(doneStatus.data.evaluation?.scopeSummary.evaluated, 120);
    assert.equal(doneStatus.data.evaluation?.state, 'ready_for_review');
  }

  // Start another async run and cancel it mid-flight
  const started2 = await harness.resolvers.runEvaluation({
    context: ctx,
    payload: { controlId: 'ctl_async_kan', pageSize: 50 },
  });
  assert.equal(started2.ok, true);
  if (!started2.ok) return;

  const cancelled = await harness.resolvers.cancelEvaluation({
    context: ctx,
    payload: { jobId: started2.data.job.jobId },
  });
  assert.equal(cancelled.ok, true);
  if (cancelled.ok) {
    assert.equal(cancelled.data.cancelRequested, true);
  }

  // Next queued event sees cancelRequested and terminates cleanly
  const queuedNext = harness.queue.shift()!;
  await harness.processEvent({ body: queuedNext });

  const afterCancel = await harness.resolvers.getJobStatus({
    context: ctx,
    payload: { jobId: started2.data.job.jobId },
  });
  assert.equal(afterCancel.ok, true);
  if (afterCancel.ok) {
    assert.equal(afterCancel.data.job.status, 'cancelled');
  }
});

// ============================================================================
// 4. Shared Read-Only Tool Parity via `invokeReadOnlyTool`
// ============================================================================

test('invokeReadOnlyTool matches UI ControlDetail evaluation output identically', async () => {
  const harness = createResolverHarness();
  const ctx = makeContext();

  await harness.resolvers.createControl({
    context: ctx,
    payload: makeControlPayload('ctl_parity'),
  });
  await harness.resolvers.runEvaluation({
    context: ctx,
    payload: { controlId: 'ctl_parity' },
  });

  const detailRes = await harness.resolvers.getControlDetail({
    context: ctx,
    payload: { controlId: 'ctl_parity' },
  });
  const toolRes = await harness.resolvers.invokeReadOnlyTool({
    context: ctx,
    payload: {
      tool: 'check_control_status',
      input: { controlId: 'ctl_parity' },
    },
  });

  assert.equal(detailRes.ok, true);
  assert.equal(toolRes.ok, true);
  if (!detailRes.ok || !toolRes.ok) return;

  const uiEval = detailRes.data.latestEvaluation!;
  const toolData = toolRes.data as {
    state: string;
    confidence: string;
    priority: string;
    counts: typeof uiEval.counts;
    evaluationId: string;
  };

  assert.equal(toolData.evaluationId, uiEval.id);
  assert.equal(toolData.state, uiEval.state);
  assert.equal(toolData.confidence, uiEval.confidence);
  assert.equal(toolData.priority, uiEval.priority);
  assert.deepEqual(toolData.counts, uiEval.counts);
});

// ============================================================================
// 5. Tenant Isolation, Graceful 403 Degradation, Zod Validation & Registration
// ============================================================================

test('resolvers enforce cloudId tenant isolation, redact secrets on error, degrade cleanly on 403, and register on ForgeResolver', async () => {
  const sharedKv = new InMemoryKvStore();
  const harness = createResolverHarness({ kvStore: sharedKv });

  // Missing cloudId fails closed
  const missingTenant = await harness.resolvers.listControls({ context: {} });
  assert.equal(missingTenant.ok, false);
  if (!missingTenant.ok) {
    assert.equal(missingTenant.error.code, 'invalid_key');
  }

  // Tenant A creates a control -> Tenant B sees 0 controls
  await harness.resolvers.createControl({
    context: makeContext(SITE_A),
    payload: makeControlPayload('ctl_tenant_a'),
  });
  const listA = await harness.resolvers.listControls({ context: makeContext(SITE_A) });
  const listB = await harness.resolvers.listControls({ context: makeContext(SITE_B) });
  assert.equal(listA.ok, true);
  assert.equal(listB.ok, true);
  if (listA.ok && listB.ok) {
    assert.equal(listA.data.length, 1);
    assert.equal(listB.data.length, 0);
  }

  // Strict Zod validation rejects bad project key in previewJiraScope
  const badPreview = await harness.resolvers.previewJiraScope({
    context: makeContext(SITE_A),
    payload: { scope: { projects: ['not a valid key!!'] } },
  });
  assert.equal(badPreview.ok, false);
  if (!badPreview.ok) {
    assert.equal(badPreview.error.code, 'validation_error');
  }

  // Graceful degradation on HTTP 403 with secret redaction
  const restrictedHarness = createResolverHarness({
    failJiraWithStatus: 403,
    failJiraMessage: 'Authorization: Bearer leaked_secret_token_987654321 denied',
  });
  const restrictedWs = await restrictedHarness.resolvers.getWorkspaceContext({
    context: makeContext(SITE_A),
  });
  assert.equal(restrictedWs.ok, true);
  if (restrictedWs.ok) {
    assert.equal(restrictedWs.data.jiraConnected, false);
    assert.ok(restrictedWs.data.jiraError?.includes('[REDACTED]'));
    assert.ok(!restrictedWs.data.jiraError?.includes('leaked_secret_token'));
  }

  // registerControlTraceResolvers registers every resolver key onto `@forge/resolver`
  const registeredKeys: string[] = [];
  const fakeForgeResolver: ForgeResolverLike = {
    define(key) {
      registeredKeys.push(key);
    },
  };
  registerControlTraceResolvers(fakeForgeResolver, harness.getDeps);
  assert.ok(registeredKeys.includes('getWorkspaceContext'));
  assert.ok(registeredKeys.includes('runEvaluation'));
  assert.ok(registeredKeys.includes('getJobStatus'));
  assert.ok(registeredKeys.includes('invokeReadOnlyTool'));
  assert.ok(registeredKeys.includes('triageFinding'));
  assert.ok(registeredKeys.includes('createException'));
  assert.ok(registeredKeys.includes('approveException'));
  assert.ok(registeredKeys.includes('draftRepairPlan'));
  assert.ok(registeredKeys.includes('confirmRepairPlan'));
  assert.ok(registeredKeys.includes('listLedgers'));
  assert.ok(registeredKeys.includes('listLedgerRecords'));
  assert.ok(registeredKeys.includes('importLedgerJson'));
  assert.ok(registeredKeys.includes('upsertManualLedgerRecord'));
  assert.ok(registeredKeys.includes('deleteLedgerRecord'));
  assert.ok(registeredKeys.includes('deleteLedger'));
  assert.ok(registeredKeys.includes('discoverConfluenceMetadata'));
  assert.ok(registeredKeys.includes('publishConfluenceEvidence'));
  assert.ok(registeredKeys.includes('getSamplePackHealth'));
  assert.ok(registeredKeys.includes('installSamplePack'));
  assert.ok(registeredKeys.includes('resetSamplePack'));
  assert.equal(registeredKeys.length, 36);
});

// ============================================================================
// 6. WP08 Governance Resolvers: Triage, Exceptions & Two-Step Confirmed Writes
// ============================================================================

test('WP08 resolvers support finding triage, separation-of-duties exceptions, and idempotent two-step Jira remediation', async () => {
  const harness = createResolverHarness();
  const devCtx = makeContext(SITE_A, 'acc-dev');
  const approverCtx = makeContext(SITE_A, 'acc-sec-director');

  // Create control & evaluate -> KAN-2 has no assignee -> degraded with 1 finding
  await harness.resolvers.createControl({
    context: devCtx,
    payload: makeControlPayload('ctl_wp08_live'),
  });
  const eval1 = await harness.resolvers.runEvaluation({
    context: devCtx,
    payload: { controlId: 'ctl_wp08_live' },
  });
  assert.equal(eval1.ok, true);
  if (!eval1.ok) return;
  assert.equal(eval1.data.evaluation?.state, 'degraded');
  const findingKey = eval1.data.evaluation!.findings[0]!.key;

  // 1. Triage as false_positive -> Recheck becomes ready_for_review, then clear -> degraded again
  const triaged = await harness.resolvers.triageFinding({
    context: devCtx,
    payload: {
      controlId: 'ctl_wp08_live',
      findingKey,
      decision: 'false_positive',
      reason: 'Sandbox ticket excluded from prod policy',
    },
  });
  assert.equal(triaged.ok, true);

  const evalTriaged = await harness.resolvers.runEvaluation({
    context: devCtx,
    payload: { controlId: 'ctl_wp08_live' },
  });
  assert.equal(evalTriaged.ok, true);
  if (evalTriaged.ok) {
    assert.equal(evalTriaged.data.evaluation?.state, 'ready_for_review');
  }

  const cleared = await harness.resolvers.clearFindingTriage({
    context: devCtx,
    payload: { controlId: 'ctl_wp08_live', findingKey },
  });
  assert.equal(cleared.ok, true);

  const evalReopened = await harness.resolvers.runEvaluation({
    context: devCtx,
    payload: { controlId: 'ctl_wp08_live' },
  });
  assert.equal(evalReopened.ok, true);
  if (evalReopened.ok) {
    assert.equal(evalReopened.data.evaluation?.state, 'degraded');
  }

  // 2. Exception lifecycle: create as dev, block self-approval, approve as distinct approver, then close
  const createdEx = await harness.resolvers.createException({
    context: devCtx,
    payload: {
      controlId: 'ctl_wp08_live',
      scope: { recordIds: ['KAN-2'] },
      reason: 'Temporary owner handoff during rotation',
      owner: 'eng-lead',
      expiresAt: '2026-12-30',
      compensatingControl: 'Daily SecOps queue check',
    },
  });
  assert.equal(createdEx.ok, true);
  if (!createdEx.ok) return;
  const exceptionId = createdEx.data.id;

  const selfApprove = await harness.resolvers.approveException({
    context: devCtx,
    payload: { exceptionId },
  });
  assert.equal(selfApprove.ok, false);
  if (!selfApprove.ok) {
    assert.equal(selfApprove.error.code, 'validation_error');
  }

  const approvedEx = await harness.resolvers.approveException({
    context: approverCtx,
    payload: { exceptionId, note: 'Approved for rotation window' },
  });
  assert.equal(approvedEx.ok, true);
  if (approvedEx.ok) {
    assert.equal(approvedEx.data.status, 'active');
  }

  const evalExcepted = await harness.resolvers.runEvaluation({
    context: devCtx,
    payload: { controlId: 'ctl_wp08_live' },
  });
  assert.equal(evalExcepted.ok, true);
  if (evalExcepted.ok) {
    assert.equal(evalExcepted.data.evaluation?.state, 'ready_for_review');
  }

  const closedEx = await harness.resolvers.closeException({
    context: approverCtx,
    payload: { exceptionId, reason: 'Rotation complete' },
  });
  assert.equal(closedEx.ok, true);
  if (closedEx.ok) {
    assert.equal(closedEx.data.status, 'closed');
  }

  // Re-evaluate so KAN-2 is actively failing before drafting repair plan
  await harness.resolvers.runEvaluation({
    context: devCtx,
    payload: { controlId: 'ctl_wp08_live' },
  });

  // 3. Two-step confirmed Jira remediation (draft -> confirm -> idempotent repeat)
  const draftRes = await harness.resolvers.draftRepairPlan({
    context: devCtx,
    payload: {
      controlId: 'ctl_wp08_live',
      targetProjectKey: 'KAN',
      dueDate: '2026-12-28',
      includeConfluenceEvidencePage: false,
    },
  });
  assert.equal(draftRes.ok, true);
  if (!draftRes.ok) return;

  const draft = draftRes.data as {
    planId: string;
    requiresExplicitConfirmation: boolean;
    actions: unknown[];
  };
  assert.equal(draft.requiresExplicitConfirmation, true);
  assert.equal(draft.actions.length, 1);
  assert.equal(harness.createdIssues.length, 0, 'draftRepairPlan must never write to Jira');

  const confirm1 = await harness.resolvers.confirmRepairPlan({
    context: approverCtx,
    payload: {
      planId: draft.planId,
      confirmed: true,
      confirmationNote: 'Create tracked Jira remediation task',
    },
  });
  assert.equal(confirm1.ok, true);
  if (!confirm1.ok) return;

  const confirmData = confirm1.data as {
    overallStatus: string;
    completedCount: number;
    failedCount: number;
    authorizedBy: string;
  };
  assert.equal(confirmData.overallStatus, 'completed');
  assert.equal(confirmData.completedCount, 2);
  assert.equal(confirmData.failedCount, 0);
  assert.equal(confirmData.authorizedBy, 'Mohan Krishna');
  assert.equal(harness.createdIssues.length, 1);
  assert.equal(harness.createdLinks.length, 1);
  assert.equal(harness.createdLinks[0]?.outward, 'KAN-2');

  // Repeat confirmation -> strictly idempotent (zero duplicate issues or links)
  const confirm2 = await harness.resolvers.confirmRepairPlan({
    context: approverCtx,
    payload: {
      planId: draft.planId,
      confirmed: true,
    },
  });
  assert.equal(confirm2.ok, true);
  assert.equal(harness.createdIssues.length, 1);
  assert.equal(harness.createdLinks.length, 1);
});

// ============================================================================
// 7. WP09 Evidence Ledger & Cross-System C2 Resolvers
// ============================================================================

test('WP09 resolvers import/edit/delete Evidence Ledger records and evaluate cross-system C2 against live Jira keys', async () => {
  const harness = createResolverHarness();
  const ctx = makeContext(SITE_A, 'acc-mohan');

  // 1. Import 2 PR change records (PR-301 passes, PR-302 fails missing link & approvals)
  const imported = await harness.resolvers.importLedgerJson({
    context: ctx,
    payload: {
      ledgerId: 'auth-changes',
      jsonText: JSON.stringify([
        {
          changeId: 'PR-301',
          repository: 'identity-service',
          title: 'Enforce token binding',
          changedPaths: ['auth/token.ts'],
          linkedJiraKeys: ['KAN-1'],
          approvals: [
            { by: 'priya', group: 'security-reviewers', at: '2026-12-10T09:00:00.000Z' },
          ],
          checks: [{ name: 'ci-security', status: 'pass' }],
          mergedAt: '2026-12-10T10:00:00.000Z',
        },
        {
          changeId: 'PR-302',
          repository: 'identity-service',
          title: 'Emergency fallback patch',
          changedPaths: ['auth/fallback.ts'],
          linkedJiraKeys: [],
          approvals: [],
          checks: [{ name: 'ci-security', status: 'pass' }],
          mergedAt: '2026-12-10T11:00:00.000Z',
        },
      ]),
    },
  });
  assert.equal(imported.ok, true);
  if (!imported.ok) return;
  assert.equal(imported.data.importedCount, 2);

  const ledgers = await harness.resolvers.listLedgers({ context: ctx });
  assert.equal(ledgers.ok, true);
  if (ledgers.ok) {
    assert.equal(ledgers.data.length, 1);
    assert.equal(ledgers.data[0]?.changeCount, 2);
  }

  // 2. Dry-run & create a cross-system C2 control targeting Ledger PRs + live Jira keys
  const c2Payload = {
    id: 'ctl_wp09_c2',
    name: 'Auth code changes require Jira link and pre-merge security approval',
    statement: 'Sensitive auth changes must link to a Jira issue and have pre-merge security approval.',
    owner: 'identity-sec',
    severity: 'critical' as const,
    reviewWindowDays: 30,
    scope: {
      jira: { projects: ['KAN'] },
      ledger: { recordTypes: ['pull_request'], repositories: ['identity-service'] },
      pathPatterns: ['auth/'],
      maxRecords: 200,
    },
    rules: {
      op: 'all' as const,
      children: [
        {
          id: 'r09_link',
          type: 'linked_issue_required' as const,
          label: 'Linked Jira issue exists',
          severity: 'high' as const,
          appliesTo: 'change' as const,
          params: {},
        },
        {
          id: 'r10_approval',
          type: 'reviewer_approval' as const,
          label: 'Security reviewer approved',
          severity: 'critical' as const,
          appliesTo: 'change' as const,
          params: { group: 'security-reviewers', min: 1 },
        },
        {
          id: 'r11_before_merge',
          type: 'approval_before_merge' as const,
          label: 'Approved before merge',
          severity: 'critical' as const,
          appliesTo: 'change' as const,
          params: { group: 'security-reviewers' },
        },
      ],
    },
    allowEmptyPopulation: false,
  };

  const dryRun = await harness.resolvers.dryRunControl({
    context: ctx,
    payload: { control: c2Payload },
  });
  assert.equal(dryRun.ok, true);
  if (dryRun.ok) {
    assert.equal(dryRun.data.previewResult.state, 'degraded');
    assert.equal(dryRun.data.previewResult.counts.passed, 1);
    assert.equal(dryRun.data.previewResult.counts.failed, 1);
  }

  const created = await harness.resolvers.createControl({
    context: ctx,
    payload: c2Payload,
  });
  assert.equal(created.ok, true);

  const eval1 = await harness.resolvers.runEvaluation({
    context: ctx,
    payload: { controlId: 'ctl_wp09_c2' },
  });
  assert.equal(eval1.ok, true);
  if (!eval1.ok) return;
  assert.equal(eval1.data.evaluation?.state, 'degraded');
  assert.equal(eval1.data.evaluation?.confidence, 'moderate');

  // 3. Manually edit PR-302 via upsertManualLedgerRecord -> Recheck flips to ready_for_review (confidence capped at moderate)
  const edited = await harness.resolvers.upsertManualLedgerRecord({
    context: ctx,
    payload: {
      ledgerId: 'auth-changes',
      record: {
        changeId: 'PR-302',
        repository: 'identity-service',
        title: 'Emergency fallback patch (linked & approved)',
        changedPaths: ['auth/fallback.ts'],
        linkedJiraKeys: ['KAN-1'],
        approvals: [
          { by: 'sec-lead', group: 'security-reviewers', at: '2026-12-10T10:30:00.000Z' },
        ],
        checks: [{ name: 'ci-security', status: 'pass' }],
        mergedAt: '2026-12-10T11:00:00.000Z',
      },
    },
  });
  assert.equal(edited.ok, true);
  if (edited.ok) {
    assert.equal(edited.data.record.provenance.mode, 'manual');
    assert.equal(edited.data.record.provenance.editedBy, 'Mohan Krishna');
  }

  const eval2 = await harness.resolvers.runEvaluation({
    context: ctx,
    payload: { controlId: 'ctl_wp09_c2' },
  });
  assert.equal(eval2.ok, true);
  if (eval2.ok) {
    assert.equal(eval2.data.evaluation?.state, 'ready_for_review');
    assert.equal(eval2.data.evaluation?.confidence, 'moderate');
    assert.equal(eval2.data.diff?.stateFrom, 'degraded');
    assert.equal(eval2.data.diff?.stateTo, 'ready_for_review');
    assert.ok((eval2.data.diff?.resolved.length ?? 0) >= 2);
  }

  // 4. Delete single record & delete ledger
  const delRec = await harness.resolvers.deleteLedgerRecord({
    context: ctx,
    payload: { ledgerId: 'auth-changes', recordId: 'PR-302' },
  });
  assert.equal(delRec.ok, true);
  if (delRec.ok) assert.equal(delRec.data.deleted, true);

  const remaining = await harness.resolvers.listLedgerRecords({
    context: ctx,
    payload: { ledgerId: 'auth-changes' },
  });
  assert.equal(remaining.ok, true);
  if (remaining.ok) assert.equal(remaining.data.length, 1);

  const delLedger = await harness.resolvers.deleteLedger({
    context: ctx,
    payload: { ledgerId: 'auth-changes' },
  });
  assert.equal(delLedger.ok, true);
  if (delLedger.ok) assert.equal(delLedger.data.deletedCount, 1);
});

// ============================================================================
// 8. WP10 Confluence Policy Evaluation (C3) & Evidence Page Publishing (F09)
// ============================================================================

test('WP10 resolvers discover Confluence metadata, evaluate C3 live, publish/update evidence pages idempotently, and hook into confirmRepairPlan', async () => {
  const harness = createResolverHarness();
  const ctx = makeContext(SITE_A, 'acc-mohan');

  // 1. Workspace reports Confluence connected + spaces
  const ws = await harness.resolvers.getWorkspaceContext({ context: ctx });
  assert.equal(ws.ok, true);
  if (!ws.ok) return;
  assert.equal(ws.data.confluenceConnected, true);
  assert.equal(ws.data.confluenceSpaces[0]?.key, 'SD');

  // 2. Discover Confluence spaces & pages
  const meta = await harness.resolvers.discoverConfluenceMetadata({
    context: ctx,
    payload: { spaceKey: 'SD' },
  });
  assert.equal(meta.ok, true);
  if (!meta.ok) return;
  assert.equal(meta.data.pages.length, 2);

  // 3. Dry-run & create C3 Confluence policy control
  const c3Payload = {
    id: 'ctl_wp10_c3',
    name: 'Security policies have named owners and annual review',
    statement:
      'Every Confluence page labeled security-policy in SD must have an owner:<name> label and be updated within 365 days.',
    owner: 'sec-governance',
    severity: 'high' as const,
    reviewWindowDays: 30,
    scope: {
      confluence: { spaceKeys: ['SD'], labels: ['security-policy'] },
      maxRecords: 200,
    },
    rules: {
      op: 'all' as const,
      children: [
        {
          id: 'r02_owner',
          type: 'owner_required' as const,
          label: 'Policy has owner label',
          severity: 'high' as const,
          appliesTo: 'confluence_page' as const,
          params: { ownerField: 'ownerLabel' },
        },
        {
          id: 'r07_fresh',
          type: 'freshness' as const,
          label: 'Policy updated within 365 days',
          severity: 'medium' as const,
          appliesTo: 'confluence_page' as const,
          params: { dateField: 'lastUpdatedAt', maxAgeDays: 365 },
        },
      ],
    },
    allowEmptyPopulation: false,
  };

  const dryRun = await harness.resolvers.dryRunControl({
    context: ctx,
    payload: { control: c3Payload },
  });
  assert.equal(dryRun.ok, true);
  if (dryRun.ok) {
    assert.equal(dryRun.data.previewResult.state, 'degraded');
    assert.equal(dryRun.data.previewResult.counts.passed, 1);
    assert.equal(dryRun.data.previewResult.counts.failed, 1);
  }

  await harness.resolvers.createControl({ context: ctx, payload: c3Payload });
  const eval1 = await harness.resolvers.runEvaluation({
    context: ctx,
    payload: { controlId: 'ctl_wp10_c3' },
  });
  assert.equal(eval1.ok, true);
  if (!eval1.ok) return;
  assert.equal(eval1.data.evaluation?.state, 'degraded');

  // 4. Publish Confluence evidence report (create -> idempotent reuse)
  const pub1 = await harness.resolvers.publishConfluenceEvidence({
    context: ctx,
    payload: { controlId: 'ctl_wp10_c3', spaceKey: 'SD', note: 'Baseline publish' },
  });
  assert.equal(pub1.ok, true);
  if (!pub1.ok) return;
  assert.equal(pub1.data.action, 'created');
  assert.equal(pub1.data.link.pageId, '9101');
  assert.equal(pub1.data.link.versionNumber, 1);

  const pubDup = await harness.resolvers.publishConfluenceEvidence({
    context: ctx,
    payload: { controlId: 'ctl_wp10_c3', spaceKey: 'SD' },
  });
  assert.equal(pubDup.ok, true);
  if (pubDup.ok) {
    assert.equal(pubDup.data.action, 'reused');
  }

  // 5. Fix Confluence policy page -> Recheck -> Update evidence report via confirmRepairPlan!
  harness.fixPolicyPage2();
  const eval2 = await harness.resolvers.runEvaluation({
    context: ctx,
    payload: { controlId: 'ctl_wp10_c3' },
  });
  assert.equal(eval2.ok, true);
  if (eval2.ok) {
    assert.equal(eval2.data.evaluation?.state, 'ready_for_review');
    assert.equal(eval2.data.diff?.resolved.length, 2);
  }

  const draft = await harness.resolvers.draftRepairPlan({
    context: ctx,
    payload: {
      controlId: 'ctl_wp10_c3',
      targetSpaceKey: 'SD',
      includeConfluenceEvidencePage: true,
    },
  });
  assert.equal(draft.ok, true);
  if (!draft.ok) return;
  const planId = (draft.data as { planId: string }).planId;

  const confirmed = await harness.resolvers.confirmRepairPlan({
    context: ctx,
    payload: { planId, confirmed: true, confirmationNote: 'Publish updated evidence' },
  });
  assert.equal(confirmed.ok, true);
  if (confirmed.ok) {
    const out = confirmed.data as { overallStatus: string; completedCount: number };
    assert.equal(out.overallStatus, 'completed');
    assert.equal(out.completedCount, 1);
  }

  // Detail exposes the bound evidencePageLink at version 2
  const detail = await harness.resolvers.getControlDetail({
    context: ctx,
    payload: { controlId: 'ctl_wp10_c3' },
  });
  assert.equal(detail.ok, true);
  if (detail.ok) {
    assert.equal(detail.data.evidencePageLink?.pageId, '9101');
    assert.equal(detail.data.evidencePageLink?.versionNumber, 2);
  }
});

// ============================================================================
// 9. WP11 Declarative Sample Pack Resolvers (Install, Health Check & Reset)
// ============================================================================

test('WP11 resolvers install, verify golden expectations, health-check, and cleanly reset the Sample Pack', async () => {
  const kvStore = new InMemoryKvStore();
  let tick = Date.parse('2026-12-18T10:00:00.000Z');
  const clock = () => {
    tick += 1000;
    return new Date(tick).toISOString();
  };

  const jiraIssues = new Map<string, RawJiraIssueDto>();
  let nextJiraNum = 1;
  const confPages = new Map<string, ConfluencePageDto>();
  const confLabels = new Map<string, string[]>();
  let nextConfId = 7101;

  const matchesJql = (issue: RawJiraIssueDto, jql: string): boolean => {
    const labels = ((issue.fields.labels as string[]) ?? []).map((l) => l.toLowerCase());
    const keyInMatch = jql.match(/key\s+in\s*\(([^)]+)\)/i);
    if (keyInMatch) {
      const keys = Array.from((keyInMatch[1] ?? '').matchAll(/"([A-Z][A-Z0-9_]+-\d+)"/g)).map(
        (m) => (m[1] ?? '').toUpperCase()
      );
      return keys.includes(issue.key.toUpperCase());
    }
    for (const m of jql.matchAll(/labels\s*=\s*"([^"]+)"/gi)) {
      if (!labels.includes((m[1] ?? '').toLowerCase())) return false;
    }
    for (const m of jql.matchAll(/labels\s*!=\s*"([^"]+)"/gi)) {
      if (labels.includes((m[1] ?? '').toLowerCase())) return false;
    }
    return true;
  };

  const jiraTransport: JiraTransport = {
    async request(req: JiraTransportRequest): Promise<JiraTransportResponse> {
      if (req.method === 'GET' && req.path === '/rest/api/3/myself') {
        return jsonResponse(200, { accountId: 'acc-mohan', displayName: 'Mohan Krishna' });
      }
      if (req.method === 'GET' && req.path.startsWith('/rest/api/3/mypermissions')) {
        return jsonResponse(200, {
          permissions: {
            BROWSE_PROJECTS: { id: '1', key: 'BROWSE_PROJECTS', name: 'Browse', havePermission: true },
            CREATE_ISSUES: { id: '2', key: 'CREATE_ISSUES', name: 'Create', havePermission: true },
            LINK_ISSUES: { id: '3', key: 'LINK_ISSUES', name: 'Link', havePermission: true },
            EDIT_ISSUES: { id: '4', key: 'EDIT_ISSUES', name: 'Edit', havePermission: true },
          },
        });
      }
      if (req.method === 'GET' && req.path.includes('/createmeta/KAN/issuetypes/')) {
        return jsonResponse(200, {
          fields: [
            { fieldId: 'summary', name: 'Summary', required: true },
            { fieldId: 'description', name: 'Description', required: false },
            { fieldId: 'labels', name: 'Labels', required: false },
            { fieldId: 'assignee', name: 'Assignee', required: false },
            { fieldId: 'duedate', name: 'Due date', required: false },
            {
              fieldId: 'priority',
              name: 'Priority',
              required: false,
              allowedValues: [{ name: 'Critical' }, { name: 'High' }, { name: 'Medium' }],
            },
          ],
        });
      }
      if (req.method === 'GET' && req.path.includes('/createmeta/KAN/issuetypes')) {
        return jsonResponse(200, {
          issueTypes: [{ id: '10003', name: 'Task', subtask: false }],
        });
      }
      if (req.method === 'GET' && req.path === '/rest/api/3/issueLinkType') {
        return jsonResponse(200, {
          issueLinkTypes: [{ id: '1', name: 'Relates', inward: 'relates to', outward: 'relates to' }],
        });
      }
      if (req.method === 'POST' && req.path === '/rest/api/3/search/jql') {
        const body = (req.body ?? {}) as { jql?: string };
        const matched = Array.from(jiraIssues.values()).filter((i) =>
          matchesJql(i, body.jql ?? '')
        );
        return jsonResponse(200, { issues: matched, isLast: true });
      }
      if (req.method === 'POST' && req.path === '/rest/api/3/issue') {
        const body = (req.body ?? {}) as { fields: Record<string, unknown> };
        const key = `KAN-${nextJiraNum++}`;
        const nowIso = clock();
        const rawAssignee = body.fields.assignee as { accountId?: string } | undefined;
        const rawPriority = body.fields.priority as { name?: string } | undefined;
        const dto: RawJiraIssueDto = {
          id: String(70000 + nextJiraNum),
          key,
          self: `${SITE_URL}/rest/api/3/issue/${key}`,
          fields: {
            project: { id: '10000', key: 'KAN', name: 'Kanban' },
            issuetype: { id: '10003', name: 'Task', subtask: false },
            summary: body.fields.summary ?? '',
            status: { id: '1', name: 'To Do', statusCategory: { key: 'new' } },
            priority: rawPriority?.name ? { name: rawPriority.name } : null,
            labels: Array.isArray(body.fields.labels) ? [...body.fields.labels] : [],
            components: [],
            assignee: rawAssignee?.accountId
              ? { accountId: rawAssignee.accountId, displayName: 'Mohan Krishna' }
              : null,
            reporter: { accountId: 'acc-mohan', displayName: 'Mohan Krishna' },
            duedate: (body.fields.duedate as string | undefined) ?? null,
            created: nowIso,
            resolutiondate: null,
            updated: nowIso,
            issuelinks: [],
          },
        };
        jiraIssues.set(key, dto);
        return jsonResponse(201, { id: dto.id, key, self: dto.self });
      }
      const transMatch = req.path.match(/^\/rest\/api\/3\/issue\/([^/?]+)\/transitions/);
      if (transMatch) {
        const key = decodeURIComponent(transMatch[1] ?? '').toUpperCase();
        const issue = jiraIssues.get(key);
        if (!issue) return jsonResponse(404, { message: 'Not found' });
        if (req.method === 'GET') {
          return jsonResponse(200, {
            transitions: [{ id: '31', name: 'Done', to: { statusCategory: { key: 'done' } } }],
          });
        }
        issue.fields.status = { id: '10001', name: 'Done', statusCategory: { key: 'done' } };
        issue.fields.resolutiondate = clock();
        return jsonResponse(204, '');
      }
      if (req.method === 'POST' && req.path === '/rest/api/3/issueLink') {
        const body = (req.body ?? {}) as {
          type: { name: string };
          inwardIssue: { key: string };
          outwardIssue: { key: string };
        };
        const inward = jiraIssues.get(body.inwardIssue.key);
        const outward = jiraIssues.get(body.outwardIssue.key);
        if (inward && outward) {
          const inLinks = (inward.fields.issuelinks as unknown[]) ?? [];
          inLinks.push({
            type: { name: body.type.name },
            outwardIssue: { key: outward.key, fields: { issuetype: outward.fields.issuetype } },
          });
          inward.fields.issuelinks = inLinks;
        }
        return jsonResponse(201, {});
      }
      const issueMatch = req.path.match(/^\/rest\/api\/3\/issue\/([^/?]+)/);
      if (issueMatch) {
        const key = decodeURIComponent(issueMatch[1] ?? '').toUpperCase();
        const found = jiraIssues.get(key);
        if (!found) return jsonResponse(404, { message: 'Not found' });
        if (req.method === 'GET') return jsonResponse(200, found);
        if (req.method === 'DELETE') {
          jiraIssues.delete(key);
          return jsonResponse(204, '');
        }
      }
      return jsonResponse(404, { message: `Unhandled Jira ${req.method} ${req.path}` });
    },
  };

  const confTransport: ConfluenceTransport = {
    async request(req: ConfluenceTransportRequest): Promise<ConfluenceTransportResponse> {
      if (req.method === 'GET' && req.path.startsWith('/wiki/api/v2/spaces?')) {
        return jsonResponse(200, {
          results: [{ id: '65827', key: 'SD', name: 'Security Docs', status: 'current' }],
          _links: { base: `${SITE_URL}/wiki` },
        });
      }
      if (req.method === 'GET' && req.path.startsWith('/wiki/api/v2/spaces/65827/pages?')) {
        return jsonResponse(200, {
          results: Array.from(confPages.values()),
          _links: { base: `${SITE_URL}/wiki` },
        });
      }
      const getLbl = req.path.match(/^\/wiki\/api\/v2\/pages\/(\d+)\/labels/);
      if (req.method === 'GET' && getLbl) {
        return jsonResponse(200, {
          results: (confLabels.get(getLbl[1] ?? '') ?? []).map((name) => ({ name })),
        });
      }
      const postLbl = req.path.match(/^\/wiki\/rest\/api\/content\/(\d+)\/label/);
      if (req.method === 'POST' && postLbl) {
        const id = postLbl[1] ?? '';
        const entries = (req.body as { name: string }[]) ?? [];
        confLabels.set(
          id,
          Array.from(new Set([...(confLabels.get(id) ?? []), ...entries.map((e) => e.name)]))
        );
        return jsonResponse(200, { results: entries });
      }
      if (req.method === 'POST' && req.path === '/wiki/api/v2/pages') {
        const body = req.body as { spaceId: string; title: string; body: { value: string } };
        const id = String(nextConfId++);
        const dto: ConfluencePageDto = {
          id,
          spaceId: body.spaceId,
          title: body.title,
          status: 'current',
          version: { number: 1, createdAt: clock() },
          body: { storage: { representation: 'storage', value: body.body.value } },
          _links: { webui: `/spaces/SD/pages/${id}` },
        };
        confPages.set(id, dto);
        confLabels.set(id, []);
        return jsonResponse(200, dto);
      }
      const pageMatch = req.path.match(/^\/wiki\/api\/v2\/pages\/(\d+)/);
      if (pageMatch) {
        const id = pageMatch[1] ?? '';
        if (req.method === 'GET') {
          const found = confPages.get(id);
          return found ? jsonResponse(200, found) : jsonResponse(404, { message: 'Not found' });
        }
        if (req.method === 'DELETE') {
          confPages.delete(id);
          confLabels.delete(id);
          return jsonResponse(204, '');
        }
      }
      return jsonResponse(404, { message: `Unhandled Confluence ${req.method} ${req.path}` });
    },
  };

  const resolvers = createControlTraceResolvers(
    (context: ForgeResolverContext): ResolverDeps => ({
      siteId: context.cloudId!,
      actorAccountId: context.accountId ?? 'acc-mohan',
      siteBaseUrl: SITE_URL,
      repos: createRepositories(kvStore, context.cloudId!),
      jiraClient: new JiraClient({
        transport: jiraTransport,
        siteBaseUrl: SITE_URL,
        maxRetries: 0,
        sleep: async () => {},
      }),
      confluenceClient: new ConfluenceClient({
        transport: confTransport,
        siteBaseUrl: SITE_URL,
        maxRetries: 0,
        sleep: async () => {},
      }),
      now: clock,
    })
  );

  const ctx = makeContext(SITE_A, 'acc-mohan');

  // 1. Not installed yet
  const beforeHealth = await resolvers.getSamplePackHealth({ context: ctx });
  assert.equal(beforeHealth.ok, true);
  if (beforeHealth.ok) assert.equal(beforeHealth.data.installed, false);

  // 2. Install Sample Pack -> verified golden across all 4 controls
  const installed = await resolvers.installSamplePack({
    context: ctx,
    payload: { projectKey: 'KAN', confluenceSpaceKey: 'SD' },
  });
  assert.equal(installed.ok, true);
  if (!installed.ok) return;
  assert.equal(installed.data.overallStatus, 'completed');
  assert.equal(installed.data.verified, true);
  assert.equal(installed.data.manifest.controlIds.length, 4);

  // 3. Health check reports healthy & controls appear in listControls
  const afterHealth = await resolvers.getSamplePackHealth({ context: ctx });
  assert.equal(afterHealth.ok, true);
  if (afterHealth.ok) {
    assert.equal(afterHealth.data.installed, true);
    assert.equal(afterHealth.data.healthy, true);
  }
  const controlsList = await resolvers.listControls({ context: ctx });
  assert.equal(controlsList.ok, true);
  if (controlsList.ok) assert.equal(controlsList.data.length, 4);

  // 4. Reset removes all pack objects cleanly
  const reset = await resolvers.resetSamplePack({ context: ctx });
  assert.equal(reset.ok, true);
  if (reset.ok) {
    assert.equal(reset.data.hadManifest, true);
    assert.equal(reset.data.controlsDeleted.length, 4);
    assert.equal(reset.data.confluenceDeleted.length, 3);
    assert.equal(reset.data.ledgerRecordsDeleted, 8);
    assert.equal(jiraIssues.size, 0);
    assert.equal(confPages.size, 0);
  }
});