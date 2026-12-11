/**
 * ControlTrace v3 — Storage Repositories & Core Services Parity Tests (WP05D)
 *
 * Verifies WP05 acceptance criteria ("In-memory and Forge-backed repositories
 * pass the same tests") along with Sections 7.6, 8.4, 10 (F03, F08, F14), and
 * Defense-in-Depth Layers 2, 4, 8, and 9:
 * 1. Backend parity: runs the entire repository & service contract suite against
 *    both `InMemoryKvStore` and `createForgeKvStore`.
 * 2. Tenant isolation (`ct:{siteId}:...`), key validation, and 220 KiB value guard.
 * 3. Versioned controls, immutable version snapshots, dry-run preview, and cascade delete.
 * 4. Byte-bounded evidence chunking, incremental chunk appends, and 20-evaluation
 *    full retention with automatic compaction of older evaluations.
 * 5. Ledger, Triage, Exception, Pack manifest, Job concurrency locks, and stale markers.
 * 6. IdempotencyService duplicate prevention, redacted failure capture, and safe retry.
 * 7. Monthly-partitioned AuditService listing, filtering, and JSON export.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FORGE_KVS_SAFE_VALUE_BYTES,
  InMemoryKvStore,
  StorageError,
  StorageKeys,
  createForgeKvStore,
  type ForgeKvsLike,
  type KvStore,
} from '../../src/storage/keys.ts';
import {
  FULL_EVALUATION_RETENTION,
  createRepositories,
  isCompactedEvaluation,
} from '../../src/storage/repo.ts';
import {
  ServiceValidationError,
  createCoreServices,
  type CreateControlInput,
} from '../../src/services/core.ts';
import type {
  EvaluationResult,
  Evidence,
  ExceptionRecord,
  JiraIssueEvidence,
  TriageDecision,
} from '../../src/domain/types.ts';

// ============================================================================
// 1. Simulated `@forge/kvs` Backend & Shared Test Factories
// ============================================================================

/**
 * Simulates Atlassian `@forge/kvs` async get/set/delete behavior (including
 * returning `undefined` on missing keys and JSON round-tripping values).
 */
function createSimulatedForgeKvs(): ForgeKvsLike {
  const backing = new Map<string, string>();
  return {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      const raw = backing.get(key);
      if (raw === undefined) return undefined;
      return JSON.parse(raw) as T;
    },
    async set(key: string, value: unknown): Promise<void> {
      backing.set(key, JSON.stringify(value));
    },
    async delete(key: string): Promise<void> {
      backing.delete(key);
    },
  };
}

function makeControlInput(overrides: Partial<CreateControlInput> = {}): CreateControlInput {
  return {
    id: overrides.id ?? 'ctl_sec_owner',
    name: overrides.name ?? 'Critical security issues must have an owner',
    statement:
      overrides.statement ??
      'Every critical security issue in scope must have an assigned owner.',
    owner: overrides.owner ?? 'sec-team',
    severity: overrides.severity ?? 'high',
    reviewWindowDays: overrides.reviewWindowDays ?? 30,
    scope: overrides.scope ?? {
      jira: { projects: ['KAN'], issueTypes: ['Task', 'Bug'] },
      populationFilter: [{ field: 'priority', op: 'eq', value: 'Critical' }],
      maxRecords: 200,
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
    allowEmptyPopulation: overrides.allowEmptyPopulation ?? false,
    policy: overrides.policy,
  };
}

function makeJiraEvidence(
  key: string,
  extraPad = ''
): JiraIssueEvidence {
  return {
    id: `jira:${key}`,
    kind: 'jira_issue',
    provenance: {
      mode: 'live',
      system: 'jira',
      sourceId: key,
      sourceUrl: `https://mohanonnly.atlassian.net/browse/${key}`,
      capturedAt: '2026-12-11T10:00:00.000Z',
    },
    key,
    projectKey: key.split('-')[0] ?? 'KAN',
    issueType: 'Task',
    summary: `Security ticket ${key}${extraPad}`,
    status: 'In Progress',
    statusCategory: 'inprogress',
    priority: 'Critical',
    labels: ['security'],
    components: [],
    assignee: 'alice',
    dueDate: '2026-12-20',
    links: [],
    fields: {},
    fieldsReadable: { assignee: true, duedate: true },
  };
}

function makeEvaluationResult(
  controlId: string,
  evalId: string,
  evaluatedAt: string,
  findingKeys: string[] = ['fk_1']
): EvaluationResult {
  return {
    id: evalId,
    controlId,
    controlVersion: 1,
    evaluatedAt,
    evaluatedBy: 'sec-manager',
    state: findingKeys.length > 0 ? 'degraded' : 'ready_for_review',
    confidence: 'high',
    confidenceReasons: ['All live Jira fields read cleanly.'],
    priority: findingKeys.length > 0 ? 'high' : 'low',
    priorityReasons: findingKeys.length > 0 ? ['severity high'] : ['no active failures'],
    scopeSummary: {
      matched: 1,
      evaluated: 1,
      omitted: 0,
      truncated: false,
      sources: [
        {
          system: 'jira',
          mode: 'live',
          count: 1,
          capturedAt: evaluatedAt,
        },
      ],
    },
    counts: {
      passed: findingKeys.length > 0 ? 0 : 1,
      failed: findingKeys.length > 0 ? 1 : 0,
      unknown: 0,
      notApplicable: 0,
    },
    recordRollups: [],
    checks: [],
    findings: findingKeys.map((key) => ({
      key,
      ruleId: 'r_owner',
      ruleType: 'owner_required',
      recordId: 'jira:KAN-1',
      severity: 'high',
      title: 'KAN-1: Failed "Has an owner"',
      explanation: 'KAN-1 has no owner set in "assignee".',
      status: 'open',
      refs: [],
      humanReviewRequired: true,
    })),
    actions: [],
    incompleteReasons: [],
  };
}

// ============================================================================
// 2. Shared Parity Suite Executed Against Both Backends
// ============================================================================

function registerBackendParityTests(
  backendName: string,
  createStore: () => KvStore
): void {
  test(`[${backendName}] tenant isolation prevents cross-site reads or collisions`, async () => {
    const sharedStore = createStore();
    const reposAlpha = createRepositories(sharedStore, 'site-alpha-001');
    const reposBeta = createRepositories(sharedStore, 'site-beta-002');
    const servicesAlpha = createCoreServices(reposAlpha, () => '2026-12-11T09:00:00.000Z');
    const servicesBeta = createCoreServices(reposBeta, () => '2026-12-11T09:05:00.000Z');

    await servicesAlpha.controls.create(
      makeControlInput({ id: 'ctl_shared_id', name: 'Alpha Control' }),
      'alice'
    );
    await servicesBeta.controls.create(
      makeControlInput({ id: 'ctl_shared_id', name: 'Beta Control' }),
      'bob'
    );

    const alphaCtrl = await servicesAlpha.controls.get('ctl_shared_id');
    const betaCtrl = await servicesBeta.controls.get('ctl_shared_id');

    assert.equal(alphaCtrl?.name, 'Alpha Control');
    assert.equal(betaCtrl?.name, 'Beta Control');
    assert.equal((await servicesAlpha.controls.list()).length, 1);
    assert.equal((await servicesBeta.controls.list()).length, 1);
  });

  test(`[${backendName}] ControlService versioning, validation, dry-run preview, and cascade delete`, async () => {
    const store = createStore();
    const repos = createRepositories(store, 'site-ctrl-01');
    let clockTick = 0;
    const clock = () => {
      clockTick += 1;
      return `2026-12-11T10:0${clockTick}:00.000Z`;
    };
    const services = createCoreServices(repos, clock);

    // Create v1
    const v1 = await services.controls.create(makeControlInput(), 'mohankrishna');
    assert.equal(v1.version, 1);
    assert.equal(v1.id, 'ctl_sec_owner');

    // Duplicate ID must be rejected
    await assert.rejects(
      () => services.controls.create(makeControlInput(), 'mohankrishna'),
      ServiceValidationError
    );

    // Invalid rule-kind mismatch must be rejected
    await assert.rejects(
      () =>
        services.controls.create(
          makeControlInput({
            id: 'ctl_invalid_kind',
            rules: {
              op: 'all',
              children: [
                {
                  id: 'r_bad',
                  type: 'approval_before_merge',
                  label: 'Wrong kind',
                  severity: 'high',
                  appliesTo: 'jira_issue',
                  params: {},
                },
              ],
            },
          }),
          'mohankrishna'
        ),
      ServiceValidationError
    );

    // Update scope -> increments to v2 and records 'mapping_changed'
    const v2 = await services.controls.update(
      v1.id,
      {
        name: 'Updated Security Owner Control',
        scope: {
          jira: { projects: ['KAN', 'SEC'], issueTypes: ['Task', 'Bug'] },
          populationFilter: [{ field: 'priority', op: 'eq', value: 'Critical' }],
          maxRecords: 150,
        },
      },
      'mohankrishna'
    );
    assert.equal(v2.version, 2);
    assert.deepEqual(v2.scope.jira?.projects, ['KAN', 'SEC']);

    // Immutable v1 snapshot remains intact alongside v2
    const snapV1 = await services.controls.getVersion(v1.id, 1);
    const snapV2 = await services.controls.getVersion(v1.id, 2);
    assert.equal(snapV1?.name, 'Critical security issues must have an owner');
    assert.deepEqual(snapV1?.scope.jira?.projects, ['KAN']);
    assert.equal(snapV2?.name, 'Updated Security Owner Control');

    // Dry-run preview evaluates without persisting evaluations
    const preview = services.controls.dryRunPreview({
      control: v2,
      evidence: [makeJiraEvidence('KAN-10')],
      evaluatedBy: 'mohankrishna',
    });
    assert.equal(preview.validationErrors.length, 0);
    assert.equal(preview.previewResult.state, 'ready_for_review');
    assert.equal(await repos.evaluations.getLatest(v2.id), null);

    // Attach evaluation, triage, stale marker & evidence page link, then cascade-delete
    await repos.evaluations.saveEvaluation(
      makeEvaluationResult(v2.id, 'eval_del_1', '2026-12-11T10:10:00.000Z'),
      [makeJiraEvidence('KAN-10')]
    );
    await repos.triage.save(v2.id, {
      findingKey: 'fk_1',
      decision: 'confirm',
      recordHash: 'abc123',
      decidedBy: 'mohankrishna',
      decidedAt: '2026-12-11T10:11:00.000Z',
      evaluationId: 'eval_del_1',
    });
    await repos.jobs.markStale({
      controlId: v2.id,
      reason: 'KAN-10 updated',
      triggeredByIssueKey: 'KAN-10',
      markedAt: '2026-12-11T10:12:00.000Z',
    });
    await repos.actions.saveEvidencePageLink({
      controlId: v2.id,
      pageId: '9001',
      spaceId: '65827',
      spaceKey: 'SD',
      title: 'ControlTrace Evidence',
      url: 'https://mohanonnly.atlassian.net/wiki/spaces/SD/pages/9001',
      versionNumber: 1,
      createdAt: '2026-12-11T10:12:00.000Z',
      updatedAt: '2026-12-11T10:12:00.000Z',
    });

    await services.controls.delete(v2.id, 'mohankrishna');

    assert.equal(await repos.controls.get(v2.id), null);
    assert.equal(await repos.controls.getVersion(v2.id, 1), null);
    assert.equal(await repos.evaluations.getLatest(v2.id), null);
    assert.deepEqual(await repos.evaluations.getEvidence('eval_del_1'), []);
    assert.deepEqual(await repos.triage.listMap(v2.id), {});
    assert.equal(await repos.jobs.getStaleMarker(v2.id), null);
    assert.equal(await repos.actions.getEvidencePageLink(v2.id), null);

    const events = await services.audit.list({ controlId: v2.id });
    assert.deepEqual(
      events.map((e) => e.type),
      ['control_deleted', 'mapping_changed', 'control_created']
    );
  });

  test(`[${backendName}] EvaluationRepository chunks large evidence and compacts beyond 20 evaluations`, async () => {
    const store = createStore();
    const repos = createRepositories(store, 'site-eval-01');
    const controlId = 'ctl_chunk_retention';

    // 1. Byte-bounded chunking: 40 records x ~5 KiB summary padding (~200 KiB total) -> multiple chunks
    const pad = 'x'.repeat(4_800);
    const largeEvidence: Evidence[] = Array.from({ length: 40 }, (_, i) =>
      makeJiraEvidence(`KAN-${i + 1}`, ` ${pad}`)
    );
    const manifest = await repos.evaluations.saveEvidence(
      'eval_chunked_1',
      largeEvidence,
      '2026-12-11T11:00:00.000Z'
    );
    assert.ok(manifest.chunkCount >= 2, `Expected >=2 chunks, got ${manifest.chunkCount}`);
    assert.equal(manifest.recordCount, 40);

    const reassembled = await repos.evaluations.getEvidence('eval_chunked_1');
    assert.equal(reassembled.length, 40);
    assert.equal(reassembled[0]?.id, 'jira:KAN-1');
    assert.equal(reassembled[39]?.id, 'jira:KAN-40');

    // 2. Incremental chunk append (used by WP06 async queue jobs)
    await repos.evaluations.appendEvidenceChunk('eval_stream_1', [
      makeJiraEvidence('KAN-101'),
      makeJiraEvidence('KAN-102'),
    ]);
    await repos.evaluations.appendEvidenceChunk('eval_stream_1', [
      makeJiraEvidence('KAN-103'),
    ]);
    const streamed = await repos.evaluations.getEvidence('eval_stream_1');
    assert.deepEqual(
      streamed.map((r) => r.id),
      ['jira:KAN-101', 'jira:KAN-102', 'jira:KAN-103']
    );

    // 3. 20-evaluation retention & automatic compaction
    const totalRuns = FULL_EVALUATION_RETENTION + 2; // 22 evaluations
    for (let i = 1; i <= totalRuns; i += 1) {
      const evalId = `eval_run_${String(i).padStart(2, '0')}`;
      const ts = `2026-12-11T12:${String(i).padStart(2, '0')}:00.000Z`;
      await repos.evaluations.saveEvaluation(
        makeEvaluationResult(controlId, evalId, ts, [`fk_${i}`]),
        [makeJiraEvidence(`KAN-${i}`)]
      );
    }

    const latest = await repos.evaluations.getLatest(controlId);
    const prev = await repos.evaluations.getPrevious(controlId, latest!.id);
    assert.equal(latest?.id, 'eval_run_22');
    assert.equal(prev?.id, 'eval_run_21');

    // Run 03 is the 20th newest -> still stored in full with evidence
    const twentieth = await repos.evaluations.getById(controlId, 'eval_run_03');
    assert.ok(twentieth);
    assert.equal((await repos.evaluations.getEvidence('eval_run_03')).length, 1);

    // Run 01 & Run 02 are beyond the 20-eval retention window -> compacted, evidence deleted
    const oldestStored = await repos.evaluations.getStoredById(controlId, 'eval_run_01');
    assert.ok(oldestStored);
    assert.equal(isCompactedEvaluation(oldestStored), true);
    if (isCompactedEvaluation(oldestStored)) {
      assert.deepEqual(oldestStored.findingKeys, ['fk_1']);
    }
    assert.equal(await repos.evaluations.getById(controlId, 'eval_run_01'), null);
    assert.deepEqual(await repos.evaluations.getEvidence('eval_run_01'), []);
  });

  test(`[${backendName}] Ledger, Triage, Exception, Pack & Job concurrency locks behave identically`, async () => {
    const store = createStore();
    const repos = createRepositories(store, 'site-ops-01');

    // Ledger repository
    await repos.ledger.upsertMany('prs-main', [
      { recordId: 'PR-101', record: makeJiraEvidence('KAN-1') },
      { recordId: 'PR-102', record: makeJiraEvidence('KAN-2') },
    ]);
    assert.equal((await repos.ledger.listAll()).length, 2);
    await repos.ledger.delete('prs-main', 'PR-101');
    assert.equal((await repos.ledger.listByLedger('prs-main')).length, 1);
    assert.equal(await repos.ledger.deleteLedger('prs-main'), 1);
    assert.deepEqual(await repos.ledger.listLedgerIds(), []);

    // Triage repository
    const decision: TriageDecision = {
      findingKey: 'fk_abc',
      decision: 'accept_risk',
      reason: 'Scheduled for next sprint',
      expiresAt: '2026-12-31',
      owner: 'sec-lead',
      recordHash: 'hash_1',
      decidedBy: 'sec-lead',
      decidedAt: '2026-12-11T10:00:00.000Z',
      evaluationId: 'eval_1',
    };
    await repos.triage.save('ctl_1', decision);
    const map = await repos.triage.listMap('ctl_1');
    assert.equal(map.fk_abc?.decision, 'accept_risk');

    // Exception repository
    const ex1: ExceptionRecord = {
      id: 'EXC-01',
      controlId: 'ctl_1',
      scope: { repository: 'identity-service', recordIds: ['PR-104'] },
      reason: 'Emergency SSO fix',
      requester: 'dev1',
      approver: 'sec-lead',
      owner: 'eng-mgr',
      createdAt: '2026-12-01T00:00:00.000Z',
      expiresAt: '2026-12-25T00:00:00.000Z',
      status: 'active',
    };
    await repos.exceptions.save(ex1);
    assert.equal((await repos.exceptions.list('ctl_1')).length, 1);
    assert.equal((await repos.exceptions.list('ctl_other')).length, 0);

    // Pack manifest repository
    await repos.packs.saveManifest({
      packId: 'identity-security-v1',
      packVersion: '1.0.0',
      projectKey: 'KAN',
      jiraIssueKeys: ['KAN-10', 'KAN-11'],
      confluencePageIds: ['1179650'],
      ledgerIds: ['pack-prs'],
      controlIds: ['ctl_c1', 'ctl_c2'],
      exceptionIds: ['EXC-09'],
      installedAt: '2026-12-11T10:00:00.000Z',
      installedBy: 'judge-1',
      verified: true,
    });
    const pack = await repos.packs.getManifest('identity-security-v1');
    assert.equal(pack?.verified, true);
    assert.deepEqual(pack?.jiraIssueKeys, ['KAN-10', 'KAN-11']);

    // Job lock prevents duplicate concurrent runs until released or expired
    const lock1 = await repos.jobs.acquireControlLock(
      'ctl_1',
      'job_1',
      '2026-12-11T10:00:00.000Z',
      60_000
    );
    assert.equal(lock1.acquired, true);

    const lock2 = await repos.jobs.acquireControlLock(
      'ctl_1',
      'job_2',
      '2026-12-11T10:00:30.000Z',
      60_000
    );
    assert.equal(lock2.acquired, false);
    assert.equal(lock2.activeLock.jobId, 'job_1');

    // Once expired, job_2 can acquire the lock
    const lock3 = await repos.jobs.acquireControlLock(
      'ctl_1',
      'job_2',
      '2026-12-11T10:02:00.000Z',
      60_000
    );
    assert.equal(lock3.acquired, true);
    await repos.jobs.releaseControlLock('ctl_1', 'job_2');
    assert.equal(await repos.jobs.getControlLock('ctl_1'), null);

    // Job cancel request flag
    await repos.jobs.save({
      jobId: 'job_2',
      kind: 'evaluation',
      status: 'running',
      actor: 'user-1',
      controlId: 'ctl_1',
      pagesRead: 1,
      recordsCollected: 50,
      truncated: false,
      cancelRequested: false,
      createdAt: '2026-12-11T10:02:00.000Z',
      updatedAt: '2026-12-11T10:02:00.000Z',
    });
    const cancelled = await repos.jobs.requestCancel('job_2', '2026-12-11T10:02:05.000Z');
    assert.equal(cancelled?.cancelRequested, true);
  });

  test(`[${backendName}] IdempotencyService prevents duplicate writes and retries failed items safely`, async () => {
    const store = createStore();
    const repos = createRepositories(store, 'site-idem-01');
    const services = createCoreServices(repos, () => '2026-12-11T14:00:00.000Z');

    let writeExecutions = 0;
    const req = {
      controlId: 'ctl_c1',
      evaluationId: 'eval_100',
      actionType: 'jira_issue' as const,
      targetScope: 'rule:r_owner',
      actor: 'sec-manager',
      system: 'jira' as const,
    };

    // First attempt fails with a leaky error message -> must be redacted and saved as 'failed'
    const firstAttempt = await services.idempotency.execute(req, async () => {
      writeExecutions += 1;
      throw new Error('Authorization: Bearer secret_token_xyz123456789 rejected (403)');
    });
    assert.equal(writeExecutions, 1);
    assert.equal(firstAttempt.reused, false);
    assert.equal(firstAttempt.record.status, 'failed');
    assert.ok(!firstAttempt.record.error?.includes('secret_token_xyz'));
    assert.ok(firstAttempt.record.error?.includes('[REDACTED]'));

    // Retry after fixing permission -> executes and succeeds
    const retryAttempt = await services.idempotency.execute(req, async () => {
      writeExecutions += 1;
      return {
        targetId: 'KAN-55',
        targetUrl: 'https://mohanonnly.atlassian.net/browse/KAN-55',
      };
    });
    assert.equal(writeExecutions, 2);
    assert.equal(retryAttempt.reused, false);
    assert.equal(retryAttempt.record.status, 'created');
    assert.equal(retryAttempt.record.targetId, 'KAN-55');

    // Duplicate click -> returns existing record without executing external write again
    const duplicateClick = await services.idempotency.execute(req, async () => {
      writeExecutions += 1;
      return { targetId: 'KAN-999' };
    });
    assert.equal(writeExecutions, 2, 'Duplicate click must NOT call external executor');
    assert.equal(duplicateClick.reused, true);
    assert.equal(duplicateClick.record.targetId, 'KAN-55');

    // Both failure and creation are audited
    const auditEvents = await services.audit.list({ controlId: 'ctl_c1' });
    assert.deepEqual(
      auditEvents.map((e) => e.type),
      ['remediation_created', 'action_failed']
    );
  });

  test(`[${backendName}] AuditService orders across months newest-first and exports JSON`, async () => {
    const store = createStore();
    const repos = createRepositories(store, 'site-aud-01');
    const services = createCoreServices(repos, () => '2026-12-11T15:00:00.000Z');

    await services.audit.record({
      actor: 'alice',
      type: 'evaluation_completed',
      controlId: 'ctl_1',
      at: '2026-11-28T08:00:00.000Z',
    });
    await services.audit.record({
      actor: 'bob',
      type: 'finding_triaged',
      controlId: 'ctl_1',
      at: '2026-12-02T09:00:00.000Z',
    });
    await services.audit.record({
      actor: 'carol',
      type: 'recheck_completed',
      controlId: 'ctl_2',
      at: '2026-12-10T10:00:00.000Z',
    });

    const all = await services.audit.list();
    assert.deepEqual(
      all.map((e) => e.actor),
      ['carol', 'bob', 'alice']
    );

    const filtered = await services.audit.list({ controlId: 'ctl_1', type: 'finding_triaged' });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]?.actor, 'bob');

    const exported = JSON.parse(await services.audit.exportJson({ controlId: 'ctl_1' })) as {
      siteId: string;
      count: number;
      events: unknown[];
    };
    assert.equal(exported.siteId, 'site-aud-01');
    assert.equal(exported.count, 2);
  });
}

// Execute full parity suite on BOTH backends
registerBackendParityTests('InMemoryKvStore', () => new InMemoryKvStore());
registerBackendParityTests('ForgeKvStore', () =>
  createForgeKvStore(createSimulatedForgeKvs())
);

// ============================================================================
// 3. Key Validation, Value-Size Guard & Fail-Closed Storage Error Tests
// ============================================================================

test('StorageKeys and KvStore enforce tenant prefix, key charset, 220 KiB limit, and fail-closed backend errors', async () => {
  const mem = new InMemoryKvStore();

  // Global key without ct:{siteId}: prefix is rejected
  await assert.rejects(
    () => mem.set('global:settings', { ok: true }),
    (err: unknown) => err instanceof StorageError && err.code === 'invalid_key'
  );

  // Disallowed characters in key segments are rejected
  assert.throws(
    () => StorageKeys.control('site/../../evil', 'ctl_1'),
    (err: unknown) => err instanceof StorageError && err.code === 'invalid_key'
  );

  // Oversized payload (> 220 KiB) fails loudly before hitting Forge's 240 KiB cap
  const hugePayload = { data: 'a'.repeat(FORGE_KVS_SAFE_VALUE_BYTES + 1024) };
  await assert.rejects(
    () => mem.set(StorageKeys.control('site-1', 'ctl_big'), hugePayload),
    (err: unknown) => err instanceof StorageError && err.code === 'value_too_large'
  );

  // Underlying Forge KVS failure wraps cleanly into fail-closed StorageError('backend_error')
  const brokenForgeStore = createForgeKvStore({
    async get() {
      throw new Error('KVS outage');
    },
    async set() {
      throw new Error('KVS write outage');
    },
    async delete() {
      throw new Error('KVS delete outage');
    },
  });

  await assert.rejects(
    () => brokenForgeStore.get(StorageKeys.control('site-1', 'ctl_1')),
    (err: unknown) => err instanceof StorageError && err.code === 'backend_error'
  );
  await assert.rejects(
    () => brokenForgeStore.set(StorageKeys.control('site-1', 'ctl_1'), { ok: true }),
    (err: unknown) => err instanceof StorageError && err.code === 'backend_error'
  );
});