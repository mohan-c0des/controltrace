/**
 * ControlTrace v3 — Declarative Identity & Security Sample Pack (WP11A)
 *
 * Pure data specification implementing Section 11 of the Master Build Plan v3.
 * Contains zero evaluator hooks or shortcuts: `PackInstallerService` processes
 * this manifest exclusively through the public Jira, Confluence, Ledger,
 * Control, Exception, and Evaluation services.
 *
 * Includes:
 * - C1: Critical security issues (10 Jira issues + 1 remediation anchor task)
 * - C2: Production authentication changes (5 Jira Security Review issues +
 *       8 Evidence Ledger PR records + 1 expired exception record)
 * - C3: Security policy ownership & freshness (3 Confluence policy pages)
 * - C4: Incident follow-through timing (3 Jira Incident issues + 1 postmortem task)
 * - Golden expectations verified after installation (Guard G2).
 */

import type { ControlState, Confidence } from '../domain/types';

export const PACK_ID_IDENTITY_SECURITY_V1 = 'identity-security-v1';
export const PACK_VERSION_V1 = '1.0.0';
export const PACK_LABEL_V1 = 'ct-pack-v1';
export const PACK_RETIRED_LABEL = 'ct-pack-retired';
export const PACK_LEDGER_ID_V1 = 'pack-identity-v1-prs';

export interface PackJiraIssueSpec {
  /** Deterministic slot identifier stored as label `ct-slot:<slot>` for idempotency. */
  slot: string;
  group: 'c1' | 'c2' | 'c4';
  summary: string;
  description: string;
  /** Logical priority level; installer adapts dynamically to project createmeta. */
  priorityName: 'Critical' | 'High' | 'Medium';
  /** Adds label `sev-critical` when true (supports team-managed projects without Critical priority). */
  isCritical: boolean;
  /** Assign issue to the acting user when true; leave unassigned when false. */
  assignToActor: boolean;
  /** Relative due date in days from install time (`+7`, `-5`, or `undefined` for no due date). */
  dueOffsetDays?: number;
  /** Transition issue to the workflow's Done status category after creation. */
  transitionToDone: boolean;
  /** Extra labels attached to the Jira issue. */
  labels: string[];
}

export interface PackJiraLinkSpec {
  fromSlot: string;
  toSlot: string;
}

export interface PackConfluencePageSpec {
  slot: string;
  title: string;
  labels: string[];
  bodyParagraphs: string[];
}

export interface PackLedgerChangeSpec {
  changeId: string;
  repository: string;
  title: string;
  author: string;
  changedPaths: string[];
  /** References a `PackJiraIssueSpec.slot` resolved to the real Jira key created during install. */
  linkedJiraSlots: string[];
  /** Relative hours before install time when merged. */
  mergedOffsetHoursAgo: number;
  /** Approval specification: `undefined` = absent, `[]` = explicitly zero approvals. */
  approvals?: {
    by: string;
    group?: string;
    /** Relative hours before install time (must be > mergedOffsetHoursAgo for pre-merge). */
    approvedOffsetHoursAgo?: number;
  }[];
  checks: { name: string; status: 'pass' | 'fail' | 'pending' }[];
  exceptionId?: string;
}

export interface PackGoldenExpectation {
  controlId: string;
  expectedState: ControlState;
  expectedConfidence: Confidence;
  expectedEvaluated: number;
  expectedPassed: number;
  expectedFailed: number;
  expectedUnknown: number;
  expectedNotApplicable?: number;
}

export interface DeclarativeSamplePackSpec {
  packId: string;
  packVersion: string;
  title: string;
  description: string;
  packLabel: string;
  ledgerId: string;
  jiraIssues: PackJiraIssueSpec[];
  jiraLinks: PackJiraLinkSpec[];
  confluencePages: PackConfluencePageSpec[];
  ledgerChanges: PackLedgerChangeSpec[];
  golden: {
    c1: PackGoldenExpectation;
    c2: PackGoldenExpectation;
    c3: PackGoldenExpectation;
    c4: PackGoldenExpectation;
  };
}

export const IDENTITY_SECURITY_PACK_V1: DeclarativeSamplePackSpec = {
  packId: PACK_ID_IDENTITY_SECURITY_V1,
  packVersion: PACK_VERSION_V1,
  title: 'Identity & Security Readiness Pack v1',
  description:
    'Creates real Jira issues, issue links, Confluence policy pages, Evidence Ledger PR records, and 4 controls (C1–C4) through the standard ControlTrace services.',
  packLabel: PACK_LABEL_V1,
  ledgerId: PACK_LEDGER_ID_V1,

  jiraIssues: [
    // ------------------------------------------------------------------------
    // C1 Anchor Remediation Task (excluded from C1 critical population)
    // ------------------------------------------------------------------------
    {
      slot: 'c1-remediation-tracker',
      group: 'c1',
      summary: 'Q4 Security Remediation Tracking Epic-Task',
      description:
        'Tracking remediation task linked to critical security findings to satisfy R03 link_required.',
      priorityName: 'Medium',
      isCritical: false,
      assignToActor: true,
      dueOffsetDays: 14,
      transitionToDone: false,
      labels: ['ct-remediation-anchor'],
    },

    // ------------------------------------------------------------------------
    // C1 Dataset (10 Jira issues matching Section 11.3)
    // ------------------------------------------------------------------------
    {
      slot: 'c1-01',
      group: 'c1',
      summary: 'Rotate leaked API key',
      description: 'Critical security issue: owned, due +7d, linked, resolved on time (expected PASS).',
      priorityName: 'Critical',
      isCritical: true,
      assignToActor: true,
      dueOffsetDays: 7,
      transitionToDone: true,
      labels: ['c1-scope'],
    },
    {
      slot: 'c1-02',
      group: 'c1',
      summary: 'Patch auth library vulnerability',
      description: 'Critical security issue: owned, due +7d, linked, open not yet due (expected PASS).',
      priorityName: 'Critical',
      isCritical: true,
      assignToActor: true,
      dueOffsetDays: 7,
      transitionToDone: false,
      labels: ['c1-scope'],
    },
    {
      slot: 'c1-03',
      group: 'c1',
      summary: 'Fix session fixation',
      description: 'Critical security issue: missing assignee, due +7d, linked (expected FAIL R02).',
      priorityName: 'Critical',
      isCritical: true,
      assignToActor: false,
      dueOffsetDays: 7,
      transitionToDone: false,
      labels: ['c1-scope'],
    },
    {
      slot: 'c1-04',
      group: 'c1',
      summary: 'Review SSO misconfiguration',
      description: 'Critical security issue: owned, missing due date, linked (expected FAIL R01/R05).',
      priorityName: 'Critical',
      isCritical: true,
      assignToActor: true,
      dueOffsetDays: undefined,
      transitionToDone: false,
      labels: ['c1-scope'],
    },
    {
      slot: 'c1-05',
      group: 'c1',
      summary: 'Close exposed storage bucket',
      description: 'Critical security issue: owned, due +7d, no remediation link (expected FAIL R03).',
      priorityName: 'Critical',
      isCritical: true,
      assignToActor: true,
      dueOffsetDays: 7,
      transitionToDone: false,
      labels: ['c1-scope'],
    },
    {
      slot: 'c1-06',
      group: 'c1',
      summary: 'Remove stale admin accounts',
      description: 'Critical security issue: owned, linked, due 5 days ago, still open (expected FAIL R05 overdue).',
      priorityName: 'Critical',
      isCritical: true,
      assignToActor: true,
      dueOffsetDays: -5,
      transitionToDone: false,
      labels: ['c1-scope'],
    },
    {
      slot: 'c1-07',
      group: 'c1',
      summary: 'Harden password reset',
      description: 'Critical security issue: owned, linked, due 5 days ago, resolved now (expected FAIL R05 done late).',
      priorityName: 'Critical',
      isCritical: true,
      assignToActor: true,
      dueOffsetDays: -5,
      transitionToDone: true,
      labels: ['c1-scope'],
    },
    {
      slot: 'c1-08',
      group: 'c1',
      summary: 'Upgrade TLS configuration',
      description: 'Critical security issue: no assignee, no link, due +7d (expected FAIL R02 & R03).',
      priorityName: 'Critical',
      isCritical: true,
      assignToActor: false,
      dueOffsetDays: 7,
      transitionToDone: false,
      labels: ['c1-scope'],
    },
    {
      slot: 'c1-09',
      group: 'c1',
      summary: 'Update onboarding docs',
      description: 'Non-critical item: excluded from C1 critical population.',
      priorityName: 'High',
      isCritical: false,
      assignToActor: true,
      dueOffsetDays: 14,
      transitionToDone: false,
      labels: ['c1-scope'],
    },
    {
      slot: 'c1-10',
      group: 'c1',
      summary: 'Tidy dashboards',
      description: 'Medium priority item without owner: excluded from C1 critical population.',
      priorityName: 'Medium',
      isCritical: false,
      assignToActor: false,
      dueOffsetDays: 14,
      transitionToDone: false,
      labels: ['c1-scope'],
    },

    // ------------------------------------------------------------------------
    // C2 Dataset: 5 Jira Security Review Issues (referenced by Ledger PRs)
    // ------------------------------------------------------------------------
    {
      slot: 'c2-sec-01',
      group: 'c2',
      summary: 'Security Review: MFA challenge flow',
      description: 'Jira security review ticket linked from PR-101.',
      priorityName: 'High',
      isCritical: false,
      assignToActor: true,
      dueOffsetDays: 10,
      transitionToDone: false,
      labels: ['security-review'],
    },
    {
      slot: 'c2-sec-02',
      group: 'c2',
      summary: 'Security Review: Session signing key rotation',
      description: 'Jira security review ticket linked from PR-102.',
      priorityName: 'High',
      isCritical: false,
      assignToActor: true,
      dueOffsetDays: 10,
      transitionToDone: false,
      labels: ['security-review'],
    },
    {
      slot: 'c2-sec-03',
      group: 'c2',
      summary: 'Security Review: OAuth callback validation',
      description: 'Jira security review ticket linked from PR-103.',
      priorityName: 'High',
      isCritical: false,
      assignToActor: true,
      dueOffsetDays: 10,
      transitionToDone: false,
      labels: ['security-review'],
    },
    {
      slot: 'c2-sec-04',
      group: 'c2',
      summary: 'Security Review: Emergency login bypass',
      description: 'Jira security review ticket linked from PR-104 (associated with expired exception EXC-PACK-09).',
      priorityName: 'High',
      isCritical: false,
      assignToActor: true,
      dueOffsetDays: 10,
      transitionToDone: false,
      labels: ['security-review'],
    },
    {
      slot: 'c2-sec-05',
      group: 'c2',
      summary: 'Security Review: Device trust claim',
      description: 'Jira security review ticket linked from PR-106.',
      priorityName: 'High',
      isCritical: false,
      assignToActor: true,
      dueOffsetDays: 10,
      transitionToDone: false,
      labels: ['security-review'],
    },

    // ------------------------------------------------------------------------
    // C4 Dataset: 3 Incident Issues + 1 Postmortem Follow-Up (Section 11.5)
    // ------------------------------------------------------------------------
    {
      slot: 'c4-postmortem-a',
      group: 'c4',
      summary: 'Postmortem: Auth Token Cache Outage',
      description: 'Follow-up postmortem task created within 14 days of Incident A resolution.',
      priorityName: 'Medium',
      isCritical: false,
      assignToActor: true,
      dueOffsetDays: 14,
      transitionToDone: false,
      labels: ['postmortem'],
    },
    {
      slot: 'c4-inc-a',
      group: 'c4',
      summary: 'Incident A: Auth token cache saturation',
      description: 'Resolved incident with linked postmortem created on time (expected PASS).',
      priorityName: 'High',
      isCritical: false,
      assignToActor: true,
      dueOffsetDays: 7,
      transitionToDone: true,
      labels: ['sec-incident'],
    },
    {
      slot: 'c4-inc-b',
      group: 'c4',
      summary: 'Incident B: Webhook signature verification error',
      description: 'Resolved incident with NO linked postmortem task (expected FAIL R08).',
      priorityName: 'High',
      isCritical: false,
      assignToActor: true,
      dueOffsetDays: 7,
      transitionToDone: true,
      labels: ['sec-incident'],
    },
    {
      slot: 'c4-inc-c',
      group: 'c4',
      summary: 'Incident C: Elevated login latency investigation',
      description: 'Open incident not yet resolved (expected NOT APPLICABLE on R08).',
      priorityName: 'High',
      isCritical: false,
      assignToActor: true,
      dueOffsetDays: 7,
      transitionToDone: false,
      labels: ['sec-incident'],
    },
  ],

  jiraLinks: [
    // C1 issues #1, #2, #3, #4, #6, #7 carry remediation links (#5 and #8 intentionally lack links)
    { fromSlot: 'c1-01', toSlot: 'c1-remediation-tracker' },
    { fromSlot: 'c1-02', toSlot: 'c1-remediation-tracker' },
    { fromSlot: 'c1-03', toSlot: 'c1-remediation-tracker' },
    { fromSlot: 'c1-04', toSlot: 'c1-remediation-tracker' },
    { fromSlot: 'c1-06', toSlot: 'c1-remediation-tracker' },
    { fromSlot: 'c1-07', toSlot: 'c1-remediation-tracker' },
    // C4 Incident A linked to its postmortem follow-up
    { fromSlot: 'c4-inc-a', toSlot: 'c4-postmortem-a' },
  ],

  confluencePages: [
    {
      slot: 'c3-policy-security',
      title: 'ControlTrace Policy — Security Policy',
      labels: ['security-policy', 'owner-platform-sec'],
      bodyParagraphs: [
        'All critical security issues must have an assigned owner, a due date, and a linked remediation task, and must be resolved on or before their due date.',
        'Production authentication changes require a linked Jira security review issue and pre-merge approval from security-reviewers.',
      ],
    },
    {
      slot: 'c3-policy-access',
      title: 'ControlTrace Policy — Access Control Policy',
      // Intentionally omits owner-<team> label so C3 fails 1 of 3 pages (Section 11.5)
      labels: ['security-policy'],
      bodyParagraphs: [
        'Access to production identity services and administrative consoles follows least privilege and quarterly review.',
        'Note: Owner label is intentionally missing in the starter pack to demonstrate deterministic ownership detection.',
      ],
    },
    {
      slot: 'c3-policy-incident',
      title: 'ControlTrace Policy — Incident Response Policy',
      labels: ['security-policy', 'owner-sec-ops'],
      bodyParagraphs: [
        'Every resolved security incident must have a linked postmortem or follow-up remediation task created within 14 days of resolution.',
      ],
    },
  ],

  ledgerChanges: [
    {
      changeId: 'PR-101',
      repository: 'identity-service',
      title: 'Add MFA challenge flow',
      author: 'dev-alice',
      changedPaths: ['auth/mfa/challenge.ts'],
      linkedJiraSlots: ['c2-sec-01'],
      mergedOffsetHoursAgo: 48,
      approvals: [
        { by: 'priya-sec', group: 'security-reviewers', approvedOffsetHoursAgo: 50 },
      ],
      checks: [{ name: 'ci-security', status: 'pass' }],
    },
    {
      changeId: 'PR-102',
      repository: 'identity-service',
      title: 'Rotate session signing keys',
      author: 'dev-alice',
      changedPaths: ['identity/keys/rotate.ts'],
      linkedJiraSlots: ['c2-sec-02'],
      mergedOffsetHoursAgo: 36,
      approvals: [
        { by: 'priya-sec', group: 'security-reviewers', approvedOffsetHoursAgo: 38 },
      ],
      checks: [{ name: 'ci-security', status: 'pass' }],
    },
    {
      changeId: 'PR-103',
      repository: 'identity-service',
      title: 'Update OAuth callback validation',
      author: 'dev-bob',
      changedPaths: ['auth/oauth/callback.ts'],
      linkedJiraSlots: ['c2-sec-03'],
      mergedOffsetHoursAgo: 24,
      approvals: [], // FAIL R10
      checks: [{ name: 'ci-security', status: 'pass' }],
    },
    {
      changeId: 'PR-104',
      repository: 'identity-service',
      title: 'Add emergency login bypass',
      author: 'dev-bob',
      changedPaths: ['auth/login/bypass.ts'],
      linkedJiraSlots: ['c2-sec-04'],
      mergedOffsetHoursAgo: 18,
      approvals: [], // FAIL R10 + FAIL R12 (expired exception)
      checks: [{ name: 'ci-security', status: 'pass' }],
      exceptionId: 'EXC-PACK-09',
    },
    {
      changeId: 'PR-105',
      repository: 'identity-service',
      title: 'Harden password reset endpoint',
      author: 'dev-carol',
      changedPaths: ['security/password/reset.ts'],
      linkedJiraSlots: [], // FAIL R09
      mergedOffsetHoursAgo: 16,
      approvals: [
        { by: 'priya-sec', group: 'security-reviewers', approvedOffsetHoursAgo: 18 },
      ],
      checks: [{ name: 'ci-security', status: 'pass' }],
    },
    {
      changeId: 'PR-106',
      repository: 'identity-service',
      title: 'Add device trust claim',
      author: 'dev-alice',
      changedPaths: ['permissions/device/trust.ts'],
      linkedJiraSlots: ['c2-sec-05'],
      mergedOffsetHoursAgo: 12,
      approvals: [
        { by: 'priya-sec', group: 'security-reviewers', approvedOffsetHoursAgo: 14 },
      ],
      checks: [{ name: 'ci-security', status: 'pass' }],
    },
    {
      changeId: 'PR-107',
      repository: 'identity-service',
      title: 'Change token refresh behavior',
      author: 'dev-bob',
      changedPaths: ['access-control/token/refresh.ts'],
      linkedJiraSlots: [], // FAIL R09 + FAIL R10
      mergedOffsetHoursAgo: 8,
      approvals: [],
      checks: [{ name: 'ci-security', status: 'pass' }],
    },
    {
      changeId: 'PR-108',
      repository: 'identity-service',
      title: 'Update README formatting',
      author: 'dev-carol',
      changedPaths: ['docs/README.md'], // Excluded by pathPatterns
      linkedJiraSlots: [],
      mergedOffsetHoursAgo: 4,
      approvals: [],
      checks: [{ name: 'ci-security', status: 'pass' }],
    },
  ],

  golden: {
    c1: {
      controlId: 'ctl_pack_c1_critical_issues',
      expectedState: 'degraded',
      expectedConfidence: 'high',
      expectedEvaluated: 8,
      expectedPassed: 2,
      expectedFailed: 6,
      expectedUnknown: 0,
    },
    c2: {
      controlId: 'ctl_pack_c2_auth_changes',
      expectedState: 'degraded',
      expectedConfidence: 'moderate',
      expectedEvaluated: 7,
      expectedPassed: 3,
      expectedFailed: 4,
      expectedUnknown: 0,
    },
    c3: {
      controlId: 'ctl_pack_c3_policy_freshness',
      expectedState: 'at_risk',
      expectedConfidence: 'high',
      expectedEvaluated: 3,
      expectedPassed: 2,
      expectedFailed: 1,
      expectedUnknown: 0,
    },
    c4: {
      controlId: 'ctl_pack_c4_incident_followup',
      expectedState: 'at_risk',
      expectedConfidence: 'high',
      expectedEvaluated: 3,
      expectedPassed: 1,
      expectedFailed: 1,
      expectedUnknown: 0,
      expectedNotApplicable: 1,
    },
  },
};