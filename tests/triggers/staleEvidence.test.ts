/**
 * ControlTrace v3 — Unit Tests for Live Stale-Evidence Trigger (WP13B / F18)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type {
  ChangeEvidence,
  Control,
  EvaluationResult,
  Evidence,
} from '../../src/domain/types';
import type { KvStore } from '../../src/storage/keys';
import { createRepositories } from '../../src/storage/repo';
import {
  createStaleEvidenceHandler,
  extractCloudIdFromTrigger,
  extractJiraTriggerSignal,
} from '../../src/triggers/staleEvidence';

// ============================================================================
// Deterministic In-Memory KvStore & Fixture Builders
// ============================================================================

class TestKvStore implements KvStore {
  private readonly map = new Map<string, string>();

  public async get<T = unknown>(key: string): Promise<T | undefined> {
    const raw = this.map.get(key);
    if (raw === undefined) return undefined;
    return JSON.parse(raw) as T;
  }

  public async set(key: string, value: unknown): Promise<void> {
    this.map.set(key, JSON.stringify(value));
  }

  public async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

function makeJiraControl(
  id: string,
  projects: string[],
  includeLinkRule = false
): Control {
  return {
    id,
    name: `Control ${id}`,
    statement: 'Every critical security issue must have an owner.',
    severity: 'high',
    reviewWindowDays: 30,
    scope: {
      jira: { projects },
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
        ...(includeLinkRule
          ? [
              {
                id: 'r_link',
                type: 'link_required' as const,
                label: 'Has a remediation link',
                severity: 'medium' as const,
                appliesTo: 'jira_issue' as const,
                params: { linkType: 'Relates', direction: 'any', min: 1 },
              },
            ]
          : []),
      ],
    },
    exceptionPolicy: {
      allowExceptions: true,
      requireDistinctApprover: true,
      maxDurationDays: 30,
      expiringSoonDays: 14,
    },
    allowEmptyPopulation: false,
    createdAt: '2026-12-18T00:00:00Z',
    updatedAt: '2026-12-18T00:00:00Z',
    version: 1,
  };
}

function makeCrossSystemChangeControl(id: string): Control {
  return {
    id,
    name: 'Auth Changes Control',
    statement: 'Every auth change must link to a Jira issue.',
    severity: 'critical',
    reviewWindowDays: 30,
    scope: {
      ledger: { recordTypes: ['pull_request'] },
      pathPatterns: ['auth/'],
      maxRecords: 200,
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
    exceptionPolicy: {
      allowExceptions: true,
      requireDistinctApprover: true,
      maxDurationDays: 30,
      expiringSoonDays: 14,
    },
    allowEmptyPopulation: false,
    createdAt: '2026-12-18T00:00:00Z',
    updatedAt: '2026-12-18T00:00:00Z',
    version: 1,
  };
}

function makeEvaluation(
  controlId: string,
  evalId: string,
  recordId: string
): EvaluationResult {
  return {
    id: evalId,
    controlId,
    controlVersion: 1,
    evaluatedAt: '2026-12-18T12:00:00Z',
    evaluatedBy: 'user-1',
    state: 'degraded',
    confidence: 'high',
    confidenceReasons: ['All required evidence collected live.'],
    priority: 'high',
    priorityReasons: ['Worst active severity: high'],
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
          capturedAt: '2026-12-18T12:00:00Z',
        },
      ],
    },
    counts: { passed: 0, failed: 1, unknown: 0, notApplicable: 0 },
    recordRollups: [
      {
        recordId,
        kind: recordId.startsWith('jira:') ? 'jira_issue' : 'change',
        status: 'fail',
        provenance: {
          mode: recordId.startsWith('jira:') ? 'live' : 'imported',
          system: recordId.startsWith('jira:') ? 'jira' : 'ledger',
          sourceId: recordId.replace(/^[^:]+:/, ''),
          capturedAt: '2026-12-18T12:00:00Z',
        },
        checkCount: 1,
        failedCount: 1,
        unknownCount: 0,
        exceptedCount: 0,
      },
    ],
    checks: [
      {
        ruleId: 'r_owner',
        ruleType: 'owner_required',
        recordId,
        status: 'fail',
        severity: 'high',
        reason: 'Issue has no assignee.',
        refs: [
          {
            label: recordId,
            system: 'jira',
            sourceId: recordId.replace(/^[^:]+:/, ''),
          },
        ],
      },
    ],
    findings: [
      {
        key: `f_${controlId}_${recordId}`,
        ruleId: 'r_owner',
        ruleType: 'owner_required',
        recordId,
        severity: 'high',
        title: 'Missing owner',
        explanation: 'Issue has no assignee.',
        status: 'open',
        refs: [
          {
            label: recordId,
            system: 'jira',
            sourceId: recordId.replace(/^[^:]+:/, ''),
          },
        ],
        humanReviewRequired: true,
      },
    ],
    actions: [],
    incompleteReasons: [],
  };
}

// ============================================================================
// Tests
// ============================================================================

describe('WP13B — Live Stale-Evidence Jira Trigger (F18)', () => {
  it('extracts cloudId from direct context or installContext ARI', () => {
    assert.equal(
      extractCloudIdFromTrigger({}, { cloudId: 'site-direct-1' }),
      'site-direct-1'
    );
    assert.equal(
      extractCloudIdFromTrigger(
        {},
        { installContext: 'ari:cloud:jira::site/site-ari-2' }
      ),
      'site-ari-2'
    );
    assert.equal(extractCloudIdFromTrigger({}, {}), null);
  });

  it('normalizes issue keys, project keys, and changed fields from Jira events', () => {
    const signal = extractJiraTriggerSignal({
      eventType: 'avi:jira:updated:issue',
      issue: {
        key: 'sec-42',
        fields: { project: { key: 'sec' } },
      },
      changelog: {
        items: [{ field: 'assignee' }, { field: 'duedate' }],
      },
    });

    assert.deepEqual(signal.issueKeys, ['SEC-42']);
    assert.deepEqual(signal.projectKeys, ['SEC']);
    assert.deepEqual(signal.changedFields, ['assignee', 'duedate']);
    assert.equal(signal.isIssueLinkEvent, false);
  });

  it('marks evaluated Jira-scoped controls stale on issue update and ignores unrelated or unevaluated controls', async () => {
    const kvStore = new TestKvStore();
    const siteId = 'site-alpha';
    const repos = createRepositories(kvStore, siteId);

    const secEvaled = makeJiraControl('ctl_sec_evaled', ['SEC']);
    const secUnevaled = makeJiraControl('ctl_sec_unevaled', ['SEC']);
    const otherProj = makeJiraControl('ctl_ops_evaled', ['OPS']);

    await repos.controls.save(secEvaled);
    await repos.controls.save(secUnevaled);
    await repos.controls.save(otherProj);

    await repos.evaluations.saveEvaluation(
      makeEvaluation('ctl_sec_evaled', 'eval_1', 'jira:SEC-3')
    );
    await repos.evaluations.saveEvaluation(
      makeEvaluation('ctl_ops_evaled', 'eval_2', 'jira:OPS-9')
    );

    const handleTrigger = createStaleEvidenceHandler({
      kvStore,
      now: () => '2026-12-19T05:00:00Z',
    });

    const result = await handleTrigger(
      {
        eventType: 'avi:jira:updated:issue',
        issue: {
          key: 'SEC-3',
          fields: { project: { key: 'SEC' } },
        },
        changelog: { items: [{ field: 'assignee' }] },
      },
      { installContext: `ari:cloud:jira::site/${siteId}` }
    );

    assert.equal(result.handled, true);
    assert.deepEqual(result.markedControlIds, ['ctl_sec_evaled']);
    assert.equal(result.skippedUnevaluatedCount, 1);

    const secMarker = await repos.jobs.getStaleMarker('ctl_sec_evaled');
    assert.ok(secMarker);
    assert.equal(secMarker.triggeredByIssueKey, 'SEC-3');
    assert.equal(secMarker.markedAt, '2026-12-19T05:00:00Z');
    assert.match(secMarker.reason, /SEC-3/);
    assert.match(secMarker.reason, /assignee/);

    assert.equal(await repos.jobs.getStaleMarker('ctl_sec_unevaled'), null);
    assert.equal(await repos.jobs.getStaleMarker('ctl_ops_evaled'), null);
  });

  it('marks cross-system C2 control stale when a Jira issue referenced in ChangeEvidence.linkedJiraKeys changes', async () => {
    const kvStore = new TestKvStore();
    const siteId = 'site-c2';
    const repos = createRepositories(kvStore, siteId);

    const c2 = makeCrossSystemChangeControl('ctl_c2_auth');
    await repos.controls.save(c2);

    const changeEv: ChangeEvidence = {
      id: 'ledger:PR-105',
      kind: 'change',
      repository: 'identity-service',
      changeId: 'PR-105',
      title: 'Harden password reset endpoint',
      changedPaths: ['auth/reset.ts'],
      linkedJiraKeys: ['SEC-41'],
      approvals: [],
      provenance: {
        mode: 'imported',
        system: 'ledger',
        sourceId: 'PR-105',
        capturedAt: '2026-12-18T11:00:00Z',
      },
    };
    const evidence: Evidence[] = [changeEv];

    await repos.evaluations.saveEvaluation(
      makeEvaluation('ctl_c2_auth', 'eval_c2_1', 'ledger:PR-105'),
      evidence
    );

    const handleTrigger = createStaleEvidenceHandler({
      kvStore,
      now: () => '2026-12-19T05:10:00Z',
    });

    const result = await handleTrigger(
      {
        eventType: 'avi:jira:updated:issue',
        issue: {
          key: 'SEC-41',
          fields: { project: { key: 'SEC' } },
        },
      },
      { cloudId: siteId }
    );

    assert.equal(result.handled, true);
    assert.deepEqual(result.markedControlIds, ['ctl_c2_auth']);

    const marker = await repos.jobs.getStaleMarker('ctl_c2_auth');
    assert.ok(marker);
    assert.equal(marker.triggeredByIssueKey, 'SEC-41');
  });

  it('handles avi:jira:created:issuelink and deleted:issuelink with numeric IDs or issue keys', async () => {
    const kvStore = new TestKvStore();
    const siteId = 'site-links';
    const repos = createRepositories(kvStore, siteId);

    const c1 = makeJiraControl('ctl_c1_links', ['SEC'], true);
    await repos.controls.save(c1);
    await repos.evaluations.saveEvaluation(
      makeEvaluation('ctl_c1_links', 'eval_link_1', 'jira:SEC-5')
    );

    const handleTrigger = createStaleEvidenceHandler({
      kvStore,
      now: () => '2026-12-19T05:20:00Z',
    });

    // Case A: Jira Cloud sends only numeric sourceIssueId/destinationIssueId
    const resNumeric = await handleTrigger(
      {
        eventType: 'avi:jira:created:issuelink',
        issueLink: {
          id: '10099',
          sourceIssueId: '10005',
          destinationIssueId: '10006',
          issueLinkType: { name: 'Relates' },
        },
      },
      { cloudId: siteId }
    );

    assert.equal(resNumeric.handled, true);
    assert.deepEqual(resNumeric.markedControlIds, ['ctl_c1_links']);
    const markerA = await repos.jobs.getStaleMarker('ctl_c1_links');
    assert.ok(markerA);
    assert.match(markerA.reason, /issue link \(Relates\) created/i);

    await repos.jobs.clearStaleMarker('ctl_c1_links');

    // Case B: Enriched deleted:issuelink event with inward/outward issue keys
    const resDeleted = await handleTrigger(
      {
        eventType: 'avi:jira:deleted:issuelink',
        issueLink: {
          inwardIssue: { key: 'SEC-5' },
          outwardIssue: { key: 'SEC-99' },
          issueLinkType: { name: 'Relates' },
        },
      },
      { cloudId: siteId }
    );

    assert.equal(resDeleted.handled, true);
    assert.deepEqual(resDeleted.markedControlIds, ['ctl_c1_links']);
    const markerB = await repos.jobs.getStaleMarker('ctl_c1_links');
    assert.ok(markerB);
    assert.equal(markerB.triggeredByIssueKey, 'SEC-5');
    assert.match(markerB.reason, /deleted involving SEC-5, SEC-99/i);
  });

  it('fails closed when cloudId is absent and isolates tenants strictly', async () => {
    const kvStore = new TestKvStore();
    const reposA = createRepositories(kvStore, 'site-a');
    const reposB = createRepositories(kvStore, 'site-b');

    await reposA.controls.save(makeJiraControl('ctl_shared_id', ['SEC']));
    await reposA.evaluations.saveEvaluation(
      makeEvaluation('ctl_shared_id', 'eval_a', 'jira:SEC-1')
    );
    await reposB.controls.save(makeJiraControl('ctl_shared_id', ['SEC']));
    await reposB.evaluations.saveEvaluation(
      makeEvaluation('ctl_shared_id', 'eval_b', 'jira:SEC-1')
    );

    const handleTrigger = createStaleEvidenceHandler({
      kvStore,
      now: () => '2026-12-19T05:30:00Z',
    });

    // Missing cloudId fails closed
    const missingTenantRes = await handleTrigger(
      { eventType: 'avi:jira:updated:issue', issue: { key: 'SEC-1' } },
      {}
    );
    assert.equal(missingTenantRes.handled, false);
    assert.deepEqual(missingTenantRes.markedControlIds, []);
    assert.equal(await reposA.jobs.getStaleMarker('ctl_shared_id'), null);
    assert.equal(await reposB.jobs.getStaleMarker('ctl_shared_id'), null);

    // Event on site-a marks only site-a, never site-b
    const tenantARes = await handleTrigger(
      { eventType: 'avi:jira:updated:issue', issue: { key: 'SEC-1' } },
      { cloudId: 'site-a' }
    );
    assert.equal(tenantARes.handled, true);
    assert.deepEqual(tenantARes.markedControlIds, ['ctl_shared_id']);
    assert.ok(await reposA.jobs.getStaleMarker('ctl_shared_id'));
    assert.equal(await reposB.jobs.getStaleMarker('ctl_shared_id'), null);
  });
});