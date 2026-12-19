/**
 * ControlTrace v3 — Unit Tests for Scheduled Drift Detection (WP15A / F21)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type {
  ConfluencePageEvidence,
  Control,
  Evidence,
} from '../../src/domain/types';
import type { KvStore } from '../../src/storage/keys';
import { createRepositories } from '../../src/storage/repo';
import {
  createScheduledDriftHandler,
  SCHEDULED_DRIFT_ACTOR,
} from '../../src/triggers/scheduledDrift';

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

function makePolicyControl(
  id: string,
  opts: {
    scheduledDriftEnabled?: boolean;
    driftTrackingIssueKey?: string;
  } = {}
): Control {
  return {
    id,
    name: `Policy Control ${id}`,
    statement: 'Every security policy page must have an owner label.',
    severity: 'high',
    reviewWindowDays: 30,
    scope: {
      confluence: { spaceKeys: ['SEC'] },
      maxRecords: 50,
    },
    rules: {
      op: 'all',
      children: [
        {
          id: 'r02_owner',
          type: 'owner_required',
          label: 'Policy has owner label',
          severity: 'high',
          appliesTo: 'confluence_page',
          params: { ownerField: 'ownerLabel' },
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
    scheduledDriftEnabled: opts.scheduledDriftEnabled,
    driftTrackingIssueKey: opts.driftTrackingIssueKey,
    createdAt: '2026-12-18T00:00:00Z',
    updatedAt: '2026-12-18T00:00:00Z',
    version: 1,
  };
}

function makePolicyPage(
  pageId: string,
  ownerLabel?: string
): ConfluencePageEvidence {
  return {
    id: `confluence:${pageId}`,
    kind: 'confluence_page',
    pageId,
    title: `Policy ${pageId}`,
    spaceKey: 'SEC',
    labels: ownerLabel ? [`owner:${ownerLabel}`] : [],
    ownerLabel,
    lastUpdatedAt: '2026-12-18T10:00:00Z',
    versionNumber: 1,
    provenance: {
      mode: 'live',
      system: 'confluence',
      sourceId: pageId,
      sourceUrl: `https://example.atlassian.net/wiki/spaces/SEC/pages/${pageId}`,
      capturedAt: '2026-12-19T00:00:00Z',
    },
  };
}

describe('WP15A — Scheduled Drift Detection Trigger (F21)', () => {
  it('fails closed when cloudId is missing from trigger context', async () => {
    const kvStore = new TestKvStore();
    const handler = createScheduledDriftHandler({ kvStore });
    const res = await handler({}, {});

    assert.equal(res.handled, false);
    assert.equal(res.evaluatedCount, 0);
    assert.match(res.reason ?? '', /cloudId/i);
  });

  it('skips controls that are not opted in and detects worsening drift on opted-in controls', async () => {
    const kvStore = new TestKvStore();
    const siteId = 'site-drift-1';
    const repos = createRepositories(kvStore, siteId);

    const monitored = makePolicyControl('ctl_monitored', {
      scheduledDriftEnabled: true,
      driftTrackingIssueKey: 'SEC-90',
    });
    const unmonitored = makePolicyControl('ctl_unmonitored', {
      scheduledDriftEnabled: false,
    });
    await repos.controls.save(monitored);
    await repos.controls.save(unmonitored);

    let currentPages: Evidence[] = [makePolicyPage('101', 'secops')];
    let tick = 0;
    const timestamps = [
      '2026-12-19T10:00:00Z',
      '2026-12-19T11:00:00Z',
      '2026-12-19T12:00:00Z',
      '2026-12-19T13:00:00Z',
      '2026-12-19T14:00:00Z',
    ];
    const postedComments: { issueKey: string; body: string }[] = [];

    const handler = createScheduledDriftHandler({
      kvStore,
      now: () => timestamps[Math.min(tick++, timestamps.length - 1)]!,
      confluenceCollector: async (_control, capturedAt) => ({
        evidence: currentPages,
        stats: {
          system: 'confluence',
          mode: 'live',
          matched: currentPages.length,
          collected: currentPages.length,
          pagesRead: 1,
          truncated: false,
          capturedAt,
        },
        errors: [],
        truncated: false,
      }),
      postTrackingComment: async (issueKey, body) => {
        postedComments.push({ issueKey, body });
      },
    });

    // Run 1: Baseline evaluation (ready_for_review) -> no drift event yet
    const run1 = await handler(
      {},
      { installContext: `ari:cloud:jira::site/${siteId}` }
    );
    assert.equal(run1.handled, true);
    assert.equal(run1.evaluatedCount, 1);
    assert.deepEqual(run1.driftedControlIds, []);
    assert.equal(run1.skippedControlCount, 1);
    assert.equal(await repos.evaluations.getLatest('ctl_unmonitored'), null);
    assert.equal(postedComments.length, 0);

    // Mutate evidence: remove owner label -> control degrades from ready_for_review to degraded
    currentPages = [makePolicyPage('101', undefined)];

    // Run 2: Scheduled trigger detects drift, writes audit event, notifies tracking issue
    const run2 = await handler({}, { cloudId: siteId });
    assert.equal(run2.handled, true);
    assert.equal(run2.evaluatedCount, 1);
    assert.deepEqual(run2.driftedControlIds, ['ctl_monitored']);
    assert.equal(postedComments.length, 1);
    assert.equal(postedComments[0]?.issueKey, 'SEC-90');
    assert.match(postedComments[0]?.body ?? '', /ready_for_review to degraded/i);

    const driftEvents = await repos.audit.list({
      controlId: 'ctl_monitored',
      type: 'drift_detected',
    });
    assert.equal(driftEvents.length, 1);
    assert.equal(driftEvents[0]?.actor, SCHEDULED_DRIFT_ACTOR);
  });

  it('prioritizes stale controls and enforces maxControlsPerRun cap', async () => {
    const kvStore = new TestKvStore();
    const siteId = 'site-drift-cap';
    const repos = createRepositories(kvStore, siteId);

    await repos.controls.save(
      makePolicyControl('ctl_a', { scheduledDriftEnabled: true })
    );
    await repos.controls.save(
      makePolicyControl('ctl_b', { scheduledDriftEnabled: true })
    );
    await repos.jobs.markStale({
      controlId: 'ctl_b',
      reason: 'In-scope issue changed',
      markedAt: '2026-12-19T09:00:00Z',
    });

    const handler = createScheduledDriftHandler({
      kvStore,
      maxControlsPerRun: 1,
      now: () => '2026-12-19T10:00:00Z',
      confluenceCollector: async (_control, capturedAt) => ({
        evidence: [makePolicyPage('201', 'secops')],
        stats: {
          system: 'confluence',
          mode: 'live',
          matched: 1,
          collected: 1,
          pagesRead: 1,
          truncated: false,
          capturedAt,
        },
        errors: [],
        truncated: false,
      }),
    });

    const res = await handler({}, { cloudId: siteId });
    assert.equal(res.handled, true);
    assert.equal(res.evaluatedCount, 1);
    assert.equal(res.outcomes[0]?.controlId, 'ctl_b');
    // Stale marker on ctl_b was cleared by the completed evaluation
    assert.equal(await repos.jobs.getStaleMarker('ctl_b'), null);
  });
});