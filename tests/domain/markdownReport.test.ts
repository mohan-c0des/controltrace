import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdownEvidenceReport } from '../../src/domain/markdownReport';
import type { Control, EvaluationResult, Evidence } from '../../src/domain/types';

test('renderMarkdownEvidenceReport includes disclaimer, state, confidence, findings, and provenance', () => {
  const control: Control = {
    id: 'ctl_md_01',
    name: 'Critical Security Ownership',
    statement: 'Every critical security issue must have an assignee.',
    owner: 'sec-lead',
    severity: 'high',
    reviewWindowDays: 30,
    scope: {
      jira: { projects: ['SEC'] },
      maxRecords: 200,
    },
    rules: {
      op: 'all',
      children: [
        {
          id: 'r_owner',
          type: 'owner_required',
          label: 'Issue has an owner',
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
    createdAt: '2026-12-18T00:00:00Z',
    updatedAt: '2026-12-18T00:00:00Z',
    version: 1,
  };

  const evidence: Evidence[] = [
    {
      id: 'jira:SEC-9',
      kind: 'jira_issue',
      key: 'SEC-9',
      projectKey: 'SEC',
      issueType: 'Bug',
      summary: 'Rotate leaked token',
      status: 'Open',
      statusCategory: 'todo',
      labels: [],
      components: [],
      links: [],
      fields: {},
      fieldsReadable: { assignee: true },
      provenance: {
        mode: 'live',
        system: 'jira',
        sourceId: 'SEC-9',
        sourceUrl: 'https://example.atlassian.net/browse/SEC-9',
        capturedAt: '2026-12-18T12:00:00Z',
      },
    },
  ];

  const evaluation: EvaluationResult = {
    id: 'eval_1',
    controlId: control.id,
    controlVersion: 1,
    evaluatedAt: '2026-12-18T12:00:00Z',
    evaluatedBy: 'Mohan',
    state: 'degraded',
    confidence: 'high',
    confidenceReasons: ['All evidence read live from Jira with zero unknown checks.'],
    priority: 'high',
    priorityReasons: ['Worst active failed severity: high'],
    scopeSummary: {
      matched: 1,
      evaluated: 1,
      omitted: 0,
      truncated: false,
      sources: [
        { system: 'jira', mode: 'live', count: 1, capturedAt: '2026-12-18T12:00:00Z' },
      ],
      permissionNote: 'Evaluated as Mohan. Issues you cannot view are not included.',
    },
    counts: { passed: 0, failed: 1, unknown: 0, notApplicable: 0 },
    checks: [
      {
        ruleId: 'r_owner',
        ruleType: 'owner_required',
        recordId: 'jira:SEC-9',
        status: 'fail',
        severity: 'high',
        reason: 'Field assignee is empty.',
        refs: [
          {
            label: 'SEC-9',
            url: 'https://example.atlassian.net/browse/SEC-9',
            system: 'jira',
            sourceId: 'SEC-9',
          },
        ],
      },
    ],
    findings: [
      {
        key: 'f_sec9_owner',
        ruleId: 'r_owner',
        ruleType: 'owner_required',
        recordId: 'jira:SEC-9',
        severity: 'high',
        title: 'Issue has an owner failed on SEC-9',
        explanation: 'Field assignee is empty.',
        status: 'open',
        refs: [
          {
            label: 'SEC-9',
            url: 'https://example.atlassian.net/browse/SEC-9',
            system: 'jira',
            sourceId: 'SEC-9',
          },
        ],
        humanReviewRequired: true,
      },
    ],
    actions: [],
    incompleteReasons: [],
    recordRollups: [],
  };

  const report = renderMarkdownEvidenceReport({
    control,
    evaluation,
    evidence,
    triage: {},
    exceptions: [],
    generatedAt: '2026-12-18T12:05:00Z',
  });

  assert.equal(report.filename, 'controltrace-evidence-critical-security-ownership-2026-12-18.md');
  assert.match(report.markdown, /not a certification/i);
  assert.match(report.markdown, /Degraded/);
  assert.match(report.markdown, /High/);
  assert.match(report.markdown, /\[SEC-9\]\(https:\/\/example\.atlassian\.net\/browse\/SEC-9\)/);
  assert.match(report.markdown, /`live`/);
});