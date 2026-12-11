/**
 * ControlTrace v3 — Evaluation Runner & Async Queue Consumer Tests (WP06C)
 *
 * Verifies every WP06 acceptance criterion (Sections 7.3, 10 F04/F10/F15 & 15.2):
 * 1. Synchronous fast-path evaluation for 1-page Jira scopes, stale-marker
 *    clearing, and before/after recheck diffing.
 * 2. Large 500-issue, 10-page chunked async evaluation driven end-to-end
 *    through `InMemoryEvaluationQueue` and `createQueueEventProcessor`.
 * 3. Record-cap truncation during chunked collection (`truncated: true`,
 *    confidence capped at `low`, never `ready_for_review`).
 * 4. Mid-run cancellation: aborts before next page fetch, deletes partial
 *    evidence chunks, releases control lock, and keeps prior good evaluation.
 * 5. Transient page failure + cursor-based `resumeEvaluation()`: keeps prior
 *    good evaluation untouched and resumes from the saved cursor without
 *    re-fetching earlier pages.
 * 6. Blocking permission error (HTTP 403): fails closed as `blocked` with
 *    `confidence: 'unknown'` and clears partial chunks.
 * 7. Double-click concurrency lock deduplication (`reusedActiveJob: true`).
 * 8. Cross-system C2 Ledger + Jira key resolution (verified links & fallback).
 * 9. Queue dispatcher `{ body }` contract & malformed `event.body` redaction.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { InMemoryKvStore } from '../../src/storage/keys.ts';
import { createRepositories } from '../../src/storage/repo.ts';
import {
  createCoreServices,
  type CreateControlInput,
} from '../../src/services/core.ts';
import { EvaluationService } from '../../src/services/evaluation.ts';
import {
  InMemoryEvaluationQueue,
  createForgeQueueDispatcher,
  createQueueEventProcessor,
  type ForgeQueueLike,
} from '../../src/queue/consumer.ts';
import {
  JiraClient,
  type JiraTransport,
  type JiraTransportRequest,
  type JiraTransportResponse,
  type RawJiraIssueDto,
} from '../../src/integrations/jiraClient.ts';
import type { ChangeEvidence } from '../../src/domain/types.ts';

const SITE_ID = 'site-wp06-test';
const SITE_URL = 'https://mohanonnly.atlassian.net';

// ============================================================================
// 1. Test Helpers: Mock Jira Transport, Paged Dataset & Control Factories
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
  index: number,
  overrides: {
    key?: string;
    projectKey?: string;
    priority?: string;
    assignee?: { accountId: string; displayName: string } | null;
    duedate?: string | null;
    labels?: string[];
  } = {}
): RawJiraIssueDto {
  const projectKey = overrides.projectKey ?? 'KAN';
  const key = overrides.key ?? `${projectKey}-${index}`;
  return {
    id: String(20000 + index),
    key,
    self: `${SITE_URL}/rest/api/3/issue/${20000 + index}`,
    fields: {
      project: { id: '10000', key: projectKey, name: 'Kanban' },
      issuetype: { id: '10003', name: 'Task', subtask: false },
      summary: `Security item ${key}`,
      status: {
        id: '3',
        name: 'In Progress',
        statusCategory: { key: 'indeterminate' },
      },
      priority: { id: '1', name: overrides.priority ?? 'Critical' },
      labels: overrides.labels ?? ['security'],
      components: [],
      assignee:
        'assignee' in overrides
          ? overrides.assignee
          : { accountId: 'acc-1', displayName: 'Alice Chen' },
      reporter: { accountId: 'acc-2', displayName: 'Mohan Krishna' },
      duedate: 'duedate' in overrides ? overrides.duedate : '2026-12-25',
      created: '2026-12-01T10:00:00.000Z',
      resolutiondate: null,
      updated: '2026-12-10T10:00:00.000Z',
      issuelinks: [],
    },
  };
}

/**
 * Create a paginated mock Jira transport serving `issues` by cursor token
 * (`offset:<n>`). Supports injecting transient or blocking failures on specific
 * page indices for resilience tests.
 */
function createPagedJiraTransport(
  getIssues: () => RawJiraIssueDto[],
  hooks: {
    onPageRequest?: (pageIndex: number, req: JiraTransportRequest) => JiraTransportResponse | null;
  } = {}
): {
  transport: JiraTransport;
  pageCalls: { pageIndex: number; offset: number; nextPageToken?: string; maxResults?: number }[];
} {
  const pageCalls: {
    pageIndex: number;
    offset: number;
    nextPageToken?: string;
    maxResults?: number;
  }[] = [];

  const transport: JiraTransport = {
    async request(req: JiraTransportRequest): Promise<JiraTransportResponse> {
      if (req.path !== '/rest/api/3/search/jql') {
        return jsonResponse(404, { message: `Unexpected path ${req.path}` });
      }

      const body = (req.body ?? {}) as {
        jql?: string;
        nextPageToken?: string;
        maxResults?: number;
      };

      const offset = body.nextPageToken?.startsWith('offset:')
        ? Number(body.nextPageToken.slice('offset:'.length)) || 0
        : 0;
      const pageSize = Math.max(1, Math.min(100, body.maxResults ?? 50));
      const pageIndex = Math.floor(offset / pageSize) + 1;

      pageCalls.push({
        pageIndex,
        offset,
        nextPageToken: body.nextPageToken,
        maxResults: body.maxResults,
      });

      const customResponse = hooks.onPageRequest?.(pageIndex, req);
      if (customResponse) {
        return customResponse;
      }

      // Support key-lookup JQL used by cross-system C2 resolution (`key in (...)`)
      const allIssues = getIssues();
      if (body.jql && body.jql.startsWith('key in (')) {
        const keyMatches = Array.from(body.jql.matchAll(/"([A-Z][A-Z0-9_]+-\d+)"/g)).map(
          (m) => m[1]
        );
        const keySet = new Set(keyMatches);
        const matched = allIssues.filter((i) => keySet.has(i.key.toUpperCase()));
        return jsonResponse(200, { issues: matched, isLast: true });
      }

      const slice = allIssues.slice(offset, offset + pageSize);
      const nextOffset = offset + slice.length;
      const hasMore = nextOffset < allIssues.length;

      return jsonResponse(200, {
        issues: slice,
        nextPageToken: hasMore ? `offset:${nextOffset}` : undefined,
        isLast: !hasMore,
      });
    },
  };

  return { transport, pageCalls };
}

function makeJiraControlInput(overrides: Partial<CreateControlInput> = {}): CreateControlInput {
  return {
    id: overrides.id ?? 'ctl_c1_owner',
    name: overrides.name ?? 'Critical issues must have an owner',
    statement: overrides.statement ?? 'Every critical issue in scope must have an assignee.',
    owner: 'sec-team',
    severity: 'high',
    reviewWindowDays: 30,
    scope: overrides.scope ?? {
      jira: { projects: ['KAN'], issueTypes: ['Task'] },
      populationFilter: [{ field: 'priority', op: 'eq', value: 'Critical' }],
      maxRecords: 500,
    },
    rules: overrides.rules ?? {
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
    allowEmptyPopulation: false,
  };
}

function makeSteppedClock(startIso = '2026-12-11T10:00:00.000Z'): () => string {
  let ms = Date.parse(startIso);
  return () => {
    ms += 1000;
    return new Date(ms).toISOString();
  };
}

/**
 * Drain all pending events from `InMemoryEvaluationQueue` through the real
 * queue consumer processor (`createQueueEventProcessor`).
 */
async function drainQueue(
  queue: InMemoryEvaluationQueue,
  processEvent: ReturnType<typeof createQueueEventProcessor>,
  maxSteps = 50
): Promise<number> {
  let processed = 0;
  while (queue.pendingCount() > 0 && processed < maxSteps) {
    const next = queue.shift();
    if (!next) break;
    const out = await processEvent({ body: next });
    assert.equal(out.handled, true, `Expected event to be handled, got error: ${out.error}`);
    processed += 1;
  }
  return processed;
}

// ============================================================================
// 2. Synchronous Fast-Path & Recheck Diff Test
// ============================================================================

test('synchronous fast-path evaluates 1-page Jira scope, clears stale marker, and computes recheck diff', async () => {
  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  const clock = makeSteppedClock();
  const core = createCoreServices(repos, clock);
  const queue = new InMemoryEvaluationQueue();

  let issues = [
    makeRawIssue(1, { assignee: { accountId: 'acc-1', displayName: 'Alice' } }),
    makeRawIssue(2, { assignee: null }), // fails owner_required
  ];
  const { transport } = createPagedJiraTransport(() => issues);
  const jiraClient = new JiraClient({ transport, siteBaseUrl: SITE_URL, sleep: async () => {} });

  const control = await core.controls.create(makeJiraControlInput(), 'mohankrishna');

  // Mark control stale before running evaluation
  await repos.jobs.markStale({
    controlId: control.id,
    reason: 'KAN-2 updated',
    triggeredByIssueKey: 'KAN-2',
    markedAt: clock(),
  });

  const evalService = new EvaluationService({
    repos,
    audit: core.audit,
    jiraClient,
    queue,
    siteBaseUrl: SITE_URL,
    pageSize: 50,
    now: clock,
  });

  // Run 1 -> synchronous fast path (only 1 page of 2 issues)
  const run1 = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });

  assert.equal(run1.mode, 'sync');
  assert.equal(run1.reusedActiveJob, false);
  assert.equal(queue.pendingCount(), 0, '1-page scope must not enqueue async work');
  assert.equal(run1.job.status, 'completed');
  assert.equal(run1.evaluation?.state, 'degraded');
  assert.equal(run1.evaluation?.counts.passed, 1);
  assert.equal(run1.evaluation?.counts.failed, 1);
  assert.ok(
    run1.evaluation?.scopeSummary.permissionNote?.includes('Evaluated as Mohan Krishna')
  );
  assert.equal(await repos.jobs.getStaleMarker(control.id), null);
  assert.equal(await repos.jobs.getControlLock(control.id), null);

  // Fix KAN-2 in Jira and run Recheck -> diff should show 1 resolved finding
  issues = [
    makeRawIssue(1, { assignee: { accountId: 'acc-1', displayName: 'Alice' } }),
    makeRawIssue(2, { assignee: { accountId: 'acc-3', displayName: 'Priya' } }),
  ];

  const run2 = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });

  assert.equal(run2.mode, 'sync');
  assert.equal(run2.evaluation?.state, 'ready_for_review');
  assert.equal(run2.evaluation?.confidence, 'high');
  assert.ok(run2.diff);
  assert.equal(run2.diff?.stateFrom, 'degraded');
  assert.equal(run2.diff?.stateTo, 'ready_for_review');
  assert.equal(run2.diff?.resolved.length, 1);
  assert.equal(run2.diff?.introduced.length, 0);

  const auditEvents = await core.audit.list({ controlId: control.id });
  assert.ok(auditEvents.some((e) => e.type === 'evaluation_completed'));
  assert.ok(auditEvents.some((e) => e.type === 'recheck_completed'));
});

// ============================================================================
// 3. Large 500-Issue, 10-Page Chunked Async Evaluation via Queue Consumer
// ============================================================================

test('500-issue 10-page async chunked evaluation completes end-to-end via queue consumer', async () => {
  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  const clock = makeSteppedClock();
  const core = createCoreServices(repos, clock);
  const queue = new InMemoryEvaluationQueue();

  // 500 issues where issues #100, #250, and #499 are missing an owner
  const issues = Array.from({ length: 500 }, (_, i) => {
    const num = i + 1;
    const missingOwner = num === 100 || num === 250 || num === 499;
    return makeRawIssue(num, {
      assignee: missingOwner ? null : { accountId: 'acc-1', displayName: 'Alice' },
    });
  });

  const { transport, pageCalls } = createPagedJiraTransport(() => issues);
  const jiraClient = new JiraClient({ transport, siteBaseUrl: SITE_URL, sleep: async () => {} });

  const control = await core.controls.create(
    makeJiraControlInput({
      id: 'ctl_500_chunked',
      scope: {
        jira: { projects: ['KAN'], issueTypes: ['Task'] },
        populationFilter: [{ field: 'priority', op: 'eq', value: 'Critical' }],
        maxRecords: 500,
      },
    }),
    'mohankrishna'
  );

  const evalService = new EvaluationService({
    repos,
    audit: core.audit,
    jiraClient,
    queue,
    siteBaseUrl: SITE_URL,
    pageSize: 50,
    maxPagesPerJob: 20,
    now: clock,
  });

  const processEvent = createQueueEventProcessor({
    kvStore,
    queue,
    createJiraClient: () => jiraClient,
    siteBaseUrl: SITE_URL,
    pageSize: 50,
    maxPagesPerJob: 20,
    now: clock,
  });

  // Start evaluation -> page 1 runs inline, pages 2..10 queued
  const started = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });

  assert.equal(started.mode, 'async');
  assert.equal(started.job.status, 'running');
  assert.equal(started.job.pagesRead, 1);
  assert.equal(started.job.recordsCollected, 50);
  assert.equal(queue.pendingCount(), 1);

  // Double-click while running must reuse the active job and NOT start a duplicate
  const duplicateClick = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });
  assert.equal(duplicateClick.reusedActiveJob, true);
  assert.equal(duplicateClick.job.jobId, started.job.jobId);
  assert.equal(queue.pendingCount(), 1);

  // Process remaining 9 pages via queue consumer
  const chunksProcessed = await drainQueue(queue, processEvent);
  assert.equal(chunksProcessed, 9);
  assert.equal(pageCalls.length, 10);

  const finalJob = await evalService.getJobStatus(started.job.jobId);
  assert.equal(finalJob?.status, 'completed');
  assert.equal(finalJob?.pagesRead, 10);
  assert.equal(finalJob?.recordsCollected, 500);
  assert.equal(finalJob?.truncated, false);
  assert.equal(await repos.jobs.getControlLock(control.id), null);

  const latestEval = await repos.evaluations.getLatest(control.id);
  assert.ok(latestEval);
  assert.equal(latestEval?.scopeSummary.evaluated, 500);
  assert.equal(latestEval?.scopeSummary.truncated, false);
  assert.equal(latestEval?.counts.passed, 497);
  assert.equal(latestEval?.counts.failed, 3);
  assert.equal(latestEval?.state, 'degraded');
  assert.equal(latestEval?.confidence, 'high');
  assert.equal(latestEval?.priority, 'critical', '3 failures on one high rule escalates to critical');

  // Verify chunked evidence reassembles all 500 records cleanly
  const storedEvidence = await repos.evaluations.getEvidence(latestEval!.id);
  assert.equal(storedEvidence.length, 500);
});

// ============================================================================
// 4. Truncation Cap Enforcement During Async Chunked Collection
// ============================================================================

test('async chunked run stops at maxRecords cap and reports truncated/low confidence', async () => {
  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  const clock = makeSteppedClock();
  const core = createCoreServices(repos, clock);
  const queue = new InMemoryEvaluationQueue();

  // 130 passing issues, but control cap is 100 across 50-item pages
  const issues = Array.from({ length: 130 }, (_, i) => makeRawIssue(i + 1));
  const { transport } = createPagedJiraTransport(() => issues);
  const jiraClient = new JiraClient({ transport, siteBaseUrl: SITE_URL, sleep: async () => {} });

  const control = await core.controls.create(
    makeJiraControlInput({
      id: 'ctl_truncated_cap',
      scope: {
        jira: { projects: ['KAN'], issueTypes: ['Task'] },
        maxRecords: 100,
      },
    }),
    'mohankrishna'
  );

  const evalService = new EvaluationService({
    repos,
    audit: core.audit,
    jiraClient,
    queue,
    siteBaseUrl: SITE_URL,
    pageSize: 50,
    now: clock,
  });

  const processEvent = createQueueEventProcessor({
    kvStore,
    queue,
    createJiraClient: () => jiraClient,
    siteBaseUrl: SITE_URL,
    pageSize: 50,
    now: clock,
  });

  const started = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });
  assert.equal(started.mode, 'async');

  await drainQueue(queue, processEvent);

  const latestEval = await repos.evaluations.getLatest(control.id);
  assert.ok(latestEval);
  assert.equal(latestEval?.scopeSummary.evaluated, 100);
  assert.equal(latestEval?.scopeSummary.truncated, true);
  assert.equal(latestEval?.confidence, 'low');
  assert.notEqual(latestEval?.state, 'ready_for_review');
  assert.equal(latestEval?.state, 'insufficient_evidence');
});

// ============================================================================
// 5. Mid-Run Cancellation Cleans Up Chunks & Preserves Prior Evaluation
// ============================================================================

test('mid-run cancelEvaluation aborts before next page, cleans partial chunks, and preserves prior eval', async () => {
  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  const clock = makeSteppedClock();
  const core = createCoreServices(repos, clock);
  const queue = new InMemoryEvaluationQueue();

  // First seed a completed prior evaluation using a small 2-issue list
  let currentIssues = [makeRawIssue(1), makeRawIssue(2)];
  const { transport, pageCalls } = createPagedJiraTransport(() => currentIssues);
  const jiraClient = new JiraClient({ transport, siteBaseUrl: SITE_URL, sleep: async () => {} });

  const control = await core.controls.create(
    makeJiraControlInput({ id: 'ctl_cancel_test' }),
    'mohankrishna'
  );

  const evalService = new EvaluationService({
    repos,
    audit: core.audit,
    jiraClient,
    queue,
    siteBaseUrl: SITE_URL,
    pageSize: 50,
    now: clock,
  });

  const processEvent = createQueueEventProcessor({
    kvStore,
    queue,
    createJiraClient: () => jiraClient,
    siteBaseUrl: SITE_URL,
    pageSize: 50,
    now: clock,
  });

  const baseline = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });
  assert.equal(baseline.evaluation?.state, 'ready_for_review');
  const baselineEvalId = baseline.evaluation!.id;

  // Now expand dataset to 250 issues (5 pages)
  currentIssues = Array.from({ length: 250 }, (_, i) => makeRawIssue(i + 1));
  pageCalls.length = 0;

  const asyncRun = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });
  assert.equal(asyncRun.mode, 'async');
  assert.equal(pageCalls.length, 1);

  // Process page 2
  const page2Payload = queue.shift()!;
  const step2 = await processEvent({ body: page2Payload });
  assert.equal(step2.chunkResult?.action, 'continued');
  assert.equal(pageCalls.length, 2);

  // Request cancellation before page 3 runs
  await evalService.cancelEvaluation(asyncRun.job.jobId, 'acc-mohan');

  const page3Payload = queue.shift()!;
  const step3 = await processEvent({ body: page3Payload });

  assert.equal(step3.chunkResult?.action, 'cancelled');
  assert.equal(pageCalls.length, 2, 'Cancelled job must NOT fetch page 3 from Jira');
  assert.equal(queue.pendingCount(), 0);

  // Partial chunks deleted, lock released, and baseline evaluation untouched
  assert.deepEqual(
    await repos.evaluations.getEvidence(asyncRun.job.evaluationId!),
    []
  );
  assert.equal(await repos.jobs.getControlLock(control.id), null);
  assert.equal((await repos.evaluations.getLatest(control.id))?.id, baselineEvalId);

  const cancelledJob = await evalService.getJobStatus(asyncRun.job.jobId);
  assert.equal(cancelledJob?.status, 'cancelled');
});

// ============================================================================
// 6. Transient Page Failure Preserves Prior Eval & Supports Cursor Resume
// ============================================================================

test('transient failure on page 3 preserves previous good evaluation and resumes cleanly from cursor', async () => {
  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  const clock = makeSteppedClock();
  const core = createCoreServices(repos, clock);
  const queue = new InMemoryEvaluationQueue();

  let currentIssues = [makeRawIssue(1)];
  let failPage3Once = false;

  const { transport, pageCalls } = createPagedJiraTransport(() => currentIssues, {
    onPageRequest(pageIndex) {
      if (failPage3Once && pageIndex === 3) {
        failPage3Once = false;
        return jsonResponse(503, { message: 'Temporary Jira search outage' });
      }
      return null;
    },
  });

  // maxRetries: 0 so the transient 503 bubbles straight to the job failure handler
  const jiraClient = new JiraClient({
    transport,
    siteBaseUrl: SITE_URL,
    maxRetries: 0,
    sleep: async () => {},
  });

  const control = await core.controls.create(
    makeJiraControlInput({ id: 'ctl_resume_test' }),
    'mohankrishna'
  );

  const evalService = new EvaluationService({
    repos,
    audit: core.audit,
    jiraClient,
    queue,
    siteBaseUrl: SITE_URL,
    pageSize: 50,
    now: clock,
  });

  const processEvent = createQueueEventProcessor({
    kvStore,
    queue,
    createJiraClient: () => jiraClient,
    siteBaseUrl: SITE_URL,
    pageSize: 50,
    now: clock,
  });

  // Establish prior good evaluation
  const baseline = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });
  const baselineId = baseline.evaluation!.id;

  // Now run a 200-issue (4-page) evaluation with a transient 503 on page 3
  currentIssues = Array.from({ length: 200 }, (_, i) => makeRawIssue(i + 1));
  failPage3Once = true;
  pageCalls.length = 0;

  const run = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });
  assert.equal(run.mode, 'async');

  // Drain until failure on page 3
  await drainQueue(queue, processEvent);

  const failedJob = await evalService.getJobStatus(run.job.jobId);
  assert.equal(failedJob?.status, 'failed');
  assert.equal(failedJob?.pagesRead, 2);
  assert.equal(failedJob?.recordsCollected, 100);
  assert.equal(failedJob?.cursor, 'offset:100');
  assert.ok(failedJob?.error?.includes('Temporary Jira search outage'));

  // Previous good evaluation is strictly preserved (never overwritten by partial failure)
  assert.equal((await repos.evaluations.getLatest(control.id))?.id, baselineId);

  // Resume from saved cursor -> must start at offset:100 (pages 3 & 4 only, NOT 1 & 2)
  const callsBeforeResume = pageCalls.length;
  const resumed = await evalService.resumeEvaluation(run.job.jobId, 'acc-mohan');
  assert.equal(resumed.mode, 'async');
  assert.equal(resumed.job.status, 'running');

  await drainQueue(queue, processEvent);

  const resumeCalls = pageCalls.slice(callsBeforeResume);
  assert.deepEqual(
    resumeCalls.map((c) => c.offset),
    [100, 150],
    'Resume must continue strictly from saved cursor offset:100'
  );

  const completedJob = await evalService.getJobStatus(run.job.jobId);
  assert.equal(completedJob?.status, 'completed');
  assert.equal(completedJob?.pagesRead, 4);
  assert.equal(completedJob?.recordsCollected, 200);

  const latestEval = await repos.evaluations.getLatest(control.id);
  assert.equal(latestEval?.id, run.job.evaluationId);
  assert.equal(latestEval?.scopeSummary.evaluated, 200);
  assert.equal(latestEval?.state, 'ready_for_review');
});

// ============================================================================
// 7. Blocking HTTP 403 Fails Closed as `blocked`
// ============================================================================

test('blocking HTTP 403 permission error fails closed as blocked with confidence unknown', async () => {
  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  const clock = makeSteppedClock();
  const core = createCoreServices(repos, clock);

  const { transport } = createPagedJiraTransport(() => [], {
    onPageRequest() {
      return jsonResponse(403, { errorMessages: ['Missing read:jira-work scope'] });
    },
  });
  const jiraClient = new JiraClient({ transport, siteBaseUrl: SITE_URL, sleep: async () => {} });

  const control = await core.controls.create(
    makeJiraControlInput({ id: 'ctl_blocked_403' }),
    'mohankrishna'
  );

  const evalService = new EvaluationService({
    repos,
    audit: core.audit,
    jiraClient,
    siteBaseUrl: SITE_URL,
    now: clock,
  });

  const out = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
  });

  assert.equal(out.job.status, 'failed');
  assert.equal(out.evaluation?.state, 'blocked');
  assert.equal(out.evaluation?.confidence, 'unknown');
  assert.equal(await repos.jobs.getControlLock(control.id), null);
});

// ============================================================================
// 8. Cross-System C2 Ledger + Jira Key Resolution
// ============================================================================

test('C2 cross-system evaluation loads Ledger changes and resolves linked Jira keys live', async () => {
  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  const clock = makeSteppedClock();
  const core = createCoreServices(repos, clock);

  const rawJira = [
    makeRawIssue(41, {
      key: 'KAN-41',
      labels: ['security-review'],
    }),
  ];
  const { transport } = createPagedJiraTransport(() => rawJira);
  const jiraClient = new JiraClient({ transport, siteBaseUrl: SITE_URL, sleep: async () => {} });

  const c2 = await core.controls.create(
    {
      id: 'ctl_c2_auth',
      name: 'Auth changes require linked Jira security review and approval',
      statement: 'Sensitive auth changes must link to a Jira security review issue and have approval.',
      severity: 'critical',
      reviewWindowDays: 30,
      scope: {
        jira: { projects: ['KAN'] },
        ledger: { recordTypes: ['pull_request'], repositories: ['identity-service'] },
        pathPatterns: ['auth/'],
        maxRecords: 100,
      },
      rules: {
        op: 'all',
        children: [
          {
            id: 'r_jira_link',
            type: 'linked_issue_required',
            label: 'Linked Jira security review',
            severity: 'high',
            appliesTo: 'change',
            params: { label: 'security-review' },
          },
          {
            id: 'r_approval',
            type: 'reviewer_approval',
            label: 'Security reviewer approved',
            severity: 'critical',
            appliesTo: 'change',
            params: { group: 'security-reviewers', min: 1 },
          },
        ],
      },
    },
    'mohankrishna'
  );

  const changeRecord: ChangeEvidence = {
    id: 'ledger:PR-501',
    kind: 'change',
    provenance: {
      mode: 'imported',
      system: 'ledger',
      sourceId: 'PR-501',
      sourceUrl: 'https://bitbucket.org/org/identity-service/pull-requests/501',
      capturedAt: '2026-12-10T10:00:00.000Z',
    },
    repository: 'identity-service',
    changeId: 'PR-501',
    title: 'Harden OAuth state validation',
    changedPaths: ['auth/oauth.ts'],
    linkedJiraKeys: ['KAN-41'],
    approvals: [
      {
        by: 'priya',
        group: 'security-reviewers',
        at: '2026-12-10T09:00:00.000Z',
      },
    ],
    mergedAt: '2026-12-10T09:30:00.000Z',
  };
  await repos.ledger.upsert('pack-prs', 'PR-501', changeRecord);

  const evalService = new EvaluationService({
    repos,
    audit: core.audit,
    jiraClient,
    siteBaseUrl: SITE_URL,
    now: clock,
  });

  const out = await evalService.startEvaluation({
    controlId: c2.id,
    actor: 'acc-mohan',
  });

  assert.equal(out.mode, 'sync');
  assert.equal(out.evaluation?.state, 'ready_for_review');
  assert.equal(out.evaluation?.confidence, 'moderate', 'Imported change evidence caps confidence at moderate');
  assert.equal(out.evaluation?.counts.passed, 1);
  assert.equal(out.evaluation?.counts.failed, 0);
});

// ============================================================================
// 9. Forge Queue Dispatcher Payload & Consumer Malformed Body Redaction
// ============================================================================

test('createForgeQueueDispatcher wraps payload in { body } and consumer rejects malformed events safely', async () => {
  const pushed: unknown[] = [];
  const fakeForgeQueue: ForgeQueueLike = {
    async push(events) {
      pushed.push(events);
      return { jobId: 'forge-q-1' };
    },
  };

  const dispatcher = createForgeQueueDispatcher(fakeForgeQueue);
  await dispatcher.enqueueEvaluationChunk({
    kind: 'evaluation_chunk',
    siteId: SITE_ID,
    jobId: 'job_abc',
    controlId: 'ctl_1',
  });

  assert.equal(pushed.length, 1);
  assert.deepEqual(pushed[0], {
    body: {
      kind: 'evaluation_chunk',
      siteId: SITE_ID,
      jobId: 'job_abc',
      controlId: 'ctl_1',
    },
  });

  const processEvent = createQueueEventProcessor({
    kvStore: new InMemoryKvStore(),
    queue: new InMemoryEvaluationQueue(),
    createJiraClient: () => undefined,
  });

  const invalidOut = await processEvent({
    body: {
      kind: 'unknown_kind',
      note: 'Bearer super_secret_token_value_12345',
    },
  });

  assert.equal(invalidOut.handled, false);
  assert.ok(invalidOut.error?.includes('Invalid ControlTrace queue event body'));
  assert.ok(!invalidOut.error?.includes('super_secret_token_value_12345'));
});