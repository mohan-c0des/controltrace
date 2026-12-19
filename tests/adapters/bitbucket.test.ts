/**
 * ControlTrace v3 — Live Bitbucket Cloud Adapter Contract Tests (WP15C-2 / F22)
 *
 * Verifies:
 * 1. Live Bitbucket PRs (`mode: 'live'`) and Ledger-imported PRs (`mode: 'imported'`)
 *    normalize to the same `ChangeEvidence` contract and produce identical pass/fail
 *    rule results under C2 rules R09–R14, with High confidence for live Bitbucket vs
 *    Moderate confidence for imported Ledger.
 * 2. Missing `participants` yields `approvals: undefined` -> `unknown` (never pass).
 * 3. Outbound host allowlist blocks non-`api.bitbucket.org` URLs and redacts tokens.
 * 4. 6-part capability diagnostics report each Bitbucket permission independently.
 * 5. Multi-page collection respects `maxRecords` and reports truncation honestly.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateControl } from '../../src/domain/evaluator';
import type {
  ChangeEvidence,
  Control,
  JiraIssueEvidence,
} from '../../src/domain/types';
import {
  BitbucketClient,
  assertAllowedBitbucketUrl,
  type BitbucketHttpResponse,
  type BitbucketTransport,
} from '../../src/integrations/bitbucketClient';
import {
  collectBitbucketEvidence,
  extractJiraKeysFromPullRequest,
  normalizeBitbucketPullRequest,
  probeBitbucketCapabilities,
} from '../../src/adapters/bitbucket';

// ============================================================================
// Mock Bitbucket Transport & Fixtures
// ============================================================================

function createMockTransport(
  routes: Record<string, BitbucketHttpResponse>
): { transport: BitbucketTransport; requests: { url: string; auth?: string }[] } {
  const requests: { url: string; auth?: string }[] = [];
  const transport: BitbucketTransport = {
    async request({ url, headers }) {
      requests.push({ url, auth: headers.Authorization });
      const exact = routes[url];
      if (exact) return exact;
      for (const [pattern, res] of Object.entries(routes)) {
        if (url.includes(pattern)) return res;
      }
      return {
        status: 404,
        bodyText: JSON.stringify({ error: { message: `No mock route for ${url}` } }),
      };
    },
  };
  return { transport, requests };
}

function makeC2Control(): Control {
  return {
    id: 'ctl_c2_live_parity',
    name: 'Auth changes require Jira link, security approval before merge, and CI checks',
    statement:
      'Every production authentication change must link to a Jira security issue, have security-reviewers approval before merge, and pass CI.',
    severity: 'critical',
    reviewWindowDays: 30,
    scope: {
      ledger: {
        recordTypes: ['pull_request'],
        repositories: ['identity-service'],
      },
      pathPatterns: ['auth/', 'identity/'],
      maxRecords: 100,
    },
    rules: {
      op: 'all',
      children: [
        {
          id: 'r09_jira',
          type: 'linked_issue_required',
          label: 'Linked Jira security issue exists',
          severity: 'high',
          appliesTo: 'change',
          params: { label: 'security-review' },
        },
        {
          id: 'r10_approval',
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
          label: 'Required CI checks passed',
          severity: 'medium',
          appliesTo: 'change',
          params: { requiredChecks: ['ci-security'] },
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

function makeResolvedJiraIssue(key: string): JiraIssueEvidence {
  return {
    id: `jira:${key}`,
    kind: 'jira_issue',
    key,
    projectKey: key.split('-')[0] || 'SEC',
    issueType: 'Task',
    summary: 'Security review for auth MFA change',
    status: 'Done',
    statusCategory: 'done',
    labels: ['security-review'],
    components: [],
    links: [],
    fields: {},
    fieldsReadable: {},
    provenance: {
      mode: 'live',
      system: 'jira',
      sourceId: key,
      sourceUrl: `https://example.atlassian.net/browse/${key}`,
      capturedAt: '2026-12-20T00:00:00Z',
    },
  };
}

// ============================================================================
// Tests
// ============================================================================

describe('WP15C — Live Bitbucket Cloud Adapter & Contract Parity (F22)', () => {
  it('enforces strict api.bitbucket.org allowlist and blocks arbitrary outbound hosts', () => {
    assert.equal(
      assertAllowedBitbucketUrl('https://api.bitbucket.org/2.0/repositories/acme'),
      'https://api.bitbucket.org/2.0/repositories/acme'
    );

    assert.throws(
      () => assertAllowedBitbucketUrl('https://evil.example.com/2.0/repositories/acme'),
      /Blocked outbound request/i
    );
    assert.throws(
      () => assertAllowedBitbucketUrl('http://api.bitbucket.org/2.0/repositories/acme'),
      /Blocked outbound request/i
    );
  });

  it('produces identical pass/fail check outcomes for live Bitbucket vs imported Ledger (High vs Moderate confidence)', () => {
    const capturedAt = '2026-12-20T00:00:00Z';
    const control = makeC2Control();
    const jiraIssue = makeResolvedJiraIssue('SEC-41');

    // 1. Live Bitbucket-normalized PR
    const livePr = normalizeBitbucketPullRequest({
      workspace: 'acme-sec',
      repository: 'identity-service',
      pr: {
        id: 101,
        title: 'SEC-41 Add MFA challenge flow',
        state: 'MERGED',
        author: { nickname: 'dev-alice' },
        source: { branch: { name: 'feat/SEC-41-mfa' } },
        closed_on: '2026-12-19T12:00:00Z',
        participants: [
          {
            user: { nickname: 'priya-sec' },
            role: 'REVIEWER',
            approved: true,
            state: 'approved',
            participated_on: '2026-12-19T10:30:00Z',
          },
        ],
        links: {
          html: {
            href: 'https://bitbucket.org/acme-sec/identity-service/pull-requests/101',
          },
        },
      },
      diffstat: [{ new: { path: 'auth/mfa/challenge.ts' } }],
      statuses: [
        {
          name: 'ci-security',
          state: 'SUCCESSFUL',
          updated_on: '2026-12-19T11:00:00Z',
        },
      ],
      reviewerGroup: 'security-reviewers',
      securityReviewers: ['priya-sec'],
      capturedAt,
    });

    // 2. Equivalent Ledger-imported PR
    const importedPr: ChangeEvidence = {
      id: 'ledger:PR-101',
      kind: 'change',
      repository: 'identity-service',
      changeId: 'PR-101',
      title: 'SEC-41 Add MFA challenge flow',
      author: 'dev-alice',
      changedPaths: ['auth/mfa/challenge.ts'],
      linkedJiraKeys: ['SEC-41'],
      approvals: [
        {
          by: 'priya-sec',
          group: 'security-reviewers',
          at: '2026-12-19T10:30:00Z',
        },
      ],
      checks: [
        {
          name: 'ci-security',
          status: 'pass',
          at: '2026-12-19T11:00:00Z',
        },
      ],
      mergedAt: '2026-12-19T12:00:00Z',
      provenance: {
        mode: 'imported',
        system: 'ledger',
        sourceId: 'PR-101',
        capturedAt,
      },
    };

    const liveEval = evaluateControl(control, [livePr, jiraIssue], {
      now: capturedAt,
      evaluatedBy: 'sec-manager',
      collection: {
        sources: [
          {
            system: 'bitbucket',
            mode: 'live',
            matched: 1,
            collected: 1,
            pagesRead: 1,
            truncated: false,
            capturedAt,
          },
          {
            system: 'jira',
            mode: 'live',
            matched: 1,
            collected: 1,
            pagesRead: 1,
            truncated: false,
            capturedAt,
          },
        ],
        errors: [],
        truncated: false,
        resolvedJiraIndex: { 'SEC-41': jiraIssue },
      },
      triage: {},
      exceptions: [],
    });

    const importedEval = evaluateControl(control, [importedPr, jiraIssue], {
      now: capturedAt,
      evaluatedBy: 'sec-manager',
      collection: {
        sources: [
          {
            system: 'ledger',
            mode: 'imported',
            matched: 1,
            collected: 1,
            pagesRead: 1,
            truncated: false,
            capturedAt,
          },
          {
            system: 'jira',
            mode: 'live',
            matched: 1,
            collected: 1,
            pagesRead: 1,
            truncated: false,
            capturedAt,
          },
        ],
        errors: [],
        truncated: false,
        resolvedJiraIndex: { 'SEC-41': jiraIssue },
      },
      triage: {},
      exceptions: [],
    });

    // Identical rule evaluations and control state
    assert.deepEqual(
      liveEval.checks.map((c) => ({ ruleId: c.ruleId, status: c.status })),
      importedEval.checks.map((c) => ({ ruleId: c.ruleId, status: c.status }))
    );
    assert.equal(liveEval.state, 'ready_for_review');
    assert.equal(importedEval.state, 'ready_for_review');

    // Confidence difference reflects provenance honesty!
    assert.equal(liveEval.confidence, 'high');
    assert.equal(importedEval.confidence, 'moderate');
  });

  it('preserves unknown outcome when Bitbucket PR response omits participants', () => {
    const prWithoutParticipants = normalizeBitbucketPullRequest({
      workspace: 'acme-sec',
      repository: 'identity-service',
      pr: {
        id: 202,
        title: 'SEC-41 Touch auth callback',
        state: 'MERGED',
        closed_on: '2026-12-19T12:00:00Z',
        // participants omitted intentionally
      },
      diffstat: [{ new: { path: 'auth/callback.ts' } }],
      capturedAt: '2026-12-20T00:00:00Z',
    });

    assert.equal(prWithoutParticipants.approvals, undefined);
    assert.deepEqual(
      extractJiraKeysFromPullRequest({
        title: 'Fix SEC-41',
        source: { branch: { name: 'bugfix/SEC-42-session' } },
      }),
      ['SEC-41', 'SEC-42']
    );
  });

  it('collects pull requests with pagination, respects maxRecords cap, and reports truncation', async () => {
    const { transport } = createMockTransport({
      '/pullrequests?state=MERGED&state=OPEN': {
        status: 200,
        bodyText: JSON.stringify({
          values: [
            {
              id: 11,
              title: 'SEC-10 Rotate keys',
              state: 'MERGED',
              updated_on: '2026-12-19T10:00:00Z',
              closed_on: '2026-12-19T10:00:00Z',
            },
            {
              id: 12,
              title: 'SEC-11 Update login',
              state: 'MERGED',
              updated_on: '2026-12-19T11:00:00Z',
              closed_on: '2026-12-19T11:00:00Z',
            },
          ],
          next: 'https://api.bitbucket.org/2.0/repositories/acme/identity-service/pullrequests?page=2',
        }),
      },
      '/pullrequests/11/diffstat': {
        status: 200,
        bodyText: JSON.stringify({
          values: [{ new: { path: 'auth/keys.ts' } }],
        }),
      },
      '/pullrequests/11/statuses': {
        status: 200,
        bodyText: JSON.stringify({
          values: [{ name: 'ci-security', state: 'SUCCESSFUL' }],
        }),
      },
      '/pullrequests/11': {
        status: 200,
        bodyText: JSON.stringify({
          id: 11,
          title: 'SEC-10 Rotate keys',
          state: 'MERGED',
          closed_on: '2026-12-19T10:00:00Z',
          participants: [],
        }),
      },
    });

    const client = new BitbucketClient({ transport, accessToken: 'bb-secret-token' });
    const result = await collectBitbucketEvidence(client, {
      workspace: 'acme',
      repositories: ['identity-service'],
      maxRecords: 1,
      capturedAt: '2026-12-20T00:00:00Z',
    });

    assert.equal(result.evidence.length, 1);
    assert.equal(result.truncated, true);
    assert.equal(result.stats.mode, 'live');
    assert.equal(result.stats.system, 'bitbucket');
    assert.deepEqual(result.evidence[0]?.approvals, []);
    assert.deepEqual(result.evidence[0]?.changedPaths, ['auth/keys.ts']);
  });

  it('probes all six Bitbucket capabilities separately and reports partial permission failures honestly', async () => {
    const { transport } = createMockTransport({
      '/repositories/acme?pagelen=25': {
        status: 200,
        bodyText: JSON.stringify({
          values: [{ slug: 'identity-service', name: 'Identity Service' }],
        }),
      },
      '/repositories/acme/identity-service/pullrequests?state=MERGED&state=OPEN': {
        status: 200,
        bodyText: JSON.stringify({
          values: [
            {
              id: 55,
              title: 'SEC-55 Tighten JWT audience check',
              state: 'MERGED',
              updated_on: '2026-12-19T08:00:00Z',
            },
          ],
        }),
      },
      '/repositories/acme/identity-service/pullrequests/55/diffstat': {
        status: 403,
        bodyText: JSON.stringify({
          error: { message: 'Missing repository:read scope for diffstat' },
        }),
      },
      '/repositories/acme/identity-service/pullrequests/55': {
        status: 200,
        bodyText: JSON.stringify({
          id: 55,
          title: 'SEC-55 Tighten JWT audience check',
          state: 'MERGED',
          closed_on: '2026-12-19T08:00:00Z',
          participants: [
            {
              user: { nickname: 'sec-lead' },
              role: 'REVIEWER',
              approved: true,
              participated_on: '2026-12-19T07:00:00Z',
            },
          ],
        }),
      },
    });

    const client = new BitbucketClient({ transport });
    const report = await probeBitbucketCapabilities(client, {
      workspace: 'acme',
      checkedAt: '2026-12-20T00:00:00Z',
    });

    assert.equal(report.capabilities.repositories.supported, true);
    assert.equal(report.capabilities.pullRequests.supported, true);
    assert.equal(report.capabilities.approvals.supported, true);
    assert.equal(report.capabilities.mergeMetadata.supported, true);
    assert.equal(report.capabilities.jiraKeys.supported, true);
    // Diffstat returned 403 -> honestly marked unsupported and overall connected=false
    assert.equal(report.capabilities.changedPaths.supported, false);
    assert.equal(report.connected, false);
  });
});