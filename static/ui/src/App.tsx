/**
 * ControlTrace v3 — Live Jira Project Page & Issue Panel Router (WP07–WP13C)
 *
 * Connects directly to the tenant-scoped Forge backend resolvers in
 * `src/resolvers/index.ts` via `@forge/bridge`.
 *
 * Entry routing:
 * - When mounted inside `jira:issuePanel` (`controltrace-issue-panel`), renders
 *   the compact read-only `<IssuePanel />` (`F16`) without firing project-page
 *   bootstrap calls.
 * - When mounted inside `jira:projectPage` (`controltrace-project-page`), renders
 *   the full `<ProjectPageApp />`:
 *   1. Start & Setup   — Three-path onboarding router (F01) & 1-click Sample Pack (F12).
 *   2. Controls        — Overview summary, separate State / Confidence / Priority
 *                        badges, stale markers, and live Run / Recheck.
 *   3. Control Detail  — Stale (F18) & Truncation (F04) banners, plain-language
 *                        rule tree, Recheck Diff (F10), inline Triage (F07),
 *                        Exceptions (F13), Two-Step Remediation (F08), Confluence
 *                        + offline Markdown/Printable Evidence Reports (F09),
 *                        Evidence Inspection Drawer (F06), Evaluation History (F10),
 *                        and live Rovo/MCP contract parity verification.
 *   4. Create Control  — Live Jira (C1), Cross-System Change (C2), and Live
 *                        Confluence Policy (C3) builders with Scope & Dry-Run Previews.
 *   5. Evidence Ledger — User-owned JSON batch import & manual PR/change editor (F11).
 *   6. Audit Trail     — Monthly-partitioned append-only event log & JSON export.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { invoke, router, view } from '@forge/bridge';
import { IssuePanel } from './IssuePanel';
import {
  EvidenceDrawer,
  type DrawerCheckResult,
  type DrawerEvidenceRecord,
  type DrawerFinding,
} from './EvidenceDrawer';

// ============================================================================
// 1. UI View-Model Types (Mirrors `src/resolvers/index.ts` Envelopes)
// ============================================================================

type ControlState =
  | 'ready_for_review'
  | 'at_risk'
  | 'degraded'
  | 'blocked'
  | 'insufficient_evidence';

type Confidence = 'high' | 'moderate' | 'low' | 'unknown';
type Severity = 'low' | 'medium' | 'high' | 'critical';
type Outcome = 'pass' | 'fail' | 'unknown' | 'not_applicable';
type TriageDecisionKind =
  | 'confirm'
  | 'accept_risk'
  | 'false_positive'
  | 'request_evidence'
  | 'assign_owner';
type ExceptionStatus =
  | 'requested'
  | 'approved'
  | 'active'
  | 'expiring_soon'
  | 'expired'
  | 'rejected'
  | 'closed';

type ResolverResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; issues?: string[] } };

interface ForgeViewContext {
  moduleKey?: string;
  extension?: {
    type?: string;
    issue?: { id?: string; key?: string };
    project?: { id?: string; key?: string };
  };
}

interface JiraProject {
  id: string;
  key: string;
  name: string;
}

interface JiraIssueType {
  id: string;
  name: string;
  subtask: boolean;
}

interface JiraLinkType {
  id: string;
  name: string;
  inward: string;
  outward: string;
}

interface JiraFieldMeta {
  id: string;
  name: string;
  custom: boolean;
}

interface ConfluenceSpace {
  id: string;
  key: string;
  name: string;
  type?: string;
  status?: string;
}

interface ConfluenceEvidencePageLink {
  controlId: string;
  pageId: string;
  spaceId: string;
  spaceKey: string;
  title: string;
  url: string;
  versionNumber: number;
  createdAt: string;
  updatedAt: string;
}

interface PublishedConfluencePageResult {
  action: 'created' | 'updated' | 'reused';
  link: ConfluenceEvidencePageLink;
}

interface MarkdownEvidenceReport {
  filename: string;
  markdown: string;
}

interface WorkspaceContextData {
  siteId: string;
  siteBaseUrl?: string;
  actor: { accountId: string; displayName: string };
  extensionProjectKey?: string;
  extensionIssueKey?: string;
  jiraConnected: boolean;
  jiraError?: string;
  projects: JiraProject[];
  permissions: Record<string, boolean>;
  confluenceConnected: boolean;
  confluenceError?: string;
  confluenceSpaces: ConfluenceSpace[];
  controlCount: number;
  recentAuditCount: number;
}

interface JiraMetadataBundle {
  projects: JiraProject[];
  fields: JiraFieldMeta[];
  linkTypes: JiraLinkType[];
  issueTypes: JiraIssueType[];
  permissions: Record<string, boolean>;
}

type CheckResult = DrawerCheckResult;
type Finding = DrawerFinding;
type EvidenceRecord = DrawerEvidenceRecord;

interface EvaluationResult {
  id: string;
  controlId: string;
  controlVersion: number;
  evaluatedAt: string;
  evaluatedBy: string;
  state: ControlState;
  confidence: Confidence;
  confidenceReasons: string[];
  priority: Severity;
  priorityReasons: string[];
  scopeSummary: {
    matched: number;
    evaluated: number;
    omitted: number;
    truncated: boolean;
    sources: { system: string; mode: string; count: number; capturedAt: string }[];
    permissionNote?: string;
  };
  counts: {
    passed: number;
    failed: number;
    unknown: number;
    notApplicable: number;
  };
  checks: CheckResult[];
  findings: Finding[];
  incompleteReasons: string[];
}

interface EvaluationDiff {
  fromId: string;
  toId: string;
  resolved: string[];
  introduced: string[];
  changed: {
    key: string;
    ruleId: string;
    recordId: string;
    from: Outcome;
    to: Outcome;
    reason: string;
  }[];
  unchanged: number;
  stateFrom: ControlState;
  stateTo: ControlState;
  confidenceFrom: Confidence;
  confidenceTo: Confidence;
}

interface Control {
  id: string;
  name: string;
  statement: string;
  owner?: string;
  severity: Severity;
  reviewWindowDays: number;
  version: number;
  createdAt: string;
  updatedAt: string;
  allowEmptyPopulation: boolean;
  exceptionPolicy?: {
    allowExceptions: boolean;
    requireDistinctApprover: boolean;
    maxDurationDays: number;
    expiringSoonDays: number;
  };
  scope: {
    jira?: {
      projects: string[];
      issueTypes?: string[];
      jql?: string;
      dateField?: 'created' | 'updated' | 'resolved';
      from?: string;
      to?: string;
    };
    confluence?: {
      spaceKeys: string[];
      labels?: string[];
    };
    populationFilter?: { field: string; op: string; value?: unknown }[];
    maxRecords: number;
  };
  rules: unknown;
}

interface JobRecord {
  jobId: string;
  kind: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  actor: string;
  controlId?: string;
  evaluationId?: string;
  pagesRead: number;
  recordsCollected: number;
  truncated: boolean;
  cancelRequested: boolean;
  error?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

interface StaleMarkerRecord {
  controlId: string;
  reason: string;
  triggeredByIssueKey?: string;
  markedAt: string;
}

interface ControlOverviewItem {
  control: Control;
  ruleDescription: string;
  latestEvaluation: EvaluationResult | null;
  activeFindingCount: number;
  staleMarker: StaleMarkerRecord | null;
  activeJob: JobRecord | null;
}

interface LedgerSummary {
  ledgerId: string;
  recordCount: number;
  changeCount: number;
  genericCount: number;
  modes: ('live' | 'imported' | 'manual')[];
  lastCapturedAt?: string;
}

interface LedgerRecordEnvelope {
  ledgerId: string;
  recordId: string;
  record: EvidenceRecord;
}

interface LedgerImportResult {
  ledgerId: string;
  mode: 'imported' | 'manual';
  importedCount: number;
  updatedCount: number;
  totalProcessed: number;
  records: LedgerRecordEnvelope[];
}

interface StoredHistoryItem {
  id: string;
  evaluatedAt: string;
  evaluatedBy: string;
  state: ControlState;
  confidence: Confidence;
  priority: Severity;
  counts: EvaluationResult['counts'];
  compacted?: boolean;
}

interface TriageDecision {
  findingKey: string;
  decision: TriageDecisionKind;
  reason?: string;
  expiresAt?: string;
  owner?: string;
  recordHash: string;
  decidedBy: string;
  decidedAt: string;
  evaluationId: string;
}

interface ExceptionRecord {
  id: string;
  controlId: string;
  scope: {
    repository?: string;
    recordIds?: string[];
  };
  reason: string;
  requester?: string;
  approver?: string;
  owner?: string;
  createdAt: string;
  expiresAt: string;
  compensatingControl?: string;
  sourceUrl?: string;
  status: ExceptionStatus;
}

interface PlannedActionItem {
  id: string;
  idemKey: string;
  actionType: 'jira_issue' | 'jira_link' | 'confluence_page' | 'confluence_update';
  ruleId?: string;
  title: string;
  description: string;
  targetProjectKey?: string;
  targetSpaceKey?: string;
  affectedRecordIds: string[];
  affectedFindingKeys: string[];
  reversible: boolean;
}

interface DraftRepairPlanData {
  tool: 'draft_repair_plan';
  planId: string;
  controlId: string;
  controlName: string;
  evaluationId: string;
  evaluatedAt: string;
  state: ControlState;
  confidence: Confidence;
  confidenceReasons: string[];
  requiresExplicitConfirmation: true;
  draftedAt: string;
  actions: PlannedActionItem[];
  uncertaintyNote?: string;
  nextStepInstruction: string;
}

interface ExecutedActionResult {
  idemKey: string;
  actionType: 'jira_issue' | 'jira_link' | 'confluence_page' | 'confluence_update';
  status: 'planned' | 'created' | 'failed';
  targetId?: string;
  targetUrl?: string;
  error?: string;
  createdAt: string;
}

interface ConfirmRepairPlanData {
  tool: 'confirm_repair_plan';
  planId: string;
  controlId: string;
  evaluationId: string;
  authorizedBy: string;
  executedAt: string;
  overallStatus: 'completed' | 'partial_failure' | 'failed';
  completedCount: number;
  failedCount: number;
  results: ExecutedActionResult[];
}

interface ControlDetailData {
  control: Control;
  ruleDescription: string;
  latestEvaluation: EvaluationResult | null;
  previousEvaluation: EvaluationResult | null;
  diff: EvaluationDiff | null;
  evidence: EvidenceRecord[];
  history: StoredHistoryItem[];
  triage: Record<string, TriageDecision>;
  exceptions: ExceptionRecord[];
  evidencePageLink: ConfluenceEvidencePageLink | null;
  staleMarker: StaleMarkerRecord | null;
  activeJob: JobRecord | null;
}

interface ScopePreviewData {
  ok: boolean;
  jql: string;
  scannedCount: number;
  populationCount: number;
  atLeast: boolean;
  truncated: boolean;
  previewIssues: {
    key: string;
    issueType: string;
    summary: string;
    status: string;
    priority?: string;
    assignee?: string;
    dueDate?: string;
    url?: string;
    inPopulation: boolean;
  }[];
  error?: { kind: string; message: string };
}

interface DryRunData {
  validationErrors: string[];
  ruleDescription: string;
  previewResult: EvaluationResult;
  jql?: string;
}

interface AuditEvent {
  id: string;
  at: string;
  actor: string;
  type: string;
  controlId?: string;
  evaluationId?: string;
  target?: string;
}

interface StartEvaluationResponse {
  mode: 'sync' | 'async';
  reusedActiveJob: boolean;
  job: JobRecord;
  evaluation?: EvaluationResult;
  diff?: EvaluationDiff;
}

interface JobStatusData {
  job: JobRecord;
  evaluation?: EvaluationResult | null;
  diff?: EvaluationDiff | null;
}

interface PackManifestRecord {
  packId: string;
  packVersion: string;
  projectKey: string;
  confluenceSpaceId?: string;
  confluenceSpaceKey?: string;
  jiraIssueKeys: string[];
  confluencePageIds: string[];
  ledgerIds: string[];
  controlIds: string[];
  exceptionIds: string[];
  installedAt: string;
  installedBy: string;
  verified: boolean;
  verificationNotes?: string[];
}

interface PackStepOutcome {
  id: string;
  label: string;
  status: 'done' | 'reused' | 'skipped' | 'failed';
  detail: string;
}

interface PackVerificationItem {
  controlId: string;
  controlName: string;
  matched: boolean;
  expectedSummary: string;
  actualSummary: string;
  mismatchReasons: string[];
}

interface PackInstallResult {
  packId: string;
  packVersion: string;
  projectKey: string;
  confluenceSpaceKey?: string;
  overallStatus: 'completed' | 'partial_failure';
  verified: boolean;
  usesLabelCriticalityFallback: boolean;
  dueDateAvailableOnCreateScreen: boolean;
  steps: PackStepOutcome[];
  verifications: PackVerificationItem[];
  manifest: PackManifestRecord;
}

interface PackResetResult {
  packId: string;
  hadManifest: boolean;
  jiraDeleted: string[];
  jiraRetiredFallback: string[];
  jiraFailed: { key: string; error: string }[];
  confluenceDeleted: string[];
  confluenceFailed: { pageId: string; error: string }[];
  ledgerRecordsDeleted: number;
  controlsDeleted: string[];
  exceptionsDeleted: string[];
}

interface PackHealthReport {
  installed: boolean;
  healthy: boolean;
  manifest: PackManifestRecord | null;
  missingJiraKeys: string[];
  missingConfluencePageIds: string[];
  missingControlIds: string[];
  ledgerRecordCount: number;
  notes: string[];
}

type ActiveTab = 'setup' | 'overview' | 'detail' | 'create' | 'ledger' | 'audit';
type BuilderMode = 'jira' | 'change' | 'confluence';
type ApprovalFormMode = 'omit' | 'none' | 'approved';
type CheckFormMode = 'omit' | 'pass' | 'fail' | 'pending';

// ============================================================================
// 2. Formatting & Badge Styling Helpers
// ============================================================================

const STATE_LABELS: Record<ControlState, string> = {
  ready_for_review: 'Ready for review',
  at_risk: 'At risk',
  degraded: 'Degraded',
  blocked: 'Blocked',
  insufficient_evidence: 'Insufficient evidence',
};

const CONFIDENCE_LABELS: Record<Confidence, string> = {
  high: 'High confidence',
  moderate: 'Moderate confidence',
  low: 'Low confidence',
  unknown: 'Unknown confidence',
};

const TRIAGE_LABELS: Record<TriageDecisionKind, string> = {
  confirm: 'Confirm finding',
  accept_risk: 'Accept risk (time-bounded)',
  false_positive: 'Mark false positive',
  request_evidence: 'Request evidence',
  assign_owner: 'Assign owner',
};

const EXCEPTION_STATUS_LABELS: Record<ExceptionStatus, string> = {
  requested: 'Requested',
  approved: 'Approved',
  active: 'Active',
  expiring_soon: 'Expiring soon',
  expired: 'Expired',
  rejected: 'Rejected',
  closed: 'Closed',
};

function defaultFutureDate(daysFromNow: number): string {
  const target = new Date(Date.now() + daysFromNow * 24 * 60 * 60 * 1000);
  return target.toISOString().slice(0, 10);
}

function formatDateTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function openExternalUrl(url?: string): Promise<void> {
  if (!url) return;
  try {
    await router.open(url);
  } catch {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

async function callResolver<T>(
  name: string,
  payload?: Record<string, unknown>
): Promise<ResolverResponse<T>> {
  try {
    const res = (await invoke(name, payload)) as ResolverResponse<T>;
    if (!res || typeof res !== 'object' || !('ok' in res)) {
      return {
        ok: false,
        error: {
          code: 'invalid_response',
          message: `Unexpected response from resolver "${name}".`,
        },
      };
    }
    return res;
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'bridge_error',
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

function triggerFileDownload(filename: string, content: string, mimeType: string): boolean {
  try {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
    return true;
  } catch {
    return false;
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function openPrintableMarkdown(report: MarkdownEvidenceReport): boolean {
  try {
    const win = window.open('', '_blank', 'noopener,noreferrer');
    if (!win) {
      window.print();
      return false;
    }
    win.document.write(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(report.filename)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #172B4D; max-width: 900px; margin: 24px auto; padding: 0 20px; }
    pre { white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.5; background: #F7F8F9; padding: 16px; border: 1px solid #DFE1E6; border-radius: 6px; }
    .bar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; }
    @media print { .bar { display: none; } pre { border: none; background: #FFF; padding: 0; } }
  </style>
</head>
<body>
  <div class="bar">
    <strong>${escapeHtml(report.filename)}</strong>
    <button onclick="window.print()">Print / Save as PDF</button>
  </div>
  <pre>${escapeHtml(report.markdown)}</pre>
</body>
</html>`);
    win.document.close();
    win.focus();
    win.print();
    return true;
  } catch {
    window.print();
    return false;
  }
}

// ============================================================================
// 3. Builder Form State
// ============================================================================

interface BuilderRuleDraft {
  enabled: boolean;
  id: string;
  type:
    | 'owner_required'
    | 'field_required'
    | 'link_required'
    | 'due_date_met'
    | 'within_sla_days'
    | 'freshness'
    | 'status_allowed'
    | 'linked_issue_required'
    | 'reviewer_approval'
    | 'approval_before_merge'
    | 'exception_valid'
    | 'checks_passed'
    | 'source_consistency';
  label: string;
  severity: Severity;
  params: Record<string, string | number | boolean | string[]>;
}

function defaultRuleDrafts(): BuilderRuleDraft[] {
  return [
    {
      enabled: true,
      id: 'r_owner',
      type: 'owner_required',
      label: 'Issue has an assigned owner',
      severity: 'high',
      params: { ownerField: 'assignee' },
    },
    {
      enabled: true,
      id: 'r_due_field',
      type: 'field_required',
      label: 'Issue has a due date',
      severity: 'medium',
      params: { field: 'duedate' },
    },
    {
      enabled: true,
      id: 'r_due_met',
      type: 'due_date_met',
      label: 'Issue meets its due date',
      severity: 'high',
      params: {},
    },
    {
      enabled: false,
      id: 'r_link',
      type: 'link_required',
      label: 'Issue has at least 1 related Jira link',
      severity: 'medium',
      params: { linkType: 'Relates', direction: 'any', min: 1 },
    },
    {
      enabled: false,
      id: 'r_sla_14',
      type: 'within_sla_days',
      label: 'Issue resolved within 14 days',
      severity: 'high',
      params: { days: 14, from: 'createdAt', to: 'resolvedAt' },
    },
  ];
}

function defaultChangeRuleDrafts(): BuilderRuleDraft[] {
  return [
    {
      enabled: true,
      id: 'r09_linked_jira',
      type: 'linked_issue_required',
      label: 'Linked Jira security issue exists',
      severity: 'high',
      params: {},
    },
    {
      enabled: true,
      id: 'r10_sec_approval',
      type: 'reviewer_approval',
      label: 'Security reviewer approved',
      severity: 'critical',
      params: { group: 'security-reviewers', min: 1 },
    },
    {
      enabled: true,
      id: 'r11_before_merge',
      type: 'approval_before_merge',
      label: 'Approval occurred before merge',
      severity: 'critical',
      params: { group: 'security-reviewers' },
    },
    {
      enabled: true,
      id: 'r12_exception',
      type: 'exception_valid',
      label: 'Any referenced exception is valid & unexpired',
      severity: 'high',
      params: {},
    },
    {
      enabled: true,
      id: 'r13_ci_checks',
      type: 'checks_passed',
      label: 'Required automated CI checks passed',
      severity: 'medium',
      params: { requiredChecks: ['ci-security'] },
    },
    {
      enabled: false,
      id: 'r14_consistency',
      type: 'source_consistency',
      label: 'Jira and change evidence agree on linked keys',
      severity: 'medium',
      params: {},
    },
  ];
}

function defaultConfluenceRuleDrafts(): BuilderRuleDraft[] {
  return [
    {
      enabled: true,
      id: 'r02_policy_owner',
      type: 'owner_required',
      label: 'Policy page has an owner:<name> label',
      severity: 'high',
      params: { ownerField: 'ownerLabel' },
    },
    {
      enabled: true,
      id: 'r07_policy_fresh',
      type: 'freshness',
      label: 'Policy page updated within review window',
      severity: 'medium',
      params: { dateField: 'lastUpdatedAt', maxAgeDays: 365 },
    },
  ];
}

// ============================================================================
// 4. Context-Aware Forge Surface Router (`jira:issuePanel` vs `jira:projectPage`)
// ============================================================================

export function App(): React.ReactElement {
  const [surface, setSurface] = useState<'loading' | 'issuePanel' | 'projectPage'>('loading');
  const [panelContext, setPanelContext] = useState<{
    issueKey?: string;
    projectKey?: string;
  }>({});

  useEffect(() => {
    let active = true;
    async function detectSurface() {
      try {
        const ctx = (await view.getContext()) as ForgeViewContext | undefined;
        if (!active) return;

        const moduleKey = ctx?.moduleKey ?? '';
        const extType = ctx?.extension?.type ?? '';
        const issueKey = ctx?.extension?.issue?.key;
        const projectKey = ctx?.extension?.project?.key;

        const isIssuePanel =
          moduleKey === 'controltrace-issue-panel' ||
          extType === 'jira:issuePanel' ||
          (Boolean(issueKey) && extType !== 'jira:projectPage');

        if (isIssuePanel) {
          setPanelContext({ issueKey, projectKey });
          setSurface('issuePanel');
        } else {
          setSurface('projectPage');
        }
      } catch {
        if (active) setSurface('projectPage');
      }
    }

    void detectSurface();
    return () => {
      active = false;
    };
  }, []);

  if (surface === 'loading') {
    return (
      <div
        style={{
          fontFamily:
            '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, sans-serif',
          padding: 16,
          fontSize: 13,
          color: '#626F86',
        }}
      >
        Loading ControlTrace...
      </div>
    );
  }

  if (surface === 'issuePanel') {
    return (
      <IssuePanel
        issueKey={panelContext.issueKey}
        projectKey={panelContext.projectKey}
      />
    );
  }

  return <ProjectPageApp />;
}

// ============================================================================
// 5. Full Jira Project Page Application (`jira:projectPage`)
// ============================================================================

function ProjectPageApp(): React.ReactElement {
  const [activeTab, setActiveTab] = useState<ActiveTab>('overview');
  const [workspace, setWorkspace] = useState<WorkspaceContextData | null>(null);
  const [controls, setControls] = useState<ControlOverviewItem[]>([]);
  const [selectedControlId, setSelectedControlId] = useState<string | null>(null);
  const [controlDetail, setControlDetail] = useState<ControlDetailData | null>(null);
  const [viewingEvaluationId, setViewingEvaluationId] = useState<string | null>(null);
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);

  const [loadingWorkspace, setLoadingWorkspace] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [busyControlId, setBusyControlId] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<JobRecord | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [banner, setBanner] = useState<{
    tone: 'info' | 'success' | 'warning' | 'error';
    text: string;
  } | null>(null);

  // WP13C Evidence Inspection Drawer (F06) & Offline Markdown Report (F09)
  const [inspectedRecordId, setInspectedRecordId] = useState<string | null>(null);
  const [markdownReport, setMarkdownReport] = useState<MarkdownEvidenceReport | null>(null);
  const [exportingMarkdown, setExportingMarkdown] = useState(false);

  // Rovo/MCP parity inspector state
  const [toolParityJson, setToolParityJson] = useState<string | null>(null);
  const [loadingToolParity, setLoadingToolParity] = useState(false);

  // WP08 Finding Triage state (F07)
  const [triageTargetKey, setTriageTargetKey] = useState<string | null>(null);
  const [triageDecision, setTriageDecision] = useState<TriageDecisionKind>('confirm');
  const [triageReason, setTriageReason] = useState('');
  const [triageExpiresAt, setTriageExpiresAt] = useState(() => defaultFutureDate(14));
  const [triageOwner, setTriageOwner] = useState('');
  const [triageBusy, setTriageBusy] = useState(false);

  // WP08 Exception Lifecycle state (F13)
  const [showExceptionForm, setShowExceptionForm] = useState(false);
  const [exRecordIds, setExRecordIds] = useState('');
  const [exRepository, setExRepository] = useState('');
  const [exOwner, setExOwner] = useState('');
  const [exExpiresAt, setExExpiresAt] = useState(() => defaultFutureDate(14));
  const [exReason, setExReason] = useState('');
  const [exCompensating, setExCompensating] = useState('');
  const [exBusyId, setExBusyId] = useState<string | null>(null);

  // WP08 Two-Step Confirmed Remediation state (F08)
  const [showRepairStudio, setShowRepairStudio] = useState(false);
  const [repairProjectKey, setRepairProjectKey] = useState('');
  const [repairSpaceKey, setRepairSpaceKey] = useState('');
  const [repairDueDate, setRepairDueDate] = useState(() => defaultFutureDate(14));
  const [repairIncludeConfluence, setRepairIncludeConfluence] = useState(false);
  const [draftPlan, setDraftPlan] = useState<DraftRepairPlanData | null>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [confirmationNote, setConfirmationNote] = useState('');
  const [confirmResult, setConfirmResult] = useState<ConfirmRepairPlanData | null>(null);
  const [repairBusy, setRepairBusy] = useState<'draft' | 'confirm' | null>(null);

  // WP10 Standalone Confluence Evidence Report Publisher state (F09)
  const [publishSpaceKey, setPublishSpaceKey] = useState('');
  const [publishNote, setPublishNote] = useState('');
  const [publishingConfluence, setPublishingConfluence] = useState(false);

  // Builder state
  const [metadata, setMetadata] = useState<JiraMetadataBundle | null>(null);
  const [builderMode, setBuilderMode] = useState<BuilderMode>('jira');
  const [builderName, setBuilderName] = useState(
    'Critical security issues are owned and scheduled'
  );
  const [builderStatement, setBuilderStatement] = useState(
    'Every in-scope security issue must have an assigned owner, a due date, and meet its target due date.'
  );
  const [builderOwner, setBuilderOwner] = useState('');
  const [builderSeverity, setBuilderSeverity] = useState<Severity>('high');
  const [builderWindowDays, setBuilderWindowDays] = useState(30);
  const [builderProjectKey, setBuilderProjectKey] = useState('');
  const [builderIssueTypes, setBuilderIssueTypes] = useState<string[]>([]);
  const [builderPriorityFilter, setBuilderPriorityFilter] = useState('');
  const [builderExtraJql, setBuilderExtraJql] = useState('');
  const [builderMaxRecords, setBuilderMaxRecords] = useState(200);
  const [builderGroupOp, setBuilderGroupOp] = useState<'all' | 'any' | 'at_least'>('all');
  const [builderGroupMin, setBuilderGroupMin] = useState(1);
  const [builderAllowEmpty, setBuilderAllowEmpty] = useState(false);
  const [builderRules, setBuilderRules] = useState<BuilderRuleDraft[]>(defaultRuleDrafts);
  const [builderChangeRules, setBuilderChangeRules] =
    useState<BuilderRuleDraft[]>(defaultChangeRuleDrafts);
  const [builderConfluenceRules, setBuilderConfluenceRules] =
    useState<BuilderRuleDraft[]>(defaultConfluenceRuleDrafts);
  const [builderConfluenceSpaceKey, setBuilderConfluenceSpaceKey] = useState('');
  const [builderConfluenceLabels, setBuilderConfluenceLabels] = useState('security-policy');
  const [builderPolicyMaxAgeDays, setBuilderPolicyMaxAgeDays] = useState(365);
  const [builderRepos, setBuilderRepos] = useState('identity-service');
  const [builderPathPatterns, setBuilderPathPatterns] = useState('auth/, identity/');
  const [builderReviewerGroup, setBuilderReviewerGroup] = useState('security-reviewers');
  const [builderRequiredJiraLabel, setBuilderRequiredJiraLabel] = useState('');
  const [scopePreview, setScopePreview] = useState<ScopePreviewData | null>(null);
  const [dryRunResult, setDryRunResult] = useState<DryRunData | null>(null);
  const [builderBusy, setBuilderBusy] = useState<'preview' | 'dryrun' | 'save' | null>(null);

  // WP09 Evidence Ledger state (F11)
  const [ledgers, setLedgers] = useState<LedgerSummary[]>([]);
  const [ledgerRecords, setLedgerRecords] = useState<LedgerRecordEnvelope[]>([]);
  const [selectedLedgerFilter, setSelectedLedgerFilter] = useState('');
  const [loadingLedger, setLoadingLedger] = useState(false);
  const [ledgerBusy, setLedgerBusy] = useState<'import' | 'manual' | 'delete' | null>(null);
  const [confirmDeleteLedgerId, setConfirmDeleteLedgerId] = useState<string | null>(null);
  const [importLedgerId, setImportLedgerId] = useState('auth-changes');
  const [importJsonText, setImportJsonText] = useState('');
  const [showManualForm, setShowManualForm] = useState(false);
  const [manualLedgerId, setManualLedgerId] = useState('auth-changes');
  const [manualChangeId, setManualChangeId] = useState('');
  const [manualRepo, setManualRepo] = useState('identity-service');
  const [manualTitle, setManualTitle] = useState('');
  const [manualPaths, setManualPaths] = useState('auth/login.ts');
  const [manualJiraKeys, setManualJiraKeys] = useState('');
  const [manualMergedAt, setManualMergedAt] = useState(
    () => new Date().toISOString().slice(0, 19) + 'Z'
  );
  const [manualExceptionId, setManualExceptionId] = useState('');
  const [manualSourceUrl, setManualSourceUrl] = useState('');
  const [manualApprovalMode, setManualApprovalMode] = useState<ApprovalFormMode>('approved');
  const [manualApprovalBy, setManualApprovalBy] = useState('priya-sec');
  const [manualApprovalGroup, setManualApprovalGroup] = useState('security-reviewers');
  const [manualApprovalAt, setManualApprovalAt] = useState(() => {
    const earlier = new Date(Date.now() - 60 * 60 * 1000);
    return earlier.toISOString().slice(0, 19) + 'Z';
  });
  const [manualCheckMode, setManualCheckMode] = useState<CheckFormMode>('pass');
  const [manualCheckName, setManualCheckName] = useState('ci-security');

  // Audit filter state
  const [auditControlFilter, setAuditControlFilter] = useState('');
  const [exportedAuditJson, setExportedAuditJson] = useState<string | null>(null);

  // WP11 Start Screen & Declarative Sample Pack state (F01 & F12)
  const [packHealth, setPackHealth] = useState<PackHealthReport | null>(null);
  const [packProjectKey, setPackProjectKey] = useState('');
  const [packSpaceKey, setPackSpaceKey] = useState('');
  const [packInstallResult, setPackInstallResult] = useState<PackInstallResult | null>(null);
  const [packResetResult, setPackResetResult] = useState<PackResetResult | null>(null);
  const [packBusy, setPackBusy] = useState<'health' | 'install' | 'reset' | null>(null);
  const [confirmResetPack, setConfirmResetPack] = useState(false);

  // --------------------------------------------------------------------------
  // Loaders
  // --------------------------------------------------------------------------

  const loadOverview = useCallback(async (): Promise<ControlOverviewItem[]> => {
    const res = await callResolver<ControlOverviewItem[]>('listControls');
    if (res.ok) {
      setControls(res.data);
      return res.data;
    }
    setBanner({ tone: 'error', text: `Could not load controls: ${res.error.message}` });
    return [];
  }, []);

  const loadControlDetail = useCallback(
    async (controlId: string, evaluationId?: string) => {
      setLoadingDetail(true);
      setToolParityJson(null);
      setMarkdownReport(null);
      setInspectedRecordId(null);

      const payload: Record<string, unknown> = {
        controlId,
        historyLimit: 20,
      };
      if (evaluationId) payload.evaluationId = evaluationId;

      const res = await callResolver<ControlDetailData>('getControlDetail', payload);
      setLoadingDetail(false);
      if (res.ok) {
        setControlDetail(res.data);
        setViewingEvaluationId(evaluationId ?? null);
        const defaultProj =
          res.data.control.scope.jira?.projects[0] ||
          workspace?.extensionProjectKey ||
          workspace?.projects[0]?.key ||
          '';
        setRepairProjectKey((prev) => prev || defaultProj);
        const defaultSpace =
          res.data.evidencePageLink?.spaceKey ||
          res.data.control.scope.confluence?.spaceKeys[0] ||
          workspace?.confluenceSpaces[0]?.key ||
          '';
        setPublishSpaceKey(defaultSpace);
        setRepairSpaceKey((prev) => prev || defaultSpace);
        if (res.data.activeJob) {
          setActiveJob(res.data.activeJob);
        }
      } else {
        setBanner({ tone: 'error', text: `Could not load control detail: ${res.error.message}` });
      }
    },
    [workspace?.confluenceSpaces, workspace?.extensionProjectKey, workspace?.projects]
  );

  const loadAudit = useCallback(async (controlId?: string) => {
    const payload: Record<string, unknown> = { limit: 100 };
    if (controlId) payload.controlId = controlId;
    const res = await callResolver<AuditEvent[]>('listAuditEvents', payload);
    if (res.ok) {
      setAuditEvents(res.data);
    } else {
      setBanner({ tone: 'error', text: `Could not load audit trail: ${res.error.message}` });
    }
  }, []);

  const loadLedger = useCallback(async (ledgerId?: string) => {
    setLoadingLedger(true);
    const [ledgersRes, recordsRes] = await Promise.all([
      callResolver<LedgerSummary[]>('listLedgers'),
      callResolver<LedgerRecordEnvelope[]>(
        'listLedgerRecords',
        ledgerId ? { ledgerId } : {}
      ),
    ]);
    setLoadingLedger(false);
    if (ledgersRes.ok) {
      setLedgers(ledgersRes.data);
    } else {
      setBanner({ tone: 'error', text: `Could not load ledgers: ${ledgersRes.error.message}` });
    }
    if (recordsRes.ok) {
      setLedgerRecords(recordsRes.data);
    } else {
      setBanner({
        tone: 'error',
        text: `Could not load ledger records: ${recordsRes.error.message}`,
      });
    }
  }, []);

  const loadProjectMetadata = useCallback(async (projectKey?: string) => {
    const res = await callResolver<JiraMetadataBundle>(
      'discoverJiraMetadata',
      projectKey ? { projectKey } : {}
    );
    if (res.ok) {
      setMetadata(res.data);
    }
  }, []);

  const loadPackHealth = useCallback(async () => {
    setPackBusy('health');
    const res = await callResolver<PackHealthReport>('getSamplePackHealth');
    setPackBusy(null);
    if (res.ok) {
      setPackHealth(res.data);
      if (res.data.manifest?.projectKey) {
        setPackProjectKey((prev) => prev || res.data.manifest!.projectKey);
      }
      if (res.data.manifest?.confluenceSpaceKey) {
        setPackSpaceKey((prev) => prev || res.data.manifest!.confluenceSpaceKey!);
      }
    }
  }, []);

  const bootstrap = useCallback(async () => {
    setLoadingWorkspace(true);
    const wsRes = await callResolver<WorkspaceContextData>('getWorkspaceContext');
    if (wsRes.ok) {
      setWorkspace(wsRes.data);
      const defaultProj =
        wsRes.data.extensionProjectKey || wsRes.data.projects[0]?.key || '';
      const defaultSpace = wsRes.data.confluenceSpaces[0]?.key || '';
      setBuilderProjectKey((prev) => prev || defaultProj);
      setPackProjectKey((prev) => prev || defaultProj);
      setBuilderConfluenceSpaceKey((prev) => prev || defaultSpace);
      setPackSpaceKey((prev) => prev || defaultSpace);
      setPublishSpaceKey((prev) => prev || defaultSpace);
      setRepairSpaceKey((prev) => prev || defaultSpace);
      setBuilderOwner((prev) => prev || wsRes.data.actor.displayName);
      if (wsRes.data.jiraConnected && defaultProj) {
        void loadProjectMetadata(defaultProj);
      }
    } else {
      setBanner({
        tone: 'error',
        text: `Failed to initialize workspace: ${wsRes.error.message}`,
      });
    }
    const [loadedControls] = await Promise.all([
      loadOverview(),
      loadLedger(),
      loadPackHealth(),
    ]);
    // F01: Greet fresh installs (0 controls) on the 3-path Start & Setup screen.
    if (loadedControls.length === 0) {
      setActiveTab('setup');
    }
    setLoadingWorkspace(false);
  }, [loadLedger, loadOverview, loadPackHealth, loadProjectMetadata]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // Poll active async job until terminal status
  useEffect(() => {
    if (!activeJob || (activeJob.status !== 'queued' && activeJob.status !== 'running')) {
      return;
    }

    const timer = window.setInterval(async () => {
      const res = await callResolver<JobStatusData>('getJobStatus', {
        jobId: activeJob.jobId,
      });
      if (!res.ok) return;

      setActiveJob(res.data.job);
      if (
        res.data.job.status === 'completed' ||
        res.data.job.status === 'failed' ||
        res.data.job.status === 'cancelled'
      ) {
        setBusyControlId(null);
        await loadOverview();
        if (selectedControlId && selectedControlId === res.data.job.controlId) {
          await loadControlDetail(selectedControlId);
        }
        if (res.data.job.status === 'completed') {
          setBanner({
            tone: 'success',
            text: `Async evaluation completed (${res.data.job.recordsCollected} record(s) across ${res.data.job.pagesRead} page(s)).`,
          });
        } else if (res.data.job.status === 'cancelled') {
          setBanner({
            tone: 'warning',
            text: 'Evaluation was cancelled safely. Previous results were preserved.',
          });
        } else if (res.data.job.status === 'failed') {
          setBanner({
            tone: 'error',
            text: `Evaluation failed: ${res.data.job.error ?? 'Unknown error'}. Previous results were preserved.`,
          });
        }
      }
    }, 2000);

    return () => window.clearInterval(timer);
  }, [activeJob, loadControlDetail, loadOverview, selectedControlId]);

  // --------------------------------------------------------------------------
  // Computed Inspected Record for Evidence Drawer (F06)
  // --------------------------------------------------------------------------

  const inspectedRecord = useMemo<EvidenceRecord | null>(() => {
    if (!inspectedRecordId || !controlDetail) return null;
    const target = inspectedRecordId.toUpperCase();
    const matched = controlDetail.evidence.find(
      (ev) => ev.id.toUpperCase() === target
    );
    if (matched) return matched;

    // Fallback when a finding references a record ID not present in the evidence list
    const finding = controlDetail.latestEvaluation?.findings.find(
      (f) => f.recordId.toUpperCase() === target
    );
    const firstRef = finding?.refs[0];
    return {
      id: inspectedRecordId,
      kind: inspectedRecordId.startsWith('jira:')
        ? 'jira_issue'
        : inspectedRecordId.startsWith('confluence:')
          ? 'confluence_page'
          : 'change',
      summary: finding?.title ?? inspectedRecordId,
      provenance: {
        mode: 'live',
        system: firstRef?.system ?? 'jira',
        sourceId: firstRef?.sourceId ?? inspectedRecordId,
        sourceUrl: firstRef?.url,
        capturedAt: controlDetail.latestEvaluation?.evaluatedAt ?? new Date().toISOString(),
      },
    };
  }, [controlDetail, inspectedRecordId]);

  // --------------------------------------------------------------------------
  // Actions
  // --------------------------------------------------------------------------

  const openControl = async (controlId: string) => {
    setSelectedControlId(controlId);
    setViewingEvaluationId(null);
    setActiveTab('detail');
    setTriageTargetKey(null);
    setShowExceptionForm(false);
    setShowRepairStudio(false);
    setDraftPlan(null);
    setConfirmResult(null);
    setConfirmChecked(false);
    setInspectedRecordId(null);
    setMarkdownReport(null);
    await loadControlDetail(controlId);
  };

  const handleRunEvaluation = async (controlId: string) => {
    setBusyControlId(controlId);
    setBanner({ tone: 'info', text: 'Running live evaluation...' });

    const res = await callResolver<StartEvaluationResponse>('runEvaluation', {
      controlId,
    });

    if (!res.ok) {
      setBusyControlId(null);
      setBanner({ tone: 'error', text: `Evaluation error: ${res.error.message}` });
      return;
    }

    if (res.data.mode === 'async') {
      setActiveJob(res.data.job);
      setBanner({
        tone: 'info',
        text: res.data.reusedActiveJob
          ? `Attached to active evaluation job (${res.data.job.pagesRead} page(s) read).`
          : `Large scope detected — collecting pages asynchronously (${res.data.job.recordsCollected} records so far)...`,
      });
      return;
    }

    setBusyControlId(null);
    setActiveJob(null);
    await loadOverview();
    if (selectedControlId === controlId) {
      await loadControlDetail(controlId);
    }

    if (res.data.evaluation) {
      const ev = res.data.evaluation;
      const diffNote = res.data.diff
        ? ` | Diff: ${res.data.diff.resolved.length} resolved, ${res.data.diff.introduced.length} introduced.`
        : '';
      setBanner({
        tone: ev.state === 'ready_for_review' ? 'success' : 'warning',
        text: `Evaluation complete: ${STATE_LABELS[ev.state]} (${CONFIDENCE_LABELS[ev.confidence]}). Evaluated ${ev.scopeSummary.evaluated} record(s).${diffNote}`,
      });
    } else if (res.data.job.status === 'failed') {
      setBanner({
        tone: 'error',
        text: `Evaluation failed: ${res.data.job.error ?? 'Unknown error'}`,
      });
    }
  };

  const handleCancelJob = async (jobId: string) => {
    const res = await callResolver<JobRecord>('cancelEvaluation', { jobId });
    if (res.ok) {
      setActiveJob(res.data);
      setBanner({
        tone: 'warning',
        text: 'Cancellation requested. Waiting for current step to stop...',
      });
    } else {
      setBanner({ tone: 'error', text: `Cancel failed: ${res.error.message}` });
    }
  };

  const handleResumeJob = async (jobId: string) => {
    const res = await callResolver<StartEvaluationResponse>('resumeEvaluation', { jobId });
    if (res.ok) {
      setActiveJob(res.data.job);
      setBanner({ tone: 'info', text: 'Resuming evaluation from last saved cursor...' });
    } else {
      setBanner({ tone: 'error', text: `Resume failed: ${res.error.message}` });
    }
  };

  const handleDeleteControl = async (controlId: string) => {
    const res = await callResolver<{ deleted: true }>('deleteControl', { controlId });
    setConfirmDeleteId(null);
    if (res.ok) {
      setBanner({ tone: 'success', text: `Control "${controlId}" deleted.` });
      if (selectedControlId === controlId) {
        setSelectedControlId(null);
        setControlDetail(null);
        setActiveTab('overview');
      }
      await loadOverview();
    } else {
      setBanner({ tone: 'error', text: `Delete failed: ${res.error.message}` });
    }
  };

  const handleVerifyToolParity = async (controlId: string) => {
    setLoadingToolParity(true);
    const res = await callResolver<unknown>('invokeReadOnlyTool', {
      tool: 'check_control_status',
      input: { controlId },
    });
    setLoadingToolParity(false);
    if (res.ok) {
      setToolParityJson(JSON.stringify(res.data, null, 2));
    } else {
      setBanner({ tone: 'error', text: `Tool check failed: ${res.error.message}` });
    }
  };

  // --------------------------------------------------------------------------
  // WP13C Offline Markdown & Printable Evidence Report Handlers (F09 Fallback)
  // --------------------------------------------------------------------------

  const handleExportMarkdownReport = async (mode: 'download' | 'preview' | 'print') => {
    if (!controlDetail || !controlDetail.latestEvaluation) return;
    setExportingMarkdown(true);
    const res = await callResolver<MarkdownEvidenceReport>(
      'exportMarkdownEvidenceReport',
      {
        controlId: controlDetail.control.id,
        evaluationId: controlDetail.latestEvaluation.id,
      }
    );
    setExportingMarkdown(false);

    if (!res.ok) {
      setBanner({
        tone: 'error',
        text: `Markdown export failed: ${res.error.message}`,
      });
      return;
    }

    setMarkdownReport(res.data);

    if (mode === 'download') {
      const downloaded = triggerFileDownload(
        res.data.filename,
        res.data.markdown,
        'text/markdown;charset=utf-8'
      );
      setBanner({
        tone: 'success',
        text: downloaded
          ? `Downloaded Markdown evidence report (${res.data.filename}).`
          : `Generated Markdown evidence report (${res.data.filename}) below.`,
      });
    } else if (mode === 'print') {
      openPrintableMarkdown(res.data);
    }
  };

  const handleCopyMarkdown = async () => {
    if (!markdownReport) return;
    try {
      await navigator.clipboard.writeText(markdownReport.markdown);
      setBanner({
        tone: 'success',
        text: `Copied ${markdownReport.filename} to clipboard.`,
      });
    } catch {
      setBanner({
        tone: 'warning',
        text: 'Clipboard access blocked in iframe — select the Markdown preview text below to copy.',
      });
    }
  };

  // --------------------------------------------------------------------------
  // WP08 Governance Handlers: Triage, Exceptions & Two-Step Confirmed Writes
  // --------------------------------------------------------------------------

  const openTriageEditor = (finding: Finding, existing?: TriageDecision) => {
    setTriageTargetKey(finding.key);
    setTriageDecision(existing?.decision ?? 'confirm');
    setTriageReason(existing?.reason ?? '');
    setTriageExpiresAt(existing?.expiresAt ?? defaultFutureDate(14));
    setTriageOwner(existing?.owner ?? workspace?.actor.displayName ?? '');
  };

  const handleSaveTriage = async (andRecheck: boolean) => {
    if (!controlDetail || !triageTargetKey) return;
    setTriageBusy(true);
    const payload: Record<string, unknown> = {
      controlId: controlDetail.control.id,
      findingKey: triageTargetKey,
      decision: triageDecision,
      evaluationId: controlDetail.latestEvaluation?.id,
    };
    if (triageReason.trim()) payload.reason = triageReason.trim();
    if (triageDecision === 'accept_risk' && triageExpiresAt.trim()) {
      payload.expiresAt = triageExpiresAt.trim();
    }
    if (triageOwner.trim()) payload.owner = triageOwner.trim();

    const res = await callResolver<TriageDecision>('triageFinding', payload);
    setTriageBusy(false);

    if (!res.ok) {
      setBanner({ tone: 'error', text: `Triage failed: ${res.error.message}` });
      return;
    }

    setTriageTargetKey(null);
    if (andRecheck) {
      setBanner({
        tone: 'info',
        text: `Triage decision "${TRIAGE_LABELS[res.data.decision]}" saved. Running live Recheck...`,
      });
      await handleRunEvaluation(controlDetail.control.id);
    } else {
      setBanner({
        tone: 'success',
        text: `Triage decision "${TRIAGE_LABELS[res.data.decision]}" saved. Click Run Live Recheck to apply it to the control state.`,
      });
      await loadControlDetail(controlDetail.control.id, viewingEvaluationId ?? undefined);
    }
  };

  const handleClearTriage = async (findingKey: string) => {
    if (!controlDetail) return;
    setTriageBusy(true);
    const res = await callResolver<{ cleared: boolean }>('clearFindingTriage', {
      controlId: controlDetail.control.id,
      findingKey,
    });
    setTriageBusy(false);
    if (!res.ok) {
      setBanner({ tone: 'error', text: `Could not clear triage: ${res.error.message}` });
      return;
    }
    setBanner({
      tone: 'success',
      text: 'Triage decision cleared. Run Live Recheck to re-evaluate the finding.',
    });
    await loadControlDetail(controlDetail.control.id, viewingEvaluationId ?? undefined);
  };

  const openExceptionFormPrefilled = () => {
    if (!controlDetail) return;
    const failingRecordIds = Array.from(
      new Set(
        (controlDetail.latestEvaluation?.findings ?? [])
          .filter((f) => !f.excepted && f.status !== 'false_positive' && f.status !== 'resolved')
          .map((f) => (f.recordId.startsWith('jira:') ? f.recordId.slice(5) : f.recordId))
      )
    );
    setExRecordIds(failingRecordIds.join(', '));
    setExRepository('');
    setExOwner(workspace?.actor.displayName || controlDetail.control.owner || '');
    setExExpiresAt(defaultFutureDate(14));
    setExReason('');
    setExCompensating('');
    setShowExceptionForm(true);
  };

  const handleCreateException = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!controlDetail) return;

    const recordIds = exRecordIds
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    setExBusyId('create');
    const res = await callResolver<ExceptionRecord>('createException', {
      controlId: controlDetail.control.id,
      scope: {
        repository: exRepository.trim() || undefined,
        recordIds: recordIds.length > 0 ? recordIds : undefined,
      },
      reason: exReason.trim(),
      owner: exOwner.trim(),
      expiresAt: exExpiresAt.trim(),
      compensatingControl: exCompensating.trim() || undefined,
    });
    setExBusyId(null);

    if (!res.ok) {
      setBanner({ tone: 'error', text: `Exception request rejected: ${res.error.message}` });
      return;
    }

    setShowExceptionForm(false);
    setBanner({
      tone: 'success',
      text: `Exception ${res.data.id} requested (expires ${res.data.expiresAt}). Approval by a distinct approver is required before it overlays failures.`,
    });
    await loadControlDetail(controlDetail.control.id, viewingEvaluationId ?? undefined);
  };

  const handleExceptionAction = async (
    action: 'approve' | 'reject' | 'close',
    exceptionId: string
  ) => {
    if (!controlDetail) return;
    setExBusyId(exceptionId);
    const resolverName =
      action === 'approve'
        ? 'approveException'
        : action === 'reject'
          ? 'rejectException'
          : 'closeException';
    const payload =
      action === 'approve'
        ? { exceptionId, note: 'Approved via ControlTrace UI' }
        : {
            exceptionId,
            reason: `${action === 'reject' ? 'Rejected' : 'Closed'} via ControlTrace UI`,
          };

    const res = await callResolver<ExceptionRecord>(resolverName, payload);
    setExBusyId(null);

    if (!res.ok) {
      setBanner({ tone: 'error', text: `Exception ${action} blocked: ${res.error.message}` });
      return;
    }

    setBanner({
      tone: 'success',
      text: `Exception ${res.data.id} is now "${EXCEPTION_STATUS_LABELS[res.data.status]}". Click Run Live Recheck to update control assurance state.`,
    });
    await loadControlDetail(controlDetail.control.id, viewingEvaluationId ?? undefined);
  };

  const handleDraftRepairPlan = async () => {
    if (!controlDetail) return;
    setRepairBusy('draft');
    setConfirmResult(null);
    setConfirmChecked(false);

    const payload: Record<string, unknown> = {
      controlId: controlDetail.control.id,
      evaluationId: controlDetail.latestEvaluation?.id,
      includeConfluenceEvidencePage: repairIncludeConfluence,
    };
    if (repairProjectKey.trim()) {
      payload.targetProjectKey = repairProjectKey.trim().toUpperCase();
    }
    if (repairIncludeConfluence && repairSpaceKey.trim()) {
      payload.targetSpaceKey = repairSpaceKey.trim();
    }
    if (repairDueDate.trim()) {
      payload.dueDate = repairDueDate.trim();
    }

    const res = await callResolver<DraftRepairPlanData>('draftRepairPlan', payload);
    setRepairBusy(null);

    if (!res.ok) {
      setBanner({ tone: 'error', text: `Draft repair plan failed: ${res.error.message}` });
      return;
    }

    setDraftPlan(res.data);
    setBanner({
      tone: 'info',
      text: `Draft plan ${res.data.planId} generated (${res.data.actions.length} planned action(s)). No external writes have been made yet.`,
    });
  };

  const handleConfirmRepairPlan = async () => {
    if (!draftPlan || !confirmChecked) return;
    setRepairBusy('confirm');

    const res = await callResolver<ConfirmRepairPlanData>('confirmRepairPlan', {
      planId: draftPlan.planId,
      confirmed: true,
      confirmationNote: confirmationNote.trim() || undefined,
    });
    setRepairBusy(null);

    if (!res.ok) {
      setBanner({ tone: 'error', text: `Remediation execution failed: ${res.error.message}` });
      return;
    }

    setConfirmResult(res.data);
    setBanner({
      tone:
        res.data.overallStatus === 'completed'
          ? 'success'
          : res.data.overallStatus === 'partial_failure'
            ? 'warning'
            : 'error',
      text: `Repair plan ${res.data.planId} ${res.data.overallStatus}: ${res.data.completedCount} succeeded, ${res.data.failedCount} failed (authorized by ${res.data.authorizedBy}).`,
    });
    if (controlDetail) {
      await loadControlDetail(controlDetail.control.id, viewingEvaluationId ?? undefined);
    }
  };

  // --------------------------------------------------------------------------
  // WP10 Confluence Evidence Report Publishing Handler (F09)
  // --------------------------------------------------------------------------

  const handlePublishConfluenceEvidence = async () => {
    if (!controlDetail || !controlDetail.latestEvaluation) return;
    setPublishingConfluence(true);
    const payload: Record<string, unknown> = {
      controlId: controlDetail.control.id,
      evaluationId: controlDetail.latestEvaluation.id,
    };
    if (publishSpaceKey.trim()) payload.spaceKey = publishSpaceKey.trim();
    if (publishNote.trim()) payload.note = publishNote.trim();

    const res = await callResolver<PublishedConfluencePageResult>(
      'publishConfluenceEvidence',
      payload
    );
    setPublishingConfluence(false);

    if (!res.ok) {
      setBanner({
        tone: 'error',
        text: `Confluence publish failed: ${res.error.message}. Use Download Markdown or Printable View below as an offline fallback.`,
      });
      return;
    }

    setPublishNote('');
    const actionLabel =
      res.data.action === 'created'
        ? 'Created Confluence evidence report'
        : res.data.action === 'updated'
          ? 'Updated Confluence evidence report'
          : 'Already published for this evaluation (idempotent reuse)';
    setBanner({
      tone: 'success',
      text: `${actionLabel}: "${res.data.link.title}" (v${res.data.link.versionNumber}, space ${res.data.link.spaceKey}).`,
    });
    await loadControlDetail(controlDetail.control.id, viewingEvaluationId ?? undefined);
  };

  // --------------------------------------------------------------------------
  // WP11 Sample Pack Handlers (Install, Repair & Clean Reset — F12)
  // --------------------------------------------------------------------------

  const handleInstallSamplePack = async () => {
    if (!packProjectKey.trim()) {
      setBanner({
        tone: 'warning',
        text: 'Select a target Jira project before loading the Sample Pack.',
      });
      return;
    }

    setPackBusy('install');
    setPackResetResult(null);
    setConfirmResetPack(false);
    setBanner({
      tone: 'info',
      text: `Installing Sample Pack into Jira project ${packProjectKey}${
        packSpaceKey ? ` & Confluence space ${packSpaceKey}` : ''
      } through public services (creating real issues, links, policies, ledger PRs, and evaluating C1–C4)...`,
    });

    const payload: Record<string, unknown> = {
      projectKey: packProjectKey.trim().toUpperCase(),
    };
    if (packSpaceKey.trim()) {
      payload.confluenceSpaceKey = packSpaceKey.trim();
    }

    const res = await callResolver<PackInstallResult>('installSamplePack', payload);
    setPackBusy(null);

    if (!res.ok) {
      setBanner({
        tone: 'error',
        text: `Sample Pack install failed: ${res.error.message}`,
      });
      return;
    }

    setPackInstallResult(res.data);
    await Promise.all([loadOverview(), loadLedger(), loadPackHealth()]);

    if (res.data.verified && res.data.overallStatus === 'completed') {
      setBanner({
        tone: 'success',
        text: `Sample Pack installed and verified (${res.data.manifest.jiraIssueKeys.length} Jira issues, ${res.data.manifest.confluencePageIds.length} Confluence pages, ${res.data.manifest.controlIds.length} controls matched golden expectations).`,
      });
    } else {
      setBanner({
        tone: 'warning',
        text: `Sample pack verification failed or completed with warnings. Review the checklist and golden verification details below.`,
      });
    }
  };

  const handleResetSamplePack = async () => {
    setPackBusy('reset');
    setBanner({
      tone: 'info',
      text: 'Removing only Sample Pack manifest objects (user-owned data will not be touched)...',
    });

    const res = await callResolver<PackResetResult>('resetSamplePack');
    setPackBusy(null);
    setConfirmResetPack(false);

    if (!res.ok) {
      setBanner({
        tone: 'error',
        text: `Sample Pack reset failed: ${res.error.message}`,
      });
      return;
    }

    setPackInstallResult(null);
    setPackResetResult(res.data);
    if (selectedControlId && res.data.controlsDeleted.includes(selectedControlId)) {
      setSelectedControlId(null);
      setControlDetail(null);
    }

    await Promise.all([loadOverview(), loadLedger(), loadPackHealth()]);

    const retiredNote =
      res.data.jiraRetiredFallback.length > 0
        ? `, ${res.data.jiraRetiredFallback.length} Jira issue(s) retired with ct-pack-retired`
        : '';
    setBanner({
      tone:
        res.data.jiraFailed.length > 0 || res.data.confluenceFailed.length > 0
          ? 'warning'
          : 'success',
      text: `Sample Pack reset complete: removed ${res.data.jiraDeleted.length} Jira issue(s)${retiredNote}, ${res.data.confluenceDeleted.length} Confluence page(s), ${res.data.ledgerRecordsDeleted} ledger record(s), and ${res.data.controlsDeleted.length} control(s).`,
    });
  };

  // --------------------------------------------------------------------------
  // WP09 Evidence Ledger Handlers (Import, Manual Edit & Delete — F11)
  // --------------------------------------------------------------------------

  const handleInsertExamplePrBatch = () => {
    const projKey = workspace?.extensionProjectKey || workspace?.projects[0]?.key || 'KAN';
    const now = new Date();
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
    const example = [
      {
        changeId: 'PR-101',
        repository: 'identity-service',
        title: 'Harden OAuth callback token validation',
        author: workspace?.actor.displayName || 'dev-alice',
        changedPaths: ['auth/oauth/callback.ts'],
        linkedJiraKeys: [`${projKey}-1`],
        approvals: [
          {
            by: 'priya-sec',
            group: 'security-reviewers',
            at: twoHoursAgo,
          },
        ],
        checks: [{ name: 'ci-security', status: 'pass' }],
        mergedAt: oneHourAgo,
      },
      {
        changeId: 'PR-102',
        repository: 'identity-service',
        title: 'Emergency login fallback patch (missing link & approval)',
        author: 'dev-bob',
        changedPaths: ['auth/login/fallback.ts'],
        linkedJiraKeys: [],
        approvals: [],
        checks: [{ name: 'ci-security', status: 'fail' }],
        mergedAt: oneHourAgo,
      },
    ];
    setImportJsonText(JSON.stringify(example, null, 2));
  };

  const handleImportLedgerJson = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!importLedgerId.trim() || !importJsonText.trim()) {
      setBanner({ tone: 'warning', text: 'Provide both a ledger ID and JSON payload.' });
      return;
    }
    setLedgerBusy('import');
    const res = await callResolver<LedgerImportResult>('importLedgerJson', {
      ledgerId: importLedgerId.trim(),
      jsonText: importJsonText,
      mode: 'imported',
    });
    setLedgerBusy(null);
    if (!res.ok) {
      setBanner({ tone: 'error', text: `Ledger import failed: ${res.error.message}` });
      return;
    }
    setBanner({
      tone: 'success',
      text: `Imported into "${res.data.ledgerId}": ${res.data.importedCount} created, ${res.data.updatedCount} updated (mode: imported).`,
    });
    await loadLedger(selectedLedgerFilter || undefined);
  };

  const openManualEditorForRecord = (env?: LedgerRecordEnvelope) => {
    if (!env) {
      const projKey = workspace?.extensionProjectKey || workspace?.projects[0]?.key || 'KAN';
      setManualLedgerId(selectedLedgerFilter || importLedgerId || 'auth-changes');
      setManualChangeId(`PR-${Math.floor(200 + Math.random() * 700)}`);
      setManualRepo('identity-service');
      setManualTitle('');
      setManualPaths('auth/session.ts');
      setManualJiraKeys(`${projKey}-1`);
      const nowIso = new Date().toISOString().slice(0, 19) + 'Z';
      const earlierIso = new Date(Date.now() - 60 * 60 * 1000).toISOString().slice(0, 19) + 'Z';
      setManualMergedAt(nowIso);
      setManualExceptionId('');
      setManualSourceUrl('');
      setManualApprovalMode('approved');
      setManualApprovalBy('priya-sec');
      setManualApprovalGroup('security-reviewers');
      setManualApprovalAt(earlierIso);
      setManualCheckMode('pass');
      setManualCheckName('ci-security');
      setShowManualForm(true);
      return;
    }

    const rec = env.record;
    setManualLedgerId(env.ledgerId);
    setManualChangeId(rec.changeId || env.recordId);
    setManualRepo(rec.repository || 'identity-service');
    setManualTitle(rec.title || '');
    setManualPaths((rec.changedPaths || []).join(', '));
    setManualJiraKeys((rec.linkedJiraKeys || []).join(', '));
    setManualMergedAt(rec.mergedAt || new Date().toISOString().slice(0, 19) + 'Z');
    setManualExceptionId(rec.exceptionId || '');
    setManualSourceUrl(rec.provenance.sourceUrl || '');

    if (rec.approvals === undefined) {
      setManualApprovalMode('omit');
    } else if (rec.approvals.length === 0) {
      setManualApprovalMode('none');
    } else {
      setManualApprovalMode('approved');
      setManualApprovalBy(rec.approvals[0]?.by || 'priya-sec');
      setManualApprovalGroup(rec.approvals[0]?.group || 'security-reviewers');
      setManualApprovalAt(rec.approvals[0]?.at || '');
    }

    if (!rec.checks || rec.checks.length === 0) {
      setManualCheckMode('omit');
      setManualCheckName('ci-security');
    } else {
      setManualCheckMode(rec.checks[0]?.status || 'pass');
      setManualCheckName(rec.checks[0]?.name || 'ci-security');
    }

    setShowManualForm(true);
  };

  const handleSaveManualRecord = async (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !manualLedgerId.trim() ||
      !manualChangeId.trim() ||
      !manualRepo.trim() ||
      !manualTitle.trim()
    ) {
      setBanner({
        tone: 'warning',
        text: 'Ledger ID, Change ID, Repository, and Title are required.',
      });
      return;
    }

    const changedPaths = manualPaths
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    const linkedJiraKeys = manualJiraKeys
      .split(',')
      .map((k) => k.trim().toUpperCase())
      .filter(Boolean);

    const recordPayload: Record<string, unknown> = {
      kind: 'change',
      changeId: manualChangeId.trim(),
      repository: manualRepo.trim(),
      title: manualTitle.trim(),
      changedPaths,
      linkedJiraKeys,
    };

    if (manualMergedAt.trim()) recordPayload.mergedAt = manualMergedAt.trim();
    if (manualExceptionId.trim()) recordPayload.exceptionId = manualExceptionId.trim();
    if (manualSourceUrl.trim()) recordPayload.sourceUrl = manualSourceUrl.trim();

    if (manualApprovalMode === 'none') {
      recordPayload.approvals = [];
    } else if (manualApprovalMode === 'approved') {
      recordPayload.approvals = [
        {
          by: manualApprovalBy.trim() || 'sec-reviewer',
          group: manualApprovalGroup.trim() || undefined,
          at: manualApprovalAt.trim() || undefined,
        },
      ];
    }

    if (manualCheckMode !== 'omit') {
      recordPayload.checks = [
        {
          name: manualCheckName.trim() || 'ci-security',
          status: manualCheckMode,
        },
      ];
    }

    setLedgerBusy('manual');
    const res = await callResolver<LedgerRecordEnvelope>('upsertManualLedgerRecord', {
      ledgerId: manualLedgerId.trim(),
      record: recordPayload,
    });
    setLedgerBusy(null);

    if (!res.ok) {
      setBanner({ tone: 'error', text: `Could not save manual record: ${res.error.message}` });
      return;
    }

    setShowManualForm(false);
    setBanner({
      tone: 'success',
      text: `Saved "${res.data.recordId}" in "${res.data.ledgerId}" (mode: manual, edited by ${res.data.record.provenance.editedBy ?? 'you'}). Run Live Recheck on C2 controls to see the diff.`,
    });
    await loadLedger(selectedLedgerFilter || undefined);
  };

  const handleDeleteLedgerRecord = async (ledgerId: string, recordId: string) => {
    setLedgerBusy('delete');
    const res = await callResolver<{ deleted: boolean }>('deleteLedgerRecord', {
      ledgerId,
      recordId,
    });
    setLedgerBusy(null);
    if (!res.ok) {
      setBanner({ tone: 'error', text: `Delete failed: ${res.error.message}` });
      return;
    }
    setBanner({ tone: 'success', text: `Deleted "${recordId}" from ledger "${ledgerId}".` });
    await loadLedger(selectedLedgerFilter || undefined);
  };

  const handleDeleteLedger = async (ledgerId: string) => {
    setLedgerBusy('delete');
    const res = await callResolver<{ deletedCount: number }>('deleteLedger', { ledgerId });
    setLedgerBusy(null);
    setConfirmDeleteLedgerId(null);
    if (!res.ok) {
      setBanner({ tone: 'error', text: `Delete ledger failed: ${res.error.message}` });
      return;
    }
    if (selectedLedgerFilter === ledgerId) {
      setSelectedLedgerFilter('');
    }
    setBanner({
      tone: 'success',
      text: `Deleted ledger "${ledgerId}" (${res.data.deletedCount} record(s)).`,
    });
    await loadLedger();
  };

  // --------------------------------------------------------------------------
  // Control Builder Payload Assembly
  // --------------------------------------------------------------------------

  const switchBuilderMode = (nextMode: BuilderMode) => {
    setBuilderMode(nextMode);
    setScopePreview(null);
    setDryRunResult(null);
    if (nextMode === 'change') {
      setBuilderName('Production auth changes require Jira link and pre-merge approval');
      setBuilderStatement(
        'Every sensitive auth code change in the Evidence Ledger must link to a live Jira issue, have pre-merge approval from security-reviewers, and pass required CI checks.'
      );
      setBuilderSeverity('critical');
    } else if (nextMode === 'confluence') {
      setBuilderName('Security policies have named owners and annual review');
      setBuilderStatement(
        'Every Confluence policy page in scope must have an owner:<name> label and be reviewed within the configured freshness window.'
      );
      setBuilderSeverity('high');
    } else {
      setBuilderName('Critical security issues are owned and scheduled');
      setBuilderStatement(
        'Every in-scope security issue must have an assigned owner, a due date, and meet its target due date.'
      );
      setBuilderSeverity('high');
    }
  };

  const buildCandidatePayload = () => {
    if (builderMode === 'confluence') {
      const labels = builderConfluenceLabels
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const parsedMaxAge = Number(builderPolicyMaxAgeDays);
      const safeMaxAgeDays = Number.isFinite(parsedMaxAge)
        ? Math.max(0, Math.floor(parsedMaxAge))
        : 365;

      const activeConfluenceRules = builderConfluenceRules
        .filter((r) => r.enabled)
        .map((r) => {
          const params: Record<string, string | number | boolean | string[]> = { ...r.params };
          if (r.type === 'freshness') {
            params.maxAgeDays = safeMaxAgeDays;
          }
          return {
            id: r.id,
            type: r.type,
            label: r.label,
            severity: r.severity,
            appliesTo: 'confluence_page' as const,
            params,
          };
        });

      return {
        name: builderName.trim(),
        statement: builderStatement.trim(),
        owner: builderOwner.trim() || undefined,
        severity: builderSeverity,
        reviewWindowDays: Math.max(0, Number(builderWindowDays) || 30),
        scope: {
          confluence: {
            spaceKeys: builderConfluenceSpaceKey ? [builderConfluenceSpaceKey] : [],
            labels: labels.length > 0 ? labels : undefined,
          },
          maxRecords: Math.max(1, Math.min(2000, Number(builderMaxRecords) || 200)),
        },
        rules: {
          op: builderGroupOp,
          min: builderGroupOp === 'at_least' ? Math.max(1, builderGroupMin) : undefined,
          children: activeConfluenceRules,
        },
        allowEmptyPopulation: builderAllowEmpty,
      };
    }

    if (builderMode === 'change') {
      const repos = builderRepos
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const pathPatterns = builderPathPatterns
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const activeChangeRules = builderChangeRules
        .filter((r) => r.enabled)
        .map((r) => {
          const params: Record<string, string | number | boolean | string[]> = { ...r.params };
          if (r.type === 'reviewer_approval' || r.type === 'approval_before_merge') {
            if (builderReviewerGroup.trim()) {
              params.group = builderReviewerGroup.trim();
            } else {
              delete params.group;
            }
          }
          if (r.type === 'linked_issue_required') {
            if (builderRequiredJiraLabel.trim()) {
              params.label = builderRequiredJiraLabel.trim();
            } else {
              delete params.label;
            }
          }
          return {
            id: r.id,
            type: r.type,
            label: r.label,
            severity: r.severity,
            appliesTo: 'change' as const,
            params,
          };
        });

      return {
        name: builderName.trim(),
        statement: builderStatement.trim(),
        owner: builderOwner.trim() || undefined,
        severity: builderSeverity,
        reviewWindowDays: Math.max(0, Number(builderWindowDays) || 30),
        scope: {
          jira: builderProjectKey ? { projects: [builderProjectKey] } : undefined,
          ledger: {
            recordTypes: ['pull_request'],
            repositories: repos.length > 0 ? repos : undefined,
          },
          pathPatterns: pathPatterns.length > 0 ? pathPatterns : undefined,
          maxRecords: Math.max(1, Math.min(2000, Number(builderMaxRecords) || 200)),
        },
        rules: {
          op: builderGroupOp,
          min: builderGroupOp === 'at_least' ? Math.max(1, builderGroupMin) : undefined,
          children: activeChangeRules,
        },
        allowEmptyPopulation: builderAllowEmpty,
      };
    }

    const activeRules = builderRules
      .filter((r) => r.enabled)
      .map((r) => ({
        id: r.id,
        type: r.type,
        label: r.label,
        severity: r.severity,
        appliesTo: 'jira_issue' as const,
        params: r.params,
      }));

    const populationFilter = builderPriorityFilter.trim()
      ? [{ field: 'priority', op: 'eq' as const, value: builderPriorityFilter.trim() }]
      : undefined;

    return {
      name: builderName.trim(),
      statement: builderStatement.trim(),
      owner: builderOwner.trim() || undefined,
      severity: builderSeverity,
      reviewWindowDays: Math.max(0, Number(builderWindowDays) || 30),
      scope: {
        jira: {
          projects: builderProjectKey ? [builderProjectKey] : [],
          issueTypes: builderIssueTypes.length > 0 ? builderIssueTypes : undefined,
          jql: builderExtraJql.trim() || undefined,
        },
        populationFilter,
        maxRecords: Math.max(1, Math.min(2000, Number(builderMaxRecords) || 200)),
      },
      rules: {
        op: builderGroupOp,
        min: builderGroupOp === 'at_least' ? Math.max(1, builderGroupMin) : undefined,
        children: activeRules,
      },
      allowEmptyPopulation: builderAllowEmpty,
    };
  };

  const handlePreviewScope = async () => {
    if (!builderProjectKey) {
      setBanner({ tone: 'warning', text: 'Select a Jira project first.' });
      return;
    }
    setBuilderBusy('preview');
    setScopePreview(null);
    const candidate = buildCandidatePayload();
    const res = await callResolver<ScopePreviewData>('previewJiraScope', {
      scope: candidate.scope.jira,
      populationFilter: candidate.scope.populationFilter,
      maxRecords: candidate.scope.maxRecords,
      previewLimit: 6,
    });
    setBuilderBusy(null);
    if (res.ok) {
      setScopePreview(res.data);
      if (!res.data.ok && res.data.error) {
        setBanner({ tone: 'error', text: `Scope preview error: ${res.data.error.message}` });
      }
    } else {
      setBanner({ tone: 'error', text: `Scope preview failed: ${res.error.message}` });
    }
  };

  const handleDryRun = async () => {
    const candidate = buildCandidatePayload();
    if (candidate.rules.children.length === 0) {
      setBanner({ tone: 'warning', text: 'Enable at least one rule before dry-run.' });
      return;
    }
    setBuilderBusy('dryrun');
    setDryRunResult(null);
    const res = await callResolver<DryRunData>('dryRunControl', {
      control: candidate,
      maxPreviewRecords: 50,
    });
    setBuilderBusy(null);
    if (res.ok) {
      setDryRunResult(res.data);
    } else {
      setBanner({ tone: 'error', text: `Dry-run failed: ${res.error.message}` });
    }
  };

  const handleCreateControl = async (e: React.FormEvent) => {
    e.preventDefault();
    const candidate = buildCandidatePayload();
    if (builderMode === 'jira' && !builderProjectKey) {
      setBanner({ tone: 'warning', text: 'Select a Jira project first.' });
      return;
    }
    if (builderMode === 'confluence' && !builderConfluenceSpaceKey) {
      setBanner({ tone: 'warning', text: 'Select a Confluence space first.' });
      return;
    }
    if (candidate.rules.children.length === 0) {
      setBanner({ tone: 'warning', text: 'Enable at least one rule before saving.' });
      return;
    }

    setBuilderBusy('save');
    const res = await callResolver<{ control: Control; ruleDescription: string }>(
      'createControl',
      candidate
    );
    setBuilderBusy(null);

    if (res.ok) {
      setBanner({
        tone: 'success',
        text: `Control "${res.data.control.name}" saved (v${res.data.control.version}). Running initial live evaluation...`,
      });
      await loadOverview();
      setSelectedControlId(res.data.control.id);
      setActiveTab('detail');
      await handleRunEvaluation(res.data.control.id);
    } else {
      setBanner({ tone: 'error', text: `Could not create control: ${res.error.message}` });
    }
  };

  const handleExportAudit = async () => {
    const res = await callResolver<{ filename: string; json: string }>(
      'exportAuditJson',
      auditControlFilter ? { controlId: auditControlFilter } : {}
    );
    if (!res.ok) {
      setBanner({ tone: 'error', text: `Audit export failed: ${res.error.message}` });
      return;
    }
    setExportedAuditJson(res.data.json);
    triggerFileDownload(res.data.filename, res.data.json, 'application/json');
  };

  // --------------------------------------------------------------------------
  // Computed Summary Metrics
  // --------------------------------------------------------------------------

  const summary = useMemo(() => {
    let ready = 0;
    let attention = 0;
    let incomplete = 0;
    let openFindings = 0;

    for (const item of controls) {
      openFindings += item.activeFindingCount;
      const st = item.latestEvaluation?.state;
      if (st === 'ready_for_review') ready += 1;
      else if (st === 'degraded' || st === 'at_risk') attention += 1;
      else if (st === 'blocked' || st === 'insufficient_evidence') incomplete += 1;
    }
    return { total: controls.length, ready, attention, incomplete, openFindings };
  }, [controls]);

  // --------------------------------------------------------------------------
  // Render
  // --------------------------------------------------------------------------

  return (
    <div className="ct-root">
      <style>{APP_STYLES}</style>

      {/* Evidence Inspection Slide-Over Drawer (WP13C / F06) */}
      <EvidenceDrawer
        record={inspectedRecord}
        checks={controlDetail?.latestEvaluation?.checks ?? []}
        findings={controlDetail?.latestEvaluation?.findings ?? []}
        triage={controlDetail?.triage ?? {}}
        onClose={() => setInspectedRecordId(null)}
        onSelectFindingForTriage={(finding) =>
          openTriageEditor(finding, controlDetail?.triage?.[finding.key])
        }
      />

      {/* Top Header */}
      <header className="ct-header">
        <div>
          <div className="ct-brand-row">
            <span className="ct-logo">CT</span>
            <div>
              <h1 className="ct-title">ControlTrace</h1>
              <p className="ct-subtitle">
                Deterministic security control readiness &amp; evidence verification inside Jira
              </p>
            </div>
          </div>
        </div>

        <div className="ct-header-meta">
          {workspace ? (
            <>
              <span
                className={`ct-pill ${workspace.jiraConnected ? 'ct-pill-pass' : 'ct-pill-fail'}`}
              >
                {workspace.jiraConnected ? 'Live Jira Connected' : 'Jira Restricted'}
              </span>
              <span
                className={`ct-pill ${
                  workspace.confluenceConnected ? 'ct-pill-pass' : 'ct-pill-warn'
                }`}
                title={workspace.confluenceError || 'Confluence Cloud REST v2 ready'}
              >
                {workspace.confluenceConnected
                  ? `Confluence Connected (${workspace.confluenceSpaces.length} space${
                      workspace.confluenceSpaces.length === 1 ? '' : 's'
                    })`
                  : 'Confluence Unavailable'}
              </span>
              <span className="ct-pill ct-pill-neutral">
                User: {workspace.actor.displayName}
              </span>
              {workspace.extensionProjectKey && (
                <span className="ct-pill ct-pill-neutral">
                  Project: {workspace.extensionProjectKey}
                </span>
              )}
            </>
          ) : (
            <span className="ct-pill ct-pill-neutral">Connecting to Jira...</span>
          )}
        </div>
      </header>

      {/* Mandatory Non-Certification Readiness Notice */}
      <div className="ct-disclaimer">
        ControlTrace provides deterministic readiness evidence for human review. It is not a
        certification and does not guarantee compliance.
      </div>

      {/* Jira Connection Error (Graceful Degradation) */}
      {workspace && !workspace.jiraConnected && workspace.jiraError && (
        <div className="ct-banner ct-banner-error">
          <strong>Live Jira access unavailable:</strong> {workspace.jiraError}
        </div>
      )}

      {/* Action Feedback Banner */}
      {banner && (
        <div className={`ct-banner ct-banner-${banner.tone}`}>
          <span>{banner.text}</span>
          <button
            type="button"
            className="ct-btn-link"
            onClick={() => setBanner(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Active Async Job Progress Bar */}
      {activeJob && (activeJob.status === 'queued' || activeJob.status === 'running') && (
        <div className="ct-job-bar">
          <div>
            <strong>Evaluation in progress</strong> ({activeJob.pagesRead} page(s) read,{' '}
            {activeJob.recordsCollected} record(s) collected)
          </div>
          <button
            type="button"
            className="ct-btn ct-btn-secondary"
            disabled={activeJob.cancelRequested}
            onClick={() => void handleCancelJob(activeJob.jobId)}
          >
            {activeJob.cancelRequested ? 'Cancelling...' : 'Cancel Run'}
          </button>
        </div>
      )}

      {/* Failed Resumable Job Prompt */}
      {activeJob && activeJob.status === 'failed' && activeJob.recordsCollected > 0 && (
        <div className="ct-job-bar ct-job-bar-warn">
          <div>
            <strong>Previous run paused after page {activeJob.pagesRead}:</strong>{' '}
            {activeJob.error ?? 'Transient error'}
          </div>
          <button
            type="button"
            className="ct-btn ct-btn-primary"
            onClick={() => void handleResumeJob(activeJob.jobId)}
          >
            Resume From Cursor
          </button>
        </div>
      )}

      {/* Navigation Tabs */}
      <nav className="ct-tabs" aria-label="ControlTrace sections">
        <button
          type="button"
          className={`ct-tab ${activeTab === 'setup' ? 'ct-tab-active' : ''}`}
          onClick={() => {
            setActiveTab('setup');
            void loadPackHealth();
          }}
        >
          Start &amp; Setup
        </button>
        <button
          type="button"
          className={`ct-tab ${activeTab === 'overview' ? 'ct-tab-active' : ''}`}
          onClick={() => {
            setActiveTab('overview');
            void loadOverview();
          }}
        >
          Controls ({controls.length})
        </button>
        <button
          type="button"
          className={`ct-tab ${activeTab === 'detail' ? 'ct-tab-active' : ''}`}
          disabled={!selectedControlId}
          onClick={() => setActiveTab('detail')}
        >
          Control Detail
        </button>
        <button
          type="button"
          className={`ct-tab ${activeTab === 'create' ? 'ct-tab-active' : ''}`}
          onClick={() => {
            setActiveTab('create');
            if (!metadata && builderProjectKey) {
              void loadProjectMetadata(builderProjectKey);
            }
          }}
        >
          + Create Control
        </button>
        <button
          type="button"
          className={`ct-tab ${activeTab === 'ledger' ? 'ct-tab-active' : ''}`}
          onClick={() => {
            setActiveTab('ledger');
            void loadLedger(selectedLedgerFilter || undefined);
          }}
        >
          Evidence Ledger ({ledgers.reduce((sum, l) => sum + l.recordCount, 0)})
        </button>
        <button
          type="button"
          className={`ct-tab ${activeTab === 'audit' ? 'ct-tab-active' : ''}`}
          onClick={() => {
            setActiveTab('audit');
            void loadAudit(auditControlFilter || undefined);
          }}
        >
          Audit Trail
        </button>
      </nav>

      {/* ================================================================== */}
      {/* TAB 0: START SCREEN & SAMPLE PACK SETUP (WP11 F01 & F12)           */}
      {/* ================================================================== */}
      {activeTab === 'setup' && (
        <section className="ct-section">
          {/* F01 Three-Path Onboarding Router */}
          <div className="ct-card">
            <div className="ct-card-head">
              <div>
                <h2>Welcome to ControlTrace</h2>
                <p className="ct-small ct-muted">
                  A security control turns a written policy into explicit, testable rules evaluated
                  deterministically against live Jira, live Confluence, and user-owned evidence.
                  Choose how you want to start:
                </p>
              </div>
              {controls.length > 0 && (
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary"
                  onClick={() => setActiveTab('overview')}
                >
                  View {controls.length} Active Control{controls.length === 1 ? '' : 's'} →
                </button>
              )}
            </div>

            <div className="ct-path-grid">
              <div className="ct-path-card">
                <span className="ct-pill ct-pill-neutral">Fast Path · ~3 mins</span>
                <h3>1. Load Sample Pack</h3>
                <p className="ct-small ct-muted">
                  Install real Jira issues, Confluence policy pages, Evidence Ledger PRs, and
                  controls C1–C4 through the public services. Idempotent and cleanly resettable.
                </p>
                <button
                  type="button"
                  className="ct-btn ct-btn-primary ct-btn-xs ct-mt-8"
                  disabled={packBusy !== null || !packProjectKey}
                  onClick={() => void handleInstallSamplePack()}
                >
                  {packBusy === 'install'
                    ? 'Installing Pack...'
                    : packHealth?.installed
                      ? 'Verify / Repair Sample Pack'
                      : 'Load Sample Pack Below'}
                </button>
              </div>

              <div className="ct-path-card">
                <span className="ct-pill ct-pill-pass">Engine Path · Live Jira</span>
                <h3>2. Evaluate My Jira Project</h3>
                <p className="ct-small ct-muted">
                  Pick any Jira project on this site, preview exact matched issue counts, dry-run
                  your declarative rules, and run live verification without any sample data.
                </p>
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary ct-btn-xs ct-mt-8"
                  onClick={() => {
                    switchBuilderMode('jira');
                    setActiveTab('create');
                    if (!metadata && builderProjectKey) {
                      void loadProjectMetadata(builderProjectKey);
                    }
                  }}
                >
                  Create Control on My Project →
                </button>
              </div>

              <div className="ct-path-card">
                <span className="ct-pill ct-pill-warn">Cross-System · Evidence Ledger</span>
                <h3>3. Import Evidence</h3>
                <p className="ct-small ct-muted">
                  Paste pull-request or access-review JSON bundles (or enter records manually) to
                  cross-verify against live Jira tickets with transparent provenance and confidence.
                </p>
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary ct-btn-xs ct-mt-8"
                  onClick={() => {
                    setActiveTab('ledger');
                    void loadLedger();
                  }}
                >
                  Open Evidence Ledger →
                </button>
              </div>
            </div>
          </div>

          {/* F12 Declarative Sample Pack Installer, Health Check & Clean Reset */}
          <div className="ct-card ct-plan-box">
            <div className="ct-card-head">
              <div>
                <div className="ct-control-title-row">
                  <h2>Identity &amp; Security Sample Pack v1</h2>
                  {packHealth?.installed ? (
                    <span
                      className={`ct-pill ${
                        packHealth.healthy ? 'ct-pill-pass' : 'ct-pill-warn'
                      }`}
                    >
                      {packHealth.healthy ? 'Installed & Healthy' : 'Installed — Repair Available'}
                    </span>
                  ) : (
                    <span className="ct-pill ct-pill-neutral">Not Installed</span>
                  )}
                </div>
                <p className="ct-small ct-muted ct-mt-4">
                  Sample data: these records are created by the Sample Pack through public services
                  (labeled <code>ct-pack-v1</code>). They are evaluated by the exact same engine as
                  your own data.
                </p>
              </div>
              <button
                type="button"
                className="ct-btn ct-btn-secondary ct-btn-xs"
                disabled={packBusy !== null}
                onClick={() => void loadPackHealth()}
              >
                {packBusy === 'health' ? 'Checking...' : 'Check Pack Health'}
              </button>
            </div>

            <div className="ct-form-grid">
              <label className="ct-field">
                <span>Target Jira Project (existing project; empty project recommended)</span>
                <select
                  value={packProjectKey}
                  disabled={packBusy !== null}
                  onChange={(e) => setPackProjectKey(e.target.value)}
                >
                  <option value="">Select a Jira project...</option>
                  {(workspace?.projects ?? []).map((p) => (
                    <option key={p.key} value={p.key}>
                      {p.key} — {p.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="ct-field">
                <span>Target Confluence Space (for C3 policy pages, optional)</span>
                <select
                  value={packSpaceKey}
                  disabled={packBusy !== null || !workspace?.confluenceConnected}
                  onChange={(e) => setPackSpaceKey(e.target.value)}
                >
                  <option value="">
                    {workspace?.confluenceConnected
                      ? 'Auto-select first accessible space'
                      : 'Confluence unavailable (C1, C2 & C4 still install)'}
                  </option>
                  {(workspace?.confluenceSpaces ?? []).map((sp) => (
                    <option key={sp.id} value={sp.key}>
                      {sp.key} — {sp.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="ct-btn-row ct-mt-12">
              <button
                type="button"
                className="ct-btn ct-btn-primary"
                disabled={packBusy !== null || !packProjectKey}
                onClick={() => void handleInstallSamplePack()}
              >
                {packBusy === 'install'
                  ? 'Installing & Verifying...'
                  : packHealth?.installed
                    ? packHealth.healthy
                      ? 'Re-Verify Sample Pack (Idempotent)'
                      : 'Repair Missing Pack Objects'
                    : 'Load Sample Pack (1-Click)'}
              </button>

              {packHealth?.installed && !confirmResetPack && (
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary"
                  disabled={packBusy !== null}
                  onClick={() => setConfirmResetPack(true)}
                >
                  Reset Sample Pack
                </button>
              )}
            </div>

            {/* Confirmed Manifest-Scoped Reset Prompt (Section 14.4 Copy Deck) */}
            {confirmResetPack && packHealth?.manifest && (
              <div className="ct-inline-panel ct-mt-12">
                <div className="ct-bold">Confirm Sample Pack Reset</div>
                <p className="ct-small ct-muted ct-mt-4">
                  This removes{' '}
                  <strong>{packHealth.manifest.jiraIssueKeys.length} Jira issues</strong> and{' '}
                  <strong>{packHealth.manifest.confluencePageIds.length} Confluence pages</strong>{' '}
                  created by the Sample Pack (plus {packHealth.manifest.controlIds.length} pack
                  controls and {packHealth.ledgerRecordCount} pack ledger records). Your own data is
                  not touched.
                </p>
                <div className="ct-btn-row ct-mt-8">
                  <button
                    type="button"
                    className="ct-btn ct-btn-danger ct-btn-xs"
                    disabled={packBusy !== null}
                    onClick={() => void handleResetSamplePack()}
                  >
                    {packBusy === 'reset' ? 'Resetting...' : 'Yes, Remove Pack Objects Only'}
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn-secondary ct-btn-xs"
                    disabled={packBusy !== null}
                    onClick={() => setConfirmResetPack(false)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {/* Manifest & Health Summary */}
            {packHealth?.installed && packHealth.manifest && (
              <div className="ct-subbox ct-mt-12">
                <div className="ct-small">
                  <strong>
                    Manifest ({packHealth.manifest.packId} v{packHealth.manifest.packVersion}):
                  </strong>{' '}
                  Project <strong>{packHealth.manifest.projectKey}</strong>
                  {packHealth.manifest.confluenceSpaceKey
                    ? ` · Space ${packHealth.manifest.confluenceSpaceKey}`
                    : ''}{' '}
                  · {packHealth.manifest.jiraIssueKeys.length} Jira issues ·{' '}
                  {packHealth.manifest.confluencePageIds.length} Confluence pages ·{' '}
                  {packHealth.ledgerRecordCount} ledger PRs ·{' '}
                  {packHealth.manifest.controlIds.length} controls · Installed{' '}
                  {formatDateTime(packHealth.manifest.installedAt)} by{' '}
                  {packHealth.manifest.installedBy}
                </div>
                {packHealth.notes.length > 0 && (
                  <ul className="ct-list ct-small ct-muted ct-mt-4">
                    {packHealth.notes.map((n, i) => (
                      <li key={i}>{n}</li>
                    ))}
                  </ul>
                )}
                {packHealth.missingJiraKeys.length > 0 && (
                  <div className="ct-small ct-text-fail ct-mt-4">
                    Missing Jira issue(s): {packHealth.missingJiraKeys.join(', ')}
                  </div>
                )}
                {packHealth.missingConfluencePageIds.length > 0 && (
                  <div className="ct-small ct-text-fail ct-mt-4">
                    Missing Confluence page(s): {packHealth.missingConfluencePageIds.join(', ')}
                  </div>
                )}
                {packHealth.missingControlIds.length > 0 && (
                  <div className="ct-small ct-text-fail ct-mt-4">
                    Missing control(s): {packHealth.missingControlIds.join(', ')}
                  </div>
                )}
              </div>
            )}

            {/* Install Step Checklist & Golden Verification Report */}
            {packInstallResult && (
              <div className="ct-mt-12">
                <div className="ct-card-head">
                  <h3>Installation Checklist &amp; Golden Verification</h3>
                  <span
                    className={`ct-pill ${
                      packInstallResult.verified ? 'ct-pill-pass' : 'ct-pill-fail'
                    }`}
                  >
                    {packInstallResult.verified
                      ? 'Golden Verification Passed'
                      : 'Sample Pack Verification Failed'}
                  </span>
                </div>

                {packInstallResult.usesLabelCriticalityFallback && (
                  <div className="ct-banner ct-banner-info">
                    Project {packInstallResult.projectKey} does not expose a &ldquo;Critical&rdquo;
                    priority on its create screen — C1 automatically adapted to use the{' '}
                    <code>sev-critical</code> label filter.
                  </div>
                )}

                <div className="ct-table-wrap">
                  <table className="ct-table">
                    <thead>
                      <tr>
                        <th>Step</th>
                        <th>Status</th>
                        <th>Details</th>
                      </tr>
                    </thead>
                    <tbody>
                      {packInstallResult.steps.map((st) => (
                        <tr key={st.id}>
                          <td className="ct-bold">{st.label}</td>
                          <td>
                            <span
                              className={`ct-pill ${
                                st.status === 'done'
                                  ? 'ct-pill-pass'
                                  : st.status === 'failed'
                                    ? 'ct-pill-fail'
                                    : st.status === 'reused'
                                      ? 'ct-pill-neutral'
                                      : 'ct-pill-warn'
                              }`}
                            >
                              {st.status}
                            </span>
                          </td>
                          <td className="ct-small ct-muted">{st.detail}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {packInstallResult.verifications.length > 0 && (
                  <div className="ct-table-wrap ct-mt-12">
                    <table className="ct-table">
                      <thead>
                        <tr>
                          <th>Control</th>
                          <th>Golden Match</th>
                          <th>Actual Evaluation</th>
                          <th>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {packInstallResult.verifications.map((v) => (
                          <tr key={v.controlId}>
                            <td className="ct-bold">{v.controlName}</td>
                            <td>
                              <span
                                className={`ct-pill ${
                                  v.matched ? 'ct-pill-pass' : 'ct-pill-fail'
                                }`}
                              >
                                {v.matched ? 'Verified' : 'Mismatch'}
                              </span>
                            </td>
                            <td className="ct-small">
                              <div>{v.actualSummary}</div>
                              {!v.matched && (
                                <div className="ct-text-fail ct-mt-4">
                                  Expected: {v.expectedSummary} ({v.mismatchReasons.join(' ')})
                                </div>
                              )}
                            </td>
                            <td>
                              <button
                                type="button"
                                className="ct-btn ct-btn-secondary ct-btn-xs"
                                onClick={() => void openControl(v.controlId)}
                              >
                                Inspect →
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {/* Reset Summary */}
            {packResetResult && packResetResult.hadManifest && (
              <div className="ct-subbox ct-mt-12">
                <strong>Reset Summary:</strong> Deleted {packResetResult.jiraDeleted.length} Jira
                issue(s)
                {packResetResult.jiraRetiredFallback.length > 0
                  ? ` (retired ${packResetResult.jiraRetiredFallback.length} with ct-pack-retired)`
                  : ''}
                , {packResetResult.confluenceDeleted.length} Confluence page(s),{' '}
                {packResetResult.ledgerRecordsDeleted} ledger record(s), and{' '}
                {packResetResult.controlsDeleted.length} control(s).
              </div>
            )}
          </div>
        </section>
      )}

      {/* ================================================================== */}
      {/* TAB 1: OVERVIEW DASHBOARD                                          */}
      {/* ================================================================== */}
      {activeTab === 'overview' && (
        <section className="ct-section">
          <div className="ct-kpi-grid">
            <div className="ct-kpi">
              <span className="ct-kpi-label">Configured Controls</span>
              <span className="ct-kpi-value">{summary.total}</span>
            </div>
            <div className="ct-kpi">
              <span className="ct-kpi-label">Ready for Review</span>
              <span className="ct-kpi-value ct-text-pass">{summary.ready}</span>
            </div>
            <div className="ct-kpi">
              <span className="ct-kpi-label">Degraded / At Risk</span>
              <span className="ct-kpi-value ct-text-fail">{summary.attention}</span>
            </div>
            <div className="ct-kpi">
              <span className="ct-kpi-label">Open Findings</span>
              <span className="ct-kpi-value">{summary.openFindings}</span>
            </div>
          </div>

          <div className="ct-card">
            <div className="ct-card-head">
              <h2>Monitored Security Controls</h2>
              <div className="ct-btn-row">
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary"
                  onClick={() => void loadOverview()}
                >
                  Refresh
                </button>
                <button
                  type="button"
                  className="ct-btn ct-btn-primary"
                  onClick={() => setActiveTab('create')}
                >
                  + New Control
                </button>
              </div>
            </div>

            {loadingWorkspace ? (
              <p className="ct-muted">Loading Jira workspace and controls...</p>
            ) : controls.length === 0 ? (
              <div className="ct-empty">
                <h3>No controls configured yet</h3>
                <p className="ct-muted">
                  Create your first live Jira control using real projects, issue types, and
                  declarative rules — preview the exact scope before saving, or load the 1-click
                  Sample Pack.
                </p>
                <div className="ct-btn-row" style={{ justifyContent: 'center' }}>
                  <button
                    type="button"
                    className="ct-btn ct-btn-primary"
                    onClick={() => setActiveTab('setup')}
                  >
                    Load 1-Click Sample Pack
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn-secondary"
                    onClick={() => setActiveTab('create')}
                  >
                    Create Your First Control
                  </button>
                </div>
              </div>
            ) : (
              <div className="ct-control-list">
                {controls.map((item) => {
                  const ev = item.latestEvaluation;
                  const isBusy = busyControlId === item.control.id;
                  return (
                    <div key={item.control.id} className="ct-control-row">
                      <div className="ct-control-main">
                        <div className="ct-control-title-row">
                          <button
                            type="button"
                            className="ct-control-name-btn"
                            onClick={() => void openControl(item.control.id)}
                          >
                            {item.control.name}
                          </button>
                          <span className="ct-version-tag">v{item.control.version}</span>
                          {item.staleMarker && (
                            <span
                              className="ct-pill ct-pill-warn"
                              title={item.staleMarker.reason}
                            >
                              Evidence changed — Recheck (
                              {item.staleMarker.triggeredByIssueKey ?? 'updated'})
                            </span>
                          )}
                        </div>
                        <p className="ct-muted ct-small">{item.control.statement}</p>

                        <div className="ct-badge-row">
                          {ev ? (
                            <>
                              <span className={`ct-pill ct-state-${ev.state}`}>
                                {STATE_LABELS[ev.state]}
                              </span>
                              <span className={`ct-pill ct-conf-${ev.confidence}`}>
                                {CONFIDENCE_LABELS[ev.confidence]}
                              </span>
                              <span className={`ct-pill ct-sev-${ev.priority}`}>
                                Priority: {ev.priority}
                              </span>
                              <span className="ct-meta-inline">
                                {ev.counts.passed} pass · {ev.counts.failed} fail ·{' '}
                                {ev.counts.unknown} unknown · Evaluated{' '}
                                {formatDateTime(ev.evaluatedAt)}
                              </span>
                            </>
                          ) : (
                            <span className="ct-pill ct-pill-neutral">Not evaluated yet</span>
                          )}
                        </div>
                      </div>

                      <div className="ct-btn-row">
                        <button
                          type="button"
                          className="ct-btn ct-btn-secondary"
                          onClick={() => void openControl(item.control.id)}
                        >
                          Inspect
                        </button>
                        <button
                          type="button"
                          className="ct-btn ct-btn-primary"
                          disabled={isBusy}
                          onClick={() => void handleRunEvaluation(item.control.id)}
                        >
                          {isBusy ? 'Running...' : ev ? 'Recheck' : 'Run'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      )}

      {/* ================================================================== */}
      {/* TAB 2: CONTROL DETAIL                                              */}
      {/* ================================================================== */}
      {activeTab === 'detail' && (
        <section className="ct-section">
          {loadingDetail || !controlDetail ? (
            <div className="ct-card">
              <p className="ct-muted">Loading control details...</p>
            </div>
          ) : (
            <>
              {/* Historical Snapshot Banner (F10) */}
              {viewingEvaluationId && controlDetail.latestEvaluation && (
                <div className="ct-banner ct-banner-info">
                  <span>
                    <strong>Viewing Historical Evaluation:</strong>{' '}
                    <code>{controlDetail.latestEvaluation.id}</code> (evaluated{' '}
                    {formatDateTime(controlDetail.latestEvaluation.evaluatedAt)}). Recheck evaluates
                    current evidence and never rewrites history.
                  </span>
                  <button
                    type="button"
                    className="ct-btn ct-btn-secondary ct-btn-xs"
                    onClick={() => void loadControlDetail(controlDetail.control.id)}
                  >
                    Return to Latest
                  </button>
                </div>
              )}

              {/* Stale-Evidence Banner (WP13B / WP13C / F18) */}
              {controlDetail.staleMarker && !viewingEvaluationId && (
                <div className="ct-banner ct-banner-warning">
                  <div>
                    <strong>Evidence changed since last evaluation. Recheck.</strong>{' '}
                    {controlDetail.staleMarker.reason}{' '}
                    <span className="ct-small">
                      ({formatDateTime(controlDetail.staleMarker.markedAt)})
                    </span>
                  </div>
                  <button
                    type="button"
                    className="ct-btn ct-btn-primary ct-btn-xs"
                    disabled={busyControlId === controlDetail.control.id}
                    onClick={() => void handleRunEvaluation(controlDetail.control.id)}
                  >
                    {busyControlId === controlDetail.control.id ? 'Rechecking...' : 'Recheck Now'}
                  </button>
                </div>
              )}

              {/* Truncation Banner (Section 14.4 Copy Deck / F04) */}
              {controlDetail.latestEvaluation?.scopeSummary.truncated && (
                <div className="ct-banner ct-banner-error">
                  <div>
                    <strong>Truncated Population:</strong> Evaluated{' '}
                    {controlDetail.latestEvaluation.scopeSummary.evaluated} of{' '}
                    {controlDetail.latestEvaluation.scopeSummary.matched} matching records. This
                    control cannot be Ready for review until the full scope is evaluated.
                  </div>
                </div>
              )}

              {/* Control Header Card */}
              <div className="ct-card">
                <div className="ct-card-head">
                  <div>
                    <div className="ct-control-title-row">
                      <h2>{controlDetail.control.name}</h2>
                      <span className="ct-version-tag">v{controlDetail.control.version}</span>
                    </div>
                    <p className="ct-muted">{controlDetail.control.statement}</p>
                  </div>
                  <div className="ct-btn-row">
                    <button
                      type="button"
                      className="ct-btn ct-btn-primary"
                      disabled={busyControlId === controlDetail.control.id}
                      onClick={() => void handleRunEvaluation(controlDetail.control.id)}
                    >
                      {busyControlId === controlDetail.control.id
                        ? 'Evaluating...'
                        : 'Run Live Recheck'}
                    </button>
                    <button
                      type="button"
                      className="ct-btn ct-btn-secondary"
                      disabled={!controlDetail.latestEvaluation}
                      onClick={() => {
                        const defaultProj =
                          controlDetail.control.scope.jira?.projects[0] ||
                          workspace?.extensionProjectKey ||
                          workspace?.projects[0]?.key ||
                          '';
                        if (!repairProjectKey && defaultProj) {
                          setRepairProjectKey(defaultProj);
                        }
                        setShowRepairStudio((prev) => !prev);
                      }}
                    >
                      {showRepairStudio ? 'Hide Repair Plan' : 'Draft Repair Plan'}
                    </button>
                    <button
                      type="button"
                      className="ct-btn ct-btn-secondary"
                      disabled={loadingToolParity || !controlDetail.latestEvaluation}
                      onClick={() => void handleVerifyToolParity(controlDetail.control.id)}
                    >
                      {loadingToolParity ? 'Checking...' : 'Verify MCP/Rovo Output'}
                    </button>
                    {confirmDeleteId === controlDetail.control.id ? (
                      <>
                        <button
                          type="button"
                          className="ct-btn ct-btn-danger"
                          onClick={() => void handleDeleteControl(controlDetail.control.id)}
                        >
                          Confirm Delete
                        </button>
                        <button
                          type="button"
                          className="ct-btn ct-btn-secondary"
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="ct-btn ct-btn-secondary"
                        onClick={() => setConfirmDeleteId(controlDetail.control.id)}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                </div>

                {/* State, Confidence & Priority Breakdown */}
                {controlDetail.latestEvaluation ? (
                  <div className="ct-detail-grid">
                    <div className="ct-subbox">
                      <span className="ct-kpi-label">Control State</span>
                      <div className="ct-mt-4">
                        <span
                          className={`ct-pill ct-state-${controlDetail.latestEvaluation.state}`}
                        >
                          {STATE_LABELS[controlDetail.latestEvaluation.state]}
                        </span>
                      </div>
                      <p className="ct-small ct-muted ct-mt-8">
                        Pass: <strong>{controlDetail.latestEvaluation.counts.passed}</strong> · Fail:{' '}
                        <strong>{controlDetail.latestEvaluation.counts.failed}</strong> · Unknown:{' '}
                        <strong>{controlDetail.latestEvaluation.counts.unknown}</strong> · N/A:{' '}
                        <strong>{controlDetail.latestEvaluation.counts.notApplicable}</strong>
                      </p>
                    </div>

                    <div className="ct-subbox">
                      <span className="ct-kpi-label">Evidence Confidence (Separate)</span>
                      <div className="ct-mt-4">
                        <span
                          className={`ct-pill ct-conf-${controlDetail.latestEvaluation.confidence}`}
                        >
                          {CONFIDENCE_LABELS[controlDetail.latestEvaluation.confidence]}
                        </span>
                      </div>
                      <ul className="ct-list ct-small ct-mt-8">
                        {controlDetail.latestEvaluation.confidenceReasons.map((r, i) => (
                          <li key={i}>{r}</li>
                        ))}
                      </ul>
                    </div>

                    <div className="ct-subbox">
                      <span className="ct-kpi-label">Priority &amp; Scope Accounting</span>
                      <div className="ct-mt-4">
                        <span
                          className={`ct-pill ct-sev-${controlDetail.latestEvaluation.priority}`}
                        >
                          Priority: {controlDetail.latestEvaluation.priority}
                        </span>
                      </div>
                      <p className="ct-small ct-muted ct-mt-8">
                        Matched: {controlDetail.latestEvaluation.scopeSummary.matched} · Evaluated:{' '}
                        {controlDetail.latestEvaluation.scopeSummary.evaluated} · Omitted:{' '}
                        {controlDetail.latestEvaluation.scopeSummary.omitted}
                        {controlDetail.latestEvaluation.scopeSummary.truncated
                          ? ' (Truncated)'
                          : ''}
                      </p>
                      {controlDetail.latestEvaluation.scopeSummary.permissionNote && (
                        <p className="ct-small ct-muted">
                          {controlDetail.latestEvaluation.scopeSummary.permissionNote}
                        </p>
                      )}
                    </div>
                  </div>
                ) : (
                  <p className="ct-muted">No evaluation run yet. Click Run Live Recheck above.</p>
                )}

                {/* Plain-Language Rule Tree */}
                <div className="ct-subbox ct-mt-12">
                  <span className="ct-kpi-label">Plain-Language Rule Definition</span>
                  <pre className="ct-pre">{controlDetail.ruleDescription}</pre>
                </div>
              </div>

              {/* Recheck Before/After Diff */}
              {controlDetail.diff && (
                <div className="ct-card">
                  <div className="ct-card-head">
                    <h3>Latest Recheck Diff (Before → After)</h3>
                    <span className="ct-small ct-muted">
                      Recheck evaluates current evidence. It does not rewrite history.
                    </span>
                  </div>
                  <div className="ct-badge-row">
                    <span className={`ct-pill ct-state-${controlDetail.diff.stateFrom}`}>
                      Before: {STATE_LABELS[controlDetail.diff.stateFrom]}
                    </span>
                    <span>→</span>
                    <span className={`ct-pill ct-state-${controlDetail.diff.stateTo}`}>
                      After: {STATE_LABELS[controlDetail.diff.stateTo]}
                    </span>
                    <span className="ct-pill ct-pill-pass">
                      Resolved: {controlDetail.diff.resolved.length}
                    </span>
                    <span className="ct-pill ct-pill-fail">
                      Introduced: {controlDetail.diff.introduced.length}
                    </span>
                    <span className="ct-pill ct-pill-neutral">
                      Unchanged: {controlDetail.diff.unchanged}
                    </span>
                  </div>
                  {controlDetail.diff.changed.length > 0 && (
                    <ul className="ct-list ct-small ct-mt-8">
                      {controlDetail.diff.changed.slice(0, 10).map((ch) => (
                        <li key={`${ch.key}-${ch.to}`}>
                          <button
                            type="button"
                            className="ct-btn-link"
                            onClick={() => setInspectedRecordId(ch.recordId)}
                          >
                            <strong>{ch.recordId}</strong>
                          </button>{' '}
                          ({ch.ruleId}): {ch.from} → <strong>{ch.to}</strong> — {ch.reason}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {/* Shared Rovo/MCP Contract Parity Output */}
              {toolParityJson && (
                <div className="ct-card">
                  <div className="ct-card-head">
                    <h3>Shared Rovo / Atlassian MCP Contract Output (`check_control_status`)</h3>
                    <button
                      type="button"
                      className="ct-btn-link"
                      onClick={() => setToolParityJson(null)}
                    >
                      Hide
                    </button>
                  </div>
                  <pre className="ct-pre ct-pre-scroll">{toolParityJson}</pre>
                </div>
              )}

              {/* Two-Step Confirmed Remediation Studio (WP08 F08 + WP10 Confluence) */}
              {showRepairStudio && controlDetail.latestEvaluation && (
                <div className="ct-card ct-plan-box">
                  <div className="ct-card-head">
                    <div>
                      <h3>Two-Step Confirmed Remediation Plan (Preview → Confirm)</h3>
                      <p className="ct-small ct-muted">
                        Step 1 drafts a minimal root-cause plan without modifying Jira or
                        Confluence. Step 2 executes idempotently only after explicit human
                        confirmation.
                      </p>
                    </div>
                    <button
                      type="button"
                      className="ct-btn-link"
                      onClick={() => setShowRepairStudio(false)}
                    >
                      Close
                    </button>
                  </div>

                  {/* Step 1: Configure & Draft */}
                  <div className="ct-form-grid">
                    <label className="ct-field">
                      <span>Target Jira Project</span>
                      <select
                        value={repairProjectKey}
                        onChange={(e) => {
                          setRepairProjectKey(e.target.value);
                          setDraftPlan(null);
                          setConfirmResult(null);
                        }}
                      >
                        <option value="">Select Jira project...</option>
                        {(workspace?.projects ?? []).map((p) => (
                          <option key={p.key} value={p.key}>
                            {p.key} — {p.name}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="ct-field">
                      <span>Target Due Date (optional, YYYY-MM-DD)</span>
                      <input
                        type="date"
                        value={repairDueDate}
                        onChange={(e) => {
                          setRepairDueDate(e.target.value);
                          setDraftPlan(null);
                        }}
                      />
                    </label>

                    {repairIncludeConfluence && (
                      <label className="ct-field">
                        <span>Target Confluence Space</span>
                        <select
                          value={repairSpaceKey}
                          onChange={(e) => {
                            setRepairSpaceKey(e.target.value);
                            setDraftPlan(null);
                          }}
                        >
                          <option value="">Auto-select first accessible space</option>
                          {(workspace?.confluenceSpaces ?? []).map((sp) => (
                            <option key={sp.id} value={sp.key}>
                              {sp.key} — {sp.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>

                  <label className="ct-check-inline ct-mt-8">
                    <input
                      type="checkbox"
                      checked={repairIncludeConfluence}
                      onChange={(e) => {
                        setRepairIncludeConfluence(e.target.checked);
                        setDraftPlan(null);
                      }}
                    />
                    <span className="ct-small">
                      Include dated Confluence evidence report page in this plan
                    </span>
                  </label>

                  <div className="ct-btn-row ct-mt-12">
                    <button
                      type="button"
                      className="ct-btn ct-btn-primary"
                      disabled={
                        repairBusy !== null ||
                        (!repairProjectKey && !repairIncludeConfluence)
                      }
                      onClick={() => void handleDraftRepairPlan()}
                    >
                      {repairBusy === 'draft'
                        ? 'Drafting Plan...'
                        : 'Step 1: Generate Draft Plan (Read-Only)'}
                    </button>
                  </div>

                  {/* Step 2: Review & Confirm */}
                  {draftPlan && (
                    <div className="ct-subbox ct-mt-12">
                      <div className="ct-card-head">
                        <div>
                          <strong>Draft Plan Ready: </strong>
                          <code>{draftPlan.planId}</code>
                          <div className="ct-small ct-muted ct-mt-4">
                            {draftPlan.nextStepInstruction}
                          </div>
                        </div>
                        <span className="ct-pill ct-pill-warn">No External Writes Yet</span>
                      </div>

                      {draftPlan.actions.length === 0 ? (
                        <p className="ct-small ct-muted">
                          No actionable remediation items are needed for this evaluation (all
                          checks are passing, excepted, or triaged).
                        </p>
                      ) : (
                        <>
                          <div className="ct-rule-list ct-mt-8">
                            {draftPlan.actions.map((act) => (
                              <div key={act.idemKey} className="ct-plan-action">
                                <div className="ct-control-title-row">
                                  <span className="ct-pill ct-pill-neutral">
                                    {act.actionType}
                                  </span>
                                  <strong>{act.title}</strong>
                                </div>
                                <div className="ct-small ct-muted ct-mt-4">
                                  {act.description}
                                </div>
                                <div className="ct-small ct-muted ct-mt-4">
                                  {act.targetProjectKey && (
                                    <span>
                                      Project: <strong>{act.targetProjectKey}</strong> ·{' '}
                                    </span>
                                  )}
                                  {act.targetSpaceKey && (
                                    <span>
                                      Space: <strong>{act.targetSpaceKey}</strong> ·{' '}
                                    </span>
                                  )}
                                  Affected records: {act.affectedRecordIds.join(', ') || 'None'} ·{' '}
                                  Idempotency key: <code>{act.idemKey.slice(0, 12)}</code>
                                </div>
                              </div>
                            ))}
                          </div>

                          <label className="ct-field ct-mt-12">
                            <span>Confirmation Note (recorded in description &amp; audit log)</span>
                            <input
                              type="text"
                              value={confirmationNote}
                              onChange={(e) => setConfirmationNote(e.target.value)}
                              placeholder="e.g. Approved during weekly security triage"
                            />
                          </label>

                          <label className="ct-check-inline ct-mt-8">
                            <input
                              type="checkbox"
                              checked={confirmChecked}
                              onChange={(e) => setConfirmChecked(e.target.checked)}
                            />
                            <strong>
                              I confirm executing {draftPlan.actions.length} planned action(s) as{' '}
                              {workspace?.actor.displayName ?? 'current user'}
                            </strong>
                          </label>

                          <div className="ct-btn-row ct-mt-12">
                            <button
                              type="button"
                              className="ct-btn ct-btn-primary"
                              disabled={!confirmChecked || repairBusy !== null}
                              onClick={() => void handleConfirmRepairPlan()}
                            >
                              {repairBusy === 'confirm'
                                ? 'Executing Plan...'
                                : 'Step 2: Confirm & Execute'}
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )}

                  {/* Step 3: Per-Item Execution Results & Safe Idempotent Retry */}
                  {confirmResult && (
                    <div className="ct-subbox ct-mt-12">
                      <div className="ct-card-head">
                        <div>
                          <strong>Execution Outcome: </strong>
                          <span
                            className={`ct-pill ${
                              confirmResult.overallStatus === 'completed'
                                ? 'ct-pill-pass'
                                : confirmResult.overallStatus === 'partial_failure'
                                  ? 'ct-pill-warn'
                                  : 'ct-pill-fail'
                            }`}
                          >
                            {confirmResult.overallStatus}
                          </span>
                          <span className="ct-small ct-muted">
                            {' '}
                            · {confirmResult.completedCount} created · {confirmResult.failedCount}{' '}
                            failed · Authorized by {confirmResult.authorizedBy}
                          </span>
                        </div>
                        {confirmResult.failedCount > 0 && (
                          <button
                            type="button"
                            className="ct-btn ct-btn-secondary"
                            disabled={repairBusy !== null}
                            onClick={() => void handleConfirmRepairPlan()}
                          >
                            Retry Failed Items (Idempotent)
                          </button>
                        )}
                      </div>

                      <div className="ct-table-wrap">
                        <table className="ct-table">
                          <thead>
                            <tr>
                              <th>Action</th>
                              <th>Status</th>
                              <th>Target</th>
                              <th>Detail</th>
                            </tr>
                          </thead>
                          <tbody>
                            {confirmResult.results.map((r) => (
                              <tr key={`${r.idemKey}-${r.actionType}`}>
                                <td>
                                  <span className="ct-pill ct-pill-neutral">{r.actionType}</span>
                                </td>
                                <td>
                                  <span
                                    className={`ct-pill ${
                                      r.status === 'created'
                                        ? 'ct-pill-pass'
                                        : r.status === 'failed'
                                          ? 'ct-pill-fail'
                                          : 'ct-pill-neutral'
                                    }`}
                                  >
                                    {r.status}
                                  </span>
                                </td>
                                <td>
                                  {r.targetUrl && r.targetId ? (
                                    <button
                                      type="button"
                                      className="ct-btn-link"
                                      onClick={() => void openExternalUrl(r.targetUrl)}
                                    >
                                      {r.targetId} ↗
                                    </button>
                                  ) : (
                                    r.targetId ?? '—'
                                  )}
                                </td>
                                <td className="ct-small">
                                  {r.error ? (
                                    <span className="ct-text-fail">{r.error}</span>
                                  ) : (
                                    `Completed at ${formatDateTime(r.createdAt)}`
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Evidence Package Publisher — Confluence + Offline Markdown / Printable Fallback (F09) */}
              {controlDetail.latestEvaluation && (
                <div className="ct-card">
                  <div className="ct-card-head">
                    <div>
                      <h3>Evidence Package — Confluence &amp; Offline Export (F09)</h3>
                      <p className="ct-small ct-muted">
                        Publish an audit-ready Confluence page with dated Recheck History, or export
                        an offline Markdown / printable dossier anytime.
                      </p>
                    </div>
                    <div className="ct-btn-row">
                      {controlDetail.evidencePageLink && (
                        <button
                          type="button"
                          className="ct-btn ct-btn-secondary"
                          onClick={() =>
                            void openExternalUrl(controlDetail.evidencePageLink?.url)
                          }
                        >
                          Open Confluence v{controlDetail.evidencePageLink.versionNumber} ↗
                        </button>
                      )}
                      <button
                        type="button"
                        className="ct-btn ct-btn-secondary"
                        disabled={exportingMarkdown}
                        onClick={() => void handleExportMarkdownReport('download')}
                      >
                        {exportingMarkdown ? 'Generating...' : 'Download Markdown (.md)'}
                      </button>
                      <button
                        type="button"
                        className="ct-btn ct-btn-secondary"
                        disabled={exportingMarkdown}
                        onClick={() => void handleExportMarkdownReport('print')}
                      >
                        Printable View
                      </button>
                    </div>
                  </div>

                  {controlDetail.evidencePageLink && (
                    <div className="ct-subbox ct-mt-4">
                      <div className="ct-small">
                        <strong>Bound Confluence Page:</strong>{' '}
                        {controlDetail.evidencePageLink.title} (Space{' '}
                        <strong>{controlDetail.evidencePageLink.spaceKey}</strong> · Page ID{' '}
                        <code>{controlDetail.evidencePageLink.pageId}</code> · Version{' '}
                        <strong>{controlDetail.evidencePageLink.versionNumber}</strong> · Updated{' '}
                        {formatDateTime(controlDetail.evidencePageLink.updatedAt)})
                      </div>
                    </div>
                  )}

                  {!workspace?.confluenceConnected ? (
                    <p className="ct-small ct-text-warn ct-mt-8">
                      Confluence REST v2 access is unavailable (
                      {workspace?.confluenceError ?? 'check Confluence permissions'}). Use{' '}
                      <strong>Download Markdown (.md)</strong> or <strong>Printable View</strong>{' '}
                      above so you are never blocked.
                    </p>
                  ) : (
                    <div className="ct-form-grid ct-mt-8">
                      <label className="ct-field">
                        <span>Target Confluence Space</span>
                        <select
                          value={publishSpaceKey}
                          disabled={Boolean(controlDetail.evidencePageLink)}
                          onChange={(e) => setPublishSpaceKey(e.target.value)}
                        >
                          <option value="">First accessible space</option>
                          {workspace.confluenceSpaces.map((sp) => (
                            <option key={sp.id} value={sp.key}>
                              {sp.key} — {sp.name}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="ct-field">
                        <span>Publication Note (optional, appended to Recheck History)</span>
                        <input
                          type="text"
                          value={publishNote}
                          onChange={(e) => setPublishNote(e.target.value)}
                          placeholder="e.g. Q4 audit readiness baseline"
                        />
                      </label>

                      <div className="ct-field ct-field-full">
                        <div className="ct-btn-row">
                          <button
                            type="button"
                            className="ct-btn ct-btn-primary"
                            disabled={publishingConfluence}
                            onClick={() => void handlePublishConfluenceEvidence()}
                          >
                            {publishingConfluence
                              ? 'Publishing to Confluence...'
                              : controlDetail.evidencePageLink
                                ? 'Update Confluence Evidence Report'
                                : 'Publish Confluence Evidence Report'}
                          </button>
                          <button
                            type="button"
                            className="ct-btn ct-btn-secondary"
                            disabled={exportingMarkdown}
                            onClick={() => void handleExportMarkdownReport('preview')}
                          >
                            Preview Markdown Inline
                          </button>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Inline Markdown Preview & Fallback Controls */}
                  {markdownReport && (
                    <div className="ct-subbox ct-mt-12">
                      <div className="ct-card-head">
                        <div>
                          <strong>Offline Markdown Dossier: </strong>
                          <code>{markdownReport.filename}</code>
                        </div>
                        <div className="ct-btn-row">
                          <button
                            type="button"
                            className="ct-btn ct-btn-secondary ct-btn-xs"
                            onClick={() => void handleCopyMarkdown()}
                          >
                            Copy Markdown
                          </button>
                          <button
                            type="button"
                            className="ct-btn ct-btn-secondary ct-btn-xs"
                            onClick={() =>
                              triggerFileDownload(
                                markdownReport.filename,
                                markdownReport.markdown,
                                'text/markdown;charset=utf-8'
                              )
                            }
                          >
                            Save .md
                          </button>
                          <button
                            type="button"
                            className="ct-btn ct-btn-secondary ct-btn-xs"
                            onClick={() => openPrintableMarkdown(markdownReport)}
                          >
                            Print
                          </button>
                          <button
                            type="button"
                            className="ct-btn-link"
                            onClick={() => setMarkdownReport(null)}
                          >
                            Hide
                          </button>
                        </div>
                      </div>
                      <pre className="ct-pre ct-pre-scroll">{markdownReport.markdown}</pre>
                    </div>
                  )}
                </div>
              )}

              {/* Findings Table with Evidence Drawer Trigger (F06) & Inline Triage (F07) */}
              {controlDetail.latestEvaluation && (
                <div className="ct-card">
                  <div className="ct-card-head">
                    <h3>Findings ({controlDetail.latestEvaluation.findings.length})</h3>
                    {controlDetail.latestEvaluation.findings.length > 0 && (
                      <button
                        type="button"
                        className="ct-btn ct-btn-secondary"
                        onClick={() => setShowRepairStudio(true)}
                      >
                        Draft Jira Remediation
                      </button>
                    )}
                  </div>
                  {controlDetail.latestEvaluation.findings.length === 0 ? (
                    <p className="ct-muted">
                      No failing or unknown checks in the latest evaluation.
                    </p>
                  ) : (
                    <div className="ct-table-wrap">
                      <table className="ct-table">
                        <thead>
                          <tr>
                            <th>Severity</th>
                            <th>Finding</th>
                            <th>Status &amp; Triage</th>
                            <th>Evidence Citations</th>
                            <th>Actions</th>
                          </tr>
                        </thead>
                        <tbody>
                          {controlDetail.latestEvaluation.findings.map((f) => {
                            const savedTriage = controlDetail.triage?.[f.key];
                            const isEditing = triageTargetKey === f.key;
                            return (
                              <React.Fragment key={f.key}>
                                <tr>
                                  <td>
                                    <span className={`ct-pill ct-sev-${f.severity}`}>
                                      {f.severity}
                                    </span>
                                  </td>
                                  <td>
                                    <div className="ct-bold">{f.title}</div>
                                    <div className="ct-small ct-muted">{f.explanation}</div>
                                    {f.uncertaintyNote && (
                                      <div className="ct-small ct-text-warn">
                                        {f.uncertaintyNote}
                                      </div>
                                    )}
                                    {f.reopenedReason && (
                                      <div className="ct-small ct-text-fail">
                                        Auto-reopened: {f.reopenedReason}
                                      </div>
                                    )}
                                  </td>
                                  <td>
                                    <span className="ct-pill ct-pill-neutral">{f.status}</span>
                                    {f.excepted && (
                                      <div className="ct-small ct-text-pass ct-mt-4">
                                        Covered by active exception
                                      </div>
                                    )}
                                    {savedTriage && (
                                      <div className="ct-small ct-muted ct-mt-4">
                                        Triage: <strong>{savedTriage.decision}</strong>
                                        {savedTriage.expiresAt
                                          ? ` (exp ${savedTriage.expiresAt})`
                                          : ''}
                                        {savedTriage.owner ? ` · Owner: ${savedTriage.owner}` : ''}
                                      </div>
                                    )}
                                  </td>
                                  <td>
                                    {f.refs.map((ref, idx) =>
                                      ref.url ? (
                                        <button
                                          key={idx}
                                          type="button"
                                          className="ct-btn-link ct-block"
                                          onClick={() => void openExternalUrl(ref.url)}
                                        >
                                          {ref.sourceId} ↗
                                        </button>
                                      ) : (
                                        <div key={idx} className="ct-small">
                                          {ref.sourceId}
                                        </div>
                                      )
                                    )}
                                  </td>
                                  <td>
                                    <div className="ct-btn-row">
                                      <button
                                        type="button"
                                        className="ct-btn ct-btn-secondary ct-btn-xs"
                                        onClick={() => setInspectedRecordId(f.recordId)}
                                      >
                                        Inspect
                                      </button>
                                      <button
                                        type="button"
                                        className="ct-btn ct-btn-secondary ct-btn-xs"
                                        disabled={triageBusy}
                                        onClick={() =>
                                          isEditing
                                            ? setTriageTargetKey(null)
                                            : openTriageEditor(f, savedTriage)
                                        }
                                      >
                                        {isEditing
                                          ? 'Close'
                                          : savedTriage
                                            ? 'Edit Triage'
                                            : 'Triage'}
                                      </button>
                                      {savedTriage && (
                                        <button
                                          type="button"
                                          className="ct-btn-link"
                                          disabled={triageBusy}
                                          onClick={() => void handleClearTriage(f.key)}
                                        >
                                          Clear
                                        </button>
                                      )}
                                    </div>
                                  </td>
                                </tr>
                                {isEditing && (
                                  <tr>
                                    <td colSpan={5}>
                                      <div className="ct-inline-panel">
                                        <div className="ct-form-grid">
                                          <label className="ct-field">
                                            <span>Triage Decision</span>
                                            <select
                                              value={triageDecision}
                                              onChange={(e) =>
                                                setTriageDecision(
                                                  e.target.value as TriageDecisionKind
                                                )
                                              }
                                            >
                                              {(
                                                Object.keys(TRIAGE_LABELS) as TriageDecisionKind[]
                                              ).map((kind) => (
                                                <option key={kind} value={kind}>
                                                  {TRIAGE_LABELS[kind]}
                                                </option>
                                              ))}
                                            </select>
                                          </label>

                                          {triageDecision === 'accept_risk' && (
                                            <label className="ct-field">
                                              <span>Expiry Date (required)</span>
                                              <input
                                                type="date"
                                                value={triageExpiresAt}
                                                onChange={(e) =>
                                                  setTriageExpiresAt(e.target.value)
                                                }
                                              />
                                            </label>
                                          )}

                                          {(triageDecision === 'assign_owner' ||
                                            triageDecision === 'accept_risk') && (
                                            <label className="ct-field">
                                              <span>
                                                Owner{' '}
                                                {triageDecision === 'assign_owner'
                                                  ? '(required)'
                                                  : '(optional)'}
                                              </span>
                                              <input
                                                type="text"
                                                value={triageOwner}
                                                onChange={(e) => setTriageOwner(e.target.value)}
                                                placeholder="Owner name or account"
                                              />
                                            </label>
                                          )}

                                          <label className="ct-field ct-field-full">
                                            <span>
                                              Reason / Justification{' '}
                                              {triageDecision === 'accept_risk' ||
                                              triageDecision === 'false_positive'
                                                ? '(required)'
                                                : '(optional)'}
                                            </span>
                                            <input
                                              type="text"
                                              value={triageReason}
                                              onChange={(e) => setTriageReason(e.target.value)}
                                              placeholder="Explain why this triage decision applies..."
                                            />
                                          </label>
                                        </div>

                                        <div className="ct-btn-row ct-mt-8">
                                          <button
                                            type="button"
                                            className="ct-btn ct-btn-primary ct-btn-xs"
                                            disabled={triageBusy}
                                            onClick={() => void handleSaveTriage(true)}
                                          >
                                            {triageBusy ? 'Saving...' : 'Save & Recheck Now'}
                                          </button>
                                          <button
                                            type="button"
                                            className="ct-btn ct-btn-secondary ct-btn-xs"
                                            disabled={triageBusy}
                                            onClick={() => void handleSaveTriage(false)}
                                          >
                                            Save Only
                                          </button>
                                          <button
                                            type="button"
                                            className="ct-btn-link"
                                            onClick={() => setTriageTargetKey(null)}
                                          >
                                            Cancel
                                          </button>
                                        </div>
                                      </div>
                                    </td>
                                  </tr>
                                )}
                              </React.Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {/* Control Exceptions Panel (WP08 F13) */}
              <div className="ct-card">
                <div className="ct-card-head">
                  <div>
                    <h3>Exceptions ({controlDetail.exceptions?.length ?? 0})</h3>
                    {controlDetail.control.exceptionPolicy && (
                      <p className="ct-small ct-muted">
                        Policy:{' '}
                        {controlDetail.control.exceptionPolicy.allowExceptions
                          ? `Allowed (max ${controlDetail.control.exceptionPolicy.maxDurationDays}d, ${
                              controlDetail.control.exceptionPolicy.requireDistinctApprover
                                ? 'distinct approver required'
                                : 'single approver'
                            })`
                          : 'Exceptions disabled'}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    className="ct-btn ct-btn-secondary"
                    disabled={controlDetail.control.exceptionPolicy?.allowExceptions === false}
                    onClick={() =>
                      showExceptionForm
                        ? setShowExceptionForm(false)
                        : openExceptionFormPrefilled()
                    }
                  >
                    {showExceptionForm ? 'Hide Form' : '+ Request Exception'}
                  </button>
                </div>

                {showExceptionForm && (
                  <form
                    className="ct-inline-panel ct-mt-8"
                    onSubmit={(e) => void handleCreateException(e)}
                  >
                    <div className="ct-form-grid">
                      <label className="ct-field">
                        <span>Scoped Record IDs (comma-separated)</span>
                        <input
                          type="text"
                          value={exRecordIds}
                          onChange={(e) => setExRecordIds(e.target.value)}
                          placeholder="e.g. KAN-2, KAN-5"
                        />
                      </label>

                      <label className="ct-field">
                        <span>Repository Scope (optional)</span>
                        <input
                          type="text"
                          value={exRepository}
                          onChange={(e) => setExRepository(e.target.value)}
                          placeholder="e.g. identity-service"
                        />
                      </label>

                      <label className="ct-field">
                        <span>Exception Owner</span>
                        <input
                          type="text"
                          required
                          value={exOwner}
                          onChange={(e) => setExOwner(e.target.value)}
                          placeholder="Engineering Lead"
                        />
                      </label>

                      <label className="ct-field">
                        <span>Expiry Date</span>
                        <input
                          type="date"
                          required
                          value={exExpiresAt}
                          onChange={(e) => setExExpiresAt(e.target.value)}
                        />
                      </label>

                      <label className="ct-field ct-field-full">
                        <span>Reason / Business Justification</span>
                        <input
                          type="text"
                          required
                          value={exReason}
                          onChange={(e) => setExReason(e.target.value)}
                          placeholder="Explain why a temporary exception is needed..."
                        />
                      </label>

                      <label className="ct-field ct-field-full">
                        <span>Compensating Control (optional)</span>
                        <input
                          type="text"
                          value={exCompensating}
                          onChange={(e) => setExCompensating(e.target.value)}
                          placeholder="e.g. Daily manual SecOps review until staffing handoff completes"
                        />
                      </label>
                    </div>

                    <div className="ct-btn-row ct-mt-12">
                      <button
                        type="submit"
                        className="ct-btn ct-btn-primary ct-btn-xs"
                        disabled={exBusyId === 'create'}
                      >
                        {exBusyId === 'create' ? 'Submitting...' : 'Submit Exception Request'}
                      </button>
                      <button
                        type="button"
                        className="ct-btn-link"
                        onClick={() => setShowExceptionForm(false)}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}

                {(controlDetail.exceptions?.length ?? 0) === 0 ? (
                  <p className="ct-muted ct-small ct-mt-8">
                    No exceptions recorded for this control.
                  </p>
                ) : (
                  <div className="ct-table-wrap ct-mt-8">
                    <table className="ct-table">
                      <thead>
                        <tr>
                          <th>Exception</th>
                          <th>Scope</th>
                          <th>Owner / Approver</th>
                          <th>Expires</th>
                          <th>Status</th>
                          <th>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {controlDetail.exceptions.map((ex) => {
                          const isBusy = exBusyId === ex.id;
                          return (
                            <tr key={ex.id}>
                              <td>
                                <div className="ct-bold">{ex.id}</div>
                                <div className="ct-small ct-muted">{ex.reason}</div>
                                {ex.compensatingControl && (
                                  <div className="ct-small ct-muted">
                                    Compensating: {ex.compensatingControl}
                                  </div>
                                )}
                              </td>
                              <td className="ct-small">
                                {ex.scope.recordIds?.length
                                  ? `Records: ${ex.scope.recordIds.join(', ')}`
                                  : ''}
                                {ex.scope.repository ? ` Repo: ${ex.scope.repository}` : ''}
                              </td>
                              <td className="ct-small">
                                <div>Owner: {ex.owner ?? '—'}</div>
                                <div className="ct-muted">
                                  Req: {ex.requester ?? '—'} · Appr: {ex.approver ?? 'Pending'}
                                </div>
                              </td>
                              <td className="ct-small">{ex.expiresAt}</td>
                              <td>
                                <span className={`ct-pill ct-exc-${ex.status}`}>
                                  {EXCEPTION_STATUS_LABELS[ex.status]}
                                </span>
                              </td>
                              <td>
                                <div className="ct-btn-row">
                                  {ex.status === 'requested' && (
                                    <>
                                      <button
                                        type="button"
                                        className="ct-btn ct-btn-primary ct-btn-xs"
                                        disabled={isBusy}
                                        onClick={() =>
                                          void handleExceptionAction('approve', ex.id)
                                        }
                                      >
                                        Approve
                                      </button>
                                      <button
                                        type="button"
                                        className="ct-btn ct-btn-secondary ct-btn-xs"
                                        disabled={isBusy}
                                        onClick={() =>
                                          void handleExceptionAction('reject', ex.id)
                                        }
                                      >
                                        Reject
                                      </button>
                                    </>
                                  )}
                                  {(ex.status === 'active' ||
                                    ex.status === 'expiring_soon' ||
                                    ex.status === 'approved') && (
                                    <button
                                      type="button"
                                      className="ct-btn ct-btn-secondary ct-btn-xs"
                                      disabled={isBusy}
                                      onClick={() => void handleExceptionAction('close', ex.id)}
                                    >
                                      Close
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Evaluated Evidence Records (Click any record to open Evidence Drawer F06) */}
              <div className="ct-card">
                <div className="ct-card-head">
                  <div>
                    <h3>Collected Evidence ({controlDetail.evidence.length})</h3>
                    <p className="ct-small ct-muted">
                      Click <strong>Inspect</strong> on any record to open the Evidence Inspection
                      Drawer with per-rule comparisons, timestamps, and missing-data diagnostics.
                    </p>
                  </div>
                </div>
                {controlDetail.evidence.length === 0 ? (
                  <p className="ct-muted">No evidence records captured for this evaluation.</p>
                ) : (
                  <div className="ct-table-wrap">
                    <table className="ct-table">
                      <thead>
                        <tr>
                          <th>Record</th>
                          <th>Summary / Title</th>
                          <th>Status / Scope</th>
                          <th>Owner / Links</th>
                          <th>Date</th>
                          <th>Provenance</th>
                          <th>Inspect</th>
                        </tr>
                      </thead>
                      <tbody>
                        {controlDetail.evidence.slice(0, 50).map((rec) => (
                          <tr key={rec.id}>
                            <td>
                              {rec.provenance.sourceUrl ? (
                                <button
                                  type="button"
                                  className="ct-btn-link"
                                  onClick={() => void openExternalUrl(rec.provenance.sourceUrl)}
                                >
                                  {rec.key ?? rec.changeId ?? rec.pageId ?? rec.provenance.sourceId}{' '}
                                  ↗
                                </button>
                              ) : (
                                rec.key ?? rec.changeId ?? rec.pageId ?? rec.provenance.sourceId
                              )}
                            </td>
                            <td>
                              <div>{rec.summary ?? rec.title ?? rec.subject ?? '—'}</div>
                              {rec.changedPaths && rec.changedPaths.length > 0 && (
                                <div className="ct-small ct-muted">
                                  Paths: {rec.changedPaths.join(', ')}
                                </div>
                              )}
                              {rec.kind === 'confluence_page' &&
                                rec.labels &&
                                rec.labels.length > 0 && (
                                  <div className="ct-small ct-muted">
                                    Labels: {rec.labels.join(', ')}
                                  </div>
                                )}
                            </td>
                            <td className="ct-small">
                              {rec.kind === 'change'
                                ? `${rec.repository ?? 'repo'} · ${
                                    rec.approvals === undefined
                                      ? 'approvals unknown'
                                      : `${rec.approvals.length} approval(s)`
                                  }`
                                : rec.kind === 'confluence_page'
                                  ? `Space ${rec.spaceKey ?? '—'} · v${rec.versionNumber ?? 1}`
                                  : rec.status ?? rec.recordType ?? '—'}
                            </td>
                            <td className="ct-small">
                              {rec.kind === 'change' ? (
                                rec.linkedJiraKeys && rec.linkedJiraKeys.length > 0 ? (
                                  rec.linkedJiraKeys.join(', ')
                                ) : (
                                  <span className="ct-text-fail">No Jira key</span>
                                )
                              ) : rec.kind === 'confluence_page' ? (
                                rec.ownerLabel ? (
                                  `owner:${rec.ownerLabel}`
                                ) : (
                                  <span className="ct-text-fail">Missing owner label</span>
                                )
                              ) : (
                                rec.assignee ?? <span className="ct-text-fail">Unassigned</span>
                              )}
                            </td>
                            <td className="ct-small">
                              {rec.dueDate ??
                                (rec.lastUpdatedAt
                                  ? formatDateTime(rec.lastUpdatedAt)
                                  : undefined) ??
                                (rec.mergedAt ? formatDateTime(rec.mergedAt) : undefined) ??
                                (rec.occurredAt ? formatDateTime(rec.occurredAt) : undefined) ??
                                '—'}
                            </td>
                            <td>
                              <div className="ct-badge-row" style={{ marginTop: 0 }}>
                                <span
                                  className={`ct-pill ${
                                    rec.provenance.mode === 'live'
                                      ? 'ct-pill-pass'
                                      : 'ct-pill-warn'
                                  }`}
                                >
                                  {rec.provenance.mode} · {rec.provenance.system}
                                </span>
                                {(rec.provenance.displayTags ?? []).map((tag) => (
                                  <span key={tag} className="ct-pill ct-state-blocked">
                                    {tag}
                                  </span>
                                ))}
                              </div>
                              {rec.provenance.editedBy && (
                                <div className="ct-small ct-muted ct-mt-4">
                                  Edited by {rec.provenance.editedBy}
                                </div>
                              )}
                            </td>
                            <td>
                              <button
                                type="button"
                                className="ct-btn ct-btn-secondary ct-btn-xs"
                                onClick={() => setInspectedRecordId(rec.id)}
                              >
                                Inspect
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Evaluation History (WP13C / F10) */}
              <div className="ct-card">
                <div className="ct-card-head">
                  <div>
                    <h3>Evaluation History ({controlDetail.history.length})</h3>
                    <p className="ct-small ct-muted">
                      Recheck evaluates current evidence. It does not rewrite history. Full
                      snapshots are kept for the latest 20 evaluations.
                    </p>
                  </div>
                </div>
                {controlDetail.history.length === 0 ? (
                  <p className="ct-muted ct-small">No historical evaluations yet.</p>
                ) : (
                  <div className="ct-table-wrap">
                    <table className="ct-table">
                      <thead>
                        <tr>
                          <th>Evaluated At</th>
                          <th>State</th>
                          <th>Confidence</th>
                          <th>Counts</th>
                          <th>Actor</th>
                          <th>Snapshot</th>
                        </tr>
                      </thead>
                      <tbody>
                        {controlDetail.history.map((item, idx) => {
                          const isSelected =
                            controlDetail.latestEvaluation?.id === item.id;
                          return (
                            <tr key={item.id}>
                              <td className="ct-small">
                                <div className="ct-bold">{formatDateTime(item.evaluatedAt)}</div>
                                <div className="ct-muted">
                                  <code>{item.id}</code>
                                  {idx === 0 ? ' (Latest)' : ''}
                                </div>
                              </td>
                              <td>
                                <span className={`ct-pill ct-state-${item.state}`}>
                                  {STATE_LABELS[item.state]}
                                </span>
                              </td>
                              <td>
                                <span className={`ct-pill ct-conf-${item.confidence}`}>
                                  {CONFIDENCE_LABELS[item.confidence]}
                                </span>
                              </td>
                              <td className="ct-small">
                                {item.counts.passed} pass · {item.counts.failed} fail ·{' '}
                                {item.counts.unknown} unknown
                              </td>
                              <td className="ct-small">{item.evaluatedBy}</td>
                              <td>
                                {item.compacted ? (
                                  <span className="ct-pill ct-pill-neutral">Compacted</span>
                                ) : isSelected ? (
                                  <span className="ct-pill ct-pill-pass">Viewing</span>
                                ) : (
                                  <button
                                    type="button"
                                    className="ct-btn ct-btn-secondary ct-btn-xs"
                                    onClick={() =>
                                      void loadControlDetail(
                                        controlDetail.control.id,
                                        idx === 0 ? undefined : item.id
                                      )
                                    }
                                  >
                                    Inspect Run
                                  </button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      )}

      {/* ================================================================== */}
      {/* TAB 3: CREATE CONTROL (LIVE JIRA + C2 CHANGE + C3 CONFLUENCE)      */}
      {/* ================================================================== */}
      {activeTab === 'create' && (
        <section className="ct-section">
          <form className="ct-card" onSubmit={(e) => void handleCreateControl(e)}>
            <div className="ct-card-head">
              <div>
                <h2>
                  {builderMode === 'jira'
                    ? 'Create Live Jira Security Control (C1)'
                    : builderMode === 'change'
                      ? 'Create Cross-System Change Control (C2)'
                      : 'Create Live Confluence Policy Control (C3)'}
                </h2>
                <p className="ct-muted ct-small">
                  {builderMode === 'jira'
                    ? 'Define scope against your real Jira projects, preview matched issues, dry-run your rule tree, and save.'
                    : builderMode === 'change'
                      ? 'Evaluate Evidence Ledger code changes (imported or manual) against live Jira issue resolution with rules R09–R14.'
                      : 'Verify live Confluence policy pages for required owner:<name> labels (R02) and annual review freshness (R07).'}
                </p>
              </div>
              <div className="ct-btn-row">
                <button
                  type="button"
                  className={`ct-btn ${
                    builderMode === 'jira' ? 'ct-btn-primary' : 'ct-btn-secondary'
                  }`}
                  onClick={() => switchBuilderMode('jira')}
                >
                  Live Jira Issues (C1)
                </button>
                <button
                  type="button"
                  className={`ct-btn ${
                    builderMode === 'change' ? 'ct-btn-primary' : 'ct-btn-secondary'
                  }`}
                  onClick={() => switchBuilderMode('change')}
                >
                  Cross-System Changes (C2)
                </button>
                <button
                  type="button"
                  className={`ct-btn ${
                    builderMode === 'confluence' ? 'ct-btn-primary' : 'ct-btn-secondary'
                  }`}
                  onClick={() => switchBuilderMode('confluence')}
                >
                  Confluence Policies (C3)
                </button>
              </div>
            </div>

            <div className="ct-form-grid ct-mt-12">
              <label className="ct-field">
                <span>Control Name</span>
                <input
                  type="text"
                  required
                  value={builderName}
                  onChange={(e) => setBuilderName(e.target.value)}
                />
              </label>

              <label className="ct-field">
                <span>Control Owner</span>
                <input
                  type="text"
                  value={builderOwner}
                  onChange={(e) => setBuilderOwner(e.target.value)}
                  placeholder="Security Ops"
                />
              </label>

              <label className="ct-field ct-field-full">
                <span>Control Statement</span>
                <textarea
                  rows={2}
                  required
                  value={builderStatement}
                  onChange={(e) => setBuilderStatement(e.target.value)}
                />
              </label>

              {builderMode !== 'confluence' ? (
                <label className="ct-field">
                  <span>
                    {builderMode === 'jira'
                      ? 'Jira Project'
                      : 'Linked Jira Project (for remediation & context)'}
                  </span>
                  <select
                    value={builderProjectKey}
                    onChange={(e) => {
                      const nextProj = e.target.value;
                      setBuilderProjectKey(nextProj);
                      setBuilderIssueTypes([]);
                      setScopePreview(null);
                      if (nextProj) void loadProjectMetadata(nextProj);
                    }}
                  >
                    <option value="">Select a Jira project...</option>
                    {(metadata?.projects ?? workspace?.projects ?? []).map((p) => (
                      <option key={p.key} value={p.key}>
                        {p.key} — {p.name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <label className="ct-field">
                  <span>Confluence Space</span>
                  <select
                    value={builderConfluenceSpaceKey}
                    onChange={(e) => setBuilderConfluenceSpaceKey(e.target.value)}
                  >
                    <option value="">Select a Confluence space...</option>
                    {(workspace?.confluenceSpaces ?? []).map((sp) => (
                      <option key={sp.id} value={sp.key}>
                        {sp.key} — {sp.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <label className="ct-field">
                <span>Severity</span>
                <select
                  value={builderSeverity}
                  onChange={(e) => setBuilderSeverity(e.target.value as Severity)}
                >
                  <option value="critical">Critical</option>
                  <option value="high">High</option>
                  <option value="medium">Medium</option>
                  <option value="low">Low</option>
                </select>
              </label>

              {builderMode === 'jira' ? (
                <>
                  <label className="ct-field">
                    <span>Population Filter — Priority (optional)</span>
                    <input
                      type="text"
                      value={builderPriorityFilter}
                      onChange={(e) => setBuilderPriorityFilter(e.target.value)}
                      placeholder="e.g. High or Critical (leave blank for all)"
                    />
                  </label>

                  <label className="ct-field">
                    <span>Max Records Cap</span>
                    <input
                      type="number"
                      min={1}
                      max={2000}
                      value={builderMaxRecords}
                      onChange={(e) => setBuilderMaxRecords(Number(e.target.value))}
                    />
                  </label>

                  <label className="ct-field ct-field-full">
                    <span>Additional JQL Filter (optional)</span>
                    <input
                      type="text"
                      value={builderExtraJql}
                      onChange={(e) => setBuilderExtraJql(e.target.value)}
                      placeholder='e.g. labels = "security" AND statusCategory != Done'
                    />
                  </label>

                  {metadata && metadata.issueTypes.length > 0 && (
                    <div className="ct-field ct-field-full">
                      <span>Filter by Issue Types (leave all unchecked to include all types)</span>
                      <div className="ct-chip-row">
                        {metadata.issueTypes.map((it) => {
                          const checked = builderIssueTypes.includes(it.name);
                          return (
                            <label key={it.id} className="ct-check-chip">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setBuilderIssueTypes((prev) => [...prev, it.name]);
                                  } else {
                                    setBuilderIssueTypes((prev) =>
                                      prev.filter((name) => name !== it.name)
                                    );
                                  }
                                }}
                              />
                              <span>{it.name}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              ) : builderMode === 'change' ? (
                <>
                  <label className="ct-field">
                    <span>Target Repositories (comma-separated, optional)</span>
                    <input
                      type="text"
                      value={builderRepos}
                      onChange={(e) => setBuilderRepos(e.target.value)}
                      placeholder="e.g. identity-service, billing-api"
                    />
                  </label>

                  <label className="ct-field">
                    <span>Sensitive Path Prefixes (comma-separated)</span>
                    <input
                      type="text"
                      value={builderPathPatterns}
                      onChange={(e) => setBuilderPathPatterns(e.target.value)}
                      placeholder="e.g. auth/, identity/"
                    />
                  </label>

                  <label className="ct-field">
                    <span>Required Reviewer Group (R10 / R11)</span>
                    <input
                      type="text"
                      value={builderReviewerGroup}
                      onChange={(e) => setBuilderReviewerGroup(e.target.value)}
                      placeholder="e.g. security-reviewers (leave blank for any)"
                    />
                  </label>

                  <label className="ct-field">
                    <span>Required Linked Jira Label (R09, optional)</span>
                    <input
                      type="text"
                      value={builderRequiredJiraLabel}
                      onChange={(e) => setBuilderRequiredJiraLabel(e.target.value)}
                      placeholder="e.g. security-review (leave blank for any Jira issue)"
                    />
                  </label>
                </>
              ) : (
                <>
                  <label className="ct-field">
                    <span>Policy Page Labels Filter (comma-separated, optional)</span>
                    <input
                      type="text"
                      value={builderConfluenceLabels}
                      onChange={(e) => setBuilderConfluenceLabels(e.target.value)}
                      placeholder="e.g. security-policy (leave blank for all pages in space)"
                    />
                  </label>

                  <label className="ct-field">
                    <span>Max Policy Review Age (Days — 0 fails all pages for freshness test)</span>
                    <input
                      type="number"
                      min={0}
                      max={3650}
                      value={builderPolicyMaxAgeDays}
                      onChange={(e) => setBuilderPolicyMaxAgeDays(Number(e.target.value))}
                    />
                  </label>
                </>
              )}

              <label className="ct-field">
                <span>Rule Combination Logic</span>
                <select
                  value={builderGroupOp}
                  onChange={(e) =>
                    setBuilderGroupOp(e.target.value as 'all' | 'any' | 'at_least')
                  }
                >
                  <option value="all">ALL enabled rules must pass</option>
                  <option value="any">ANY enabled rule may pass</option>
                  <option value="at_least">AT LEAST N enabled rules must pass</option>
                </select>
              </label>

              {builderGroupOp === 'at_least' ? (
                <label className="ct-field">
                  <span>Minimum Passing Rules (N)</span>
                  <input
                    type="number"
                    min={1}
                    max={
                      builderMode === 'jira'
                        ? builderRules.length
                        : builderMode === 'change'
                          ? builderChangeRules.length
                          : builderConfluenceRules.length
                    }
                    value={builderGroupMin}
                    onChange={(e) => setBuilderGroupMin(Number(e.target.value))}
                  />
                </label>
              ) : (
                <label className="ct-field">
                  <span>Evidence Freshness Window (Days)</span>
                  <input
                    type="number"
                    min={0}
                    max={365}
                    value={builderWindowDays}
                    onChange={(e) => setBuilderWindowDays(Number(e.target.value))}
                  />
                </label>
              )}
            </div>

            {/* Declarative Rule Picker */}
            <div className="ct-mt-12">
              <span className="ct-kpi-label">
                {builderMode === 'jira'
                  ? 'Declarative Jira Rules (R01–R06)'
                  : builderMode === 'change'
                    ? 'Declarative Cross-System Change Rules (R09–R14)'
                    : 'Declarative Confluence Policy Rules (R02 & R07)'}
              </span>
              <div className="ct-rule-list ct-mt-8">
                {(builderMode === 'jira'
                  ? builderRules
                  : builderMode === 'change'
                    ? builderChangeRules
                    : builderConfluenceRules
                ).map((rule, idx) => (
                  <label key={rule.id} className="ct-rule-row">
                    <input
                      type="checkbox"
                      checked={rule.enabled}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        if (builderMode === 'jira') {
                          setBuilderRules((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, enabled: checked } : item
                            )
                          );
                        } else if (builderMode === 'change') {
                          setBuilderChangeRules((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, enabled: checked } : item
                            )
                          );
                        } else {
                          setBuilderConfluenceRules((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, enabled: checked } : item
                            )
                          );
                        }
                      }}
                    />
                    <div className="ct-rule-info">
                      <strong>{rule.label}</strong>
                      <span className="ct-small ct-muted">
                        ({rule.type} · {rule.severity})
                      </span>
                    </div>
                  </label>
                ))}
              </div>
            </div>

            <label className="ct-check-inline ct-mt-12">
              <input
                type="checkbox"
                checked={builderAllowEmpty}
                onChange={(e) => setBuilderAllowEmpty(e.target.checked)}
              />
              <span>
                Allow empty population (if unchecked, 0 matching records yields Insufficient
                Evidence)
              </span>
            </label>

            {/* Builder Actions */}
            <div className="ct-btn-row ct-mt-16">
              {builderMode === 'jira' && (
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary"
                  disabled={builderBusy !== null}
                  onClick={() => void handlePreviewScope()}
                >
                  {builderBusy === 'preview' ? 'Previewing...' : '1. Preview Live Scope'}
                </button>
              )}
              <button
                type="button"
                className="ct-btn ct-btn-secondary"
                disabled={builderBusy !== null}
                onClick={() => void handleDryRun()}
              >
                {builderBusy === 'dryrun'
                  ? 'Running Dry-Run...'
                  : builderMode === 'jira'
                    ? '2. Dry-Run Preview'
                    : builderMode === 'change'
                      ? '1. Dry-Run Against Ledger + Live Jira'
                      : '1. Dry-Run Against Live Confluence'}
              </button>
              <button
                type="submit"
                className="ct-btn ct-btn-primary"
                disabled={builderBusy !== null}
              >
                {builderBusy === 'save'
                  ? 'Saving...'
                  : builderMode === 'jira'
                    ? '3. Save & Evaluate Control'
                    : builderMode === 'change'
                      ? '2. Save & Evaluate Cross-System Control'
                      : '2. Save & Evaluate Policy Control'}
              </button>
            </div>
          </form>

          {/* Scope Preview Result */}
          {scopePreview && (
            <div className="ct-card">
              <h3>Live Jira Scope Preview</h3>
              <p className="ct-small ct-muted">
                JQL: <code>{scopePreview.jql || '—'}</code>
              </p>
              {scopePreview.ok ? (
                <>
                  <p className="ct-mt-8">
                    Matched <strong>{scopePreview.scannedCount}</strong> issue(s);{' '}
                    <strong>
                      {scopePreview.atLeast ? 'at least ' : ''}
                      {scopePreview.populationCount}
                    </strong>{' '}
                    in evaluated population.
                  </p>
                  {scopePreview.previewIssues.length > 0 && (
                    <ul className="ct-list ct-small ct-mt-8">
                      {scopePreview.previewIssues.map((iss) => (
                        <li key={iss.key}>
                          <strong>{iss.key}</strong> [{iss.issueType} · {iss.status}] —{' '}
                          {iss.summary} (Assignee: {iss.assignee ?? 'Unassigned'}, Due:{' '}
                          {iss.dueDate ?? 'None'})
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              ) : (
                <p className="ct-text-fail">{scopePreview.error?.message}</p>
              )}
            </div>
          )}

          {/* Dry-Run Preview Result */}
          {dryRunResult && (
            <div className="ct-card">
              <h3>Non-Persisted Dry-Run Preview</h3>
              <div className="ct-badge-row ct-mt-8">
                <span className={`ct-pill ct-state-${dryRunResult.previewResult.state}`}>
                  {STATE_LABELS[dryRunResult.previewResult.state]}
                </span>
                <span className={`ct-pill ct-conf-${dryRunResult.previewResult.confidence}`}>
                  {CONFIDENCE_LABELS[dryRunResult.previewResult.confidence]}
                </span>
                <span className="ct-meta-inline">
                  Pass: {dryRunResult.previewResult.counts.passed} · Fail:{' '}
                  {dryRunResult.previewResult.counts.failed} · Unknown:{' '}
                  {dryRunResult.previewResult.counts.unknown}
                </span>
              </div>
              <pre className="ct-pre ct-mt-8">{dryRunResult.ruleDescription}</pre>
            </div>
          )}
        </section>
      )}

      {/* ================================================================== */}
      {/* TAB 4: USER-OWNED EVIDENCE LEDGER (WP09 F11)                       */}
      {/* ================================================================== */}
      {activeTab === 'ledger' && (
        <section className="ct-section">
          {/* Ledger Summaries */}
          <div className="ct-card">
            <div className="ct-card-head">
              <div>
                <h2>User-Owned Evidence Ledger</h2>
                <p className="ct-small ct-muted">
                  Import PR / code change JSON bundles or enter records manually for cross-system
                  C2 verification against live Jira issues. Imported and manual evidence caps
                  control confidence at <strong>Moderate</strong> transparently.
                </p>
              </div>
              <div className="ct-btn-row">
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary"
                  onClick={() => void loadLedger(selectedLedgerFilter || undefined)}
                >
                  Refresh
                </button>
                <button
                  type="button"
                  className="ct-btn ct-btn-primary"
                  onClick={() => openManualEditorForRecord()}
                >
                  + Add Manual PR / Change
                </button>
              </div>
            </div>

            {loadingLedger ? (
              <p className="ct-muted">Loading evidence ledgers...</p>
            ) : ledgers.length === 0 ? (
              <p className="ct-muted ct-small">
                No evidence ledgers yet. Import a JSON batch or add a manual change record below.
              </p>
            ) : (
              <div className="ct-chip-row">
                <button
                  type="button"
                  className={`ct-btn ct-btn-xs ${
                    selectedLedgerFilter === '' ? 'ct-btn-primary' : 'ct-btn-secondary'
                  }`}
                  onClick={() => {
                    setSelectedLedgerFilter('');
                    void loadLedger();
                  }}
                >
                  All Ledgers ({ledgers.reduce((s, l) => s + l.recordCount, 0)})
                </button>
                {ledgers.map((l) => (
                  <div key={l.ledgerId} className="ct-ledger-chip">
                    <button
                      type="button"
                      className={`ct-btn ct-btn-xs ${
                        selectedLedgerFilter === l.ledgerId
                          ? 'ct-btn-primary'
                          : 'ct-btn-secondary'
                      }`}
                      onClick={() => {
                        setSelectedLedgerFilter(l.ledgerId);
                        void loadLedger(l.ledgerId);
                      }}
                    >
                      {l.ledgerId} ({l.recordCount}) · {l.modes.join('/')}
                    </button>
                    {confirmDeleteLedgerId === l.ledgerId ? (
                      <>
                        <button
                          type="button"
                          className="ct-btn ct-btn-danger ct-btn-xs"
                          disabled={ledgerBusy === 'delete'}
                          onClick={() => void handleDeleteLedger(l.ledgerId)}
                        >
                          Confirm
                        </button>
                        <button
                          type="button"
                          className="ct-btn-link"
                          onClick={() => setConfirmDeleteLedgerId(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="ct-btn-link"
                        onClick={() => setConfirmDeleteLedgerId(l.ledgerId)}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Manual PR / Change Editor Form */}
          {showManualForm && (
            <form
              className="ct-card ct-plan-box"
              onSubmit={(e) => void handleSaveManualRecord(e)}
            >
              <div className="ct-card-head">
                <div>
                  <h3>Manual PR / Change Evidence Editor</h3>
                  <p className="ct-small ct-muted">
                    Saving stamps <code>provenance.mode = manual</code> with your name and
                    timestamp.
                  </p>
                </div>
                <button
                  type="button"
                  className="ct-btn-link"
                  onClick={() => setShowManualForm(false)}
                >
                  Close
                </button>
              </div>

              <div className="ct-form-grid">
                <label className="ct-field">
                  <span>Ledger ID</span>
                  <input
                    type="text"
                    required
                    value={manualLedgerId}
                    onChange={(e) => setManualLedgerId(e.target.value)}
                    placeholder="auth-changes"
                  />
                </label>

                <label className="ct-field">
                  <span>Change / PR ID</span>
                  <input
                    type="text"
                    required
                    value={manualChangeId}
                    onChange={(e) => setManualChangeId(e.target.value)}
                    placeholder="PR-102"
                  />
                </label>

                <label className="ct-field">
                  <span>Repository</span>
                  <input
                    type="text"
                    required
                    value={manualRepo}
                    onChange={(e) => setManualRepo(e.target.value)}
                    placeholder="identity-service"
                  />
                </label>

                <label className="ct-field">
                  <span>Merged At (ISO-8601)</span>
                  <input
                    type="text"
                    value={manualMergedAt}
                    onChange={(e) => setManualMergedAt(e.target.value)}
                    placeholder="2026-12-17T10:00:00Z"
                  />
                </label>

                <label className="ct-field ct-field-full">
                  <span>Change Title</span>
                  <input
                    type="text"
                    required
                    value={manualTitle}
                    onChange={(e) => setManualTitle(e.target.value)}
                    placeholder="e.g. Harden OAuth session cookie verification"
                  />
                </label>

                <label className="ct-field">
                  <span>Changed Paths (comma-separated)</span>
                  <input
                    type="text"
                    value={manualPaths}
                    onChange={(e) => setManualPaths(e.target.value)}
                    placeholder="auth/login.ts, identity/token.ts"
                  />
                </label>

                <label className="ct-field">
                  <span>Linked Jira Issue Keys (comma-separated)</span>
                  <input
                    type="text"
                    value={manualJiraKeys}
                    onChange={(e) => setManualJiraKeys(e.target.value)}
                    placeholder="KAN-1, KAN-2"
                  />
                </label>

                <label className="ct-field">
                  <span>Approval Evidence (Four-Outcome Fidelity)</span>
                  <select
                    value={manualApprovalMode}
                    onChange={(e) =>
                      setManualApprovalMode(e.target.value as ApprovalFormMode)
                    }
                  >
                    <option value="approved">Approved by reviewer (pass / timing check)</option>
                    <option value="none">Explicitly 0 approvals (fail R10)</option>
                    <option value="omit">Approval evidence absent (unknown R10/R11)</option>
                  </select>
                </label>

                <label className="ct-field">
                  <span>CI Security Check Status</span>
                  <select
                    value={manualCheckMode}
                    onChange={(e) => setManualCheckMode(e.target.value as CheckFormMode)}
                  >
                    <option value="pass">Passed</option>
                    <option value="fail">Failed</option>
                    <option value="pending">Pending (unknown)</option>
                    <option value="omit">Absent (unknown)</option>
                  </select>
                </label>

                {manualApprovalMode === 'approved' && (
                  <>
                    <label className="ct-field">
                      <span>Reviewer Name</span>
                      <input
                        type="text"
                        value={manualApprovalBy}
                        onChange={(e) => setManualApprovalBy(e.target.value)}
                        placeholder="priya-sec"
                      />
                    </label>
                    <label className="ct-field">
                      <span>Reviewer Group</span>
                      <input
                        type="text"
                        value={manualApprovalGroup}
                        onChange={(e) => setManualApprovalGroup(e.target.value)}
                        placeholder="security-reviewers"
                      />
                    </label>
                    <label className="ct-field">
                      <span>Approved At (ISO-8601)</span>
                      <input
                        type="text"
                        value={manualApprovalAt}
                        onChange={(e) => setManualApprovalAt(e.target.value)}
                        placeholder="2026-12-17T09:00:00Z"
                      />
                    </label>
                  </>
                )}

                {manualCheckMode !== 'omit' && (
                  <label className="ct-field">
                    <span>CI Check Name</span>
                    <input
                      type="text"
                      value={manualCheckName}
                      onChange={(e) => setManualCheckName(e.target.value)}
                      placeholder="ci-security"
                    />
                  </label>
                )}

                <label className="ct-field">
                  <span>Referenced Exception ID (optional)</span>
                  <input
                    type="text"
                    value={manualExceptionId}
                    onChange={(e) => setManualExceptionId(e.target.value)}
                    placeholder="EXC-..."
                  />
                </label>

                <label className="ct-field">
                  <span>Source URL (optional, https://...)</span>
                  <input
                    type="url"
                    value={manualSourceUrl}
                    onChange={(e) => setManualSourceUrl(e.target.value)}
                    placeholder="https://bitbucket.org/org/repo/pull-requests/101"
                  />
                </label>
              </div>

              <div className="ct-btn-row ct-mt-12">
                <button
                  type="submit"
                  className="ct-btn ct-btn-primary"
                  disabled={ledgerBusy !== null}
                >
                  {ledgerBusy === 'manual' ? 'Saving...' : 'Save Manual Evidence Record'}
                </button>
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary"
                  onClick={() => setShowManualForm(false)}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          {/* JSON Batch Importer */}
          <form className="ct-card" onSubmit={(e) => void handleImportLedgerJson(e)}>
            <div className="ct-card-head">
              <div>
                <h3>Import Evidence JSON Batch</h3>
                <p className="ct-small ct-muted">
                  Paste a JSON array of PR/change objects (or <code>{'{ "records": [...] }'}</code>
                  ). Invalid batches are rejected atomically before writing.
                </p>
              </div>
              <button
                type="button"
                className="ct-btn ct-btn-secondary ct-btn-xs"
                onClick={handleInsertExamplePrBatch}
              >
                Insert Editable Example JSON
              </button>
            </div>

            <div className="ct-form-grid">
              <label className="ct-field">
                <span>Target Ledger ID</span>
                <input
                  type="text"
                  required
                  value={importLedgerId}
                  onChange={(e) => setImportLedgerId(e.target.value)}
                  placeholder="auth-changes"
                />
              </label>

              <label className="ct-field ct-field-full">
                <span>JSON Payload</span>
                <textarea
                  rows={7}
                  value={importJsonText}
                  onChange={(e) => setImportJsonText(e.target.value)}
                  placeholder='[{"changeId":"PR-101","repository":"identity-service","title":"...","changedPaths":["auth/login.ts"],"linkedJiraKeys":["KAN-1"],"approvals":[]}]'
                />
              </label>
            </div>

            <div className="ct-btn-row ct-mt-12">
              <button
                type="submit"
                className="ct-btn ct-btn-primary"
                disabled={ledgerBusy !== null || !importJsonText.trim()}
              >
                {ledgerBusy === 'import' ? 'Importing...' : 'Validate & Import JSON'}
              </button>
            </div>
          </form>

          {/* Stored Ledger Records Table */}
          <div className="ct-card">
            <h3>
              Stored Ledger Records ({ledgerRecords.length})
              {selectedLedgerFilter ? ` — ${selectedLedgerFilter}` : ''}
            </h3>
            {ledgerRecords.length === 0 ? (
              <p className="ct-muted ct-small">No records in this view yet.</p>
            ) : (
              <div className="ct-table-wrap">
                <table className="ct-table">
                  <thead>
                    <tr>
                      <th>Record</th>
                      <th>Repository &amp; Paths</th>
                      <th>Linked Jira Keys</th>
                      <th>Approvals &amp; Checks</th>
                      <th>Provenance</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledgerRecords.map((env) => {
                      const rec = env.record;
                      return (
                        <tr key={`${env.ledgerId}:${env.recordId}`}>
                          <td>
                            <div className="ct-bold">{env.recordId}</div>
                            <div className="ct-small ct-muted">
                              {rec.title ?? rec.subject ?? '—'}
                            </div>
                            <div className="ct-small ct-muted">Ledger: {env.ledgerId}</div>
                          </td>
                          <td className="ct-small">
                            <div>
                              <strong>{rec.repository ?? rec.recordType ?? '—'}</strong>
                            </div>
                            {rec.changedPaths && rec.changedPaths.length > 0 && (
                              <div className="ct-muted">{rec.changedPaths.join(', ')}</div>
                            )}
                          </td>
                          <td className="ct-small">
                            {rec.linkedJiraKeys && rec.linkedJiraKeys.length > 0 ? (
                              rec.linkedJiraKeys.join(', ')
                            ) : (
                              <span className="ct-text-fail">None</span>
                            )}
                          </td>
                          <td className="ct-small">
                            {rec.kind === 'change' ? (
                              <>
                                <div>
                                  Approvals:{' '}
                                  {rec.approvals === undefined ? (
                                    <span className="ct-text-warn">Absent (unknown)</span>
                                  ) : rec.approvals.length === 0 ? (
                                    <span className="ct-text-fail">0 (fail)</span>
                                  ) : (
                                    rec.approvals
                                      .map((a) => `${a.by}${a.group ? ` (${a.group})` : ''}`)
                                      .join(', ')
                                  )}
                                </div>
                                <div className="ct-muted">
                                  Checks:{' '}
                                  {rec.checks && rec.checks.length > 0
                                    ? rec.checks.map((c) => `${c.name}:${c.status}`).join(', ')
                                    : 'Absent (unknown)'}
                                </div>
                              </>
                            ) : (
                              <span>{rec.occurredAt ? formatDateTime(rec.occurredAt) : '—'}</span>
                            )}
                          </td>
                          <td>
                            <span
                              className={`ct-pill ${
                                rec.provenance.mode === 'manual'
                                  ? 'ct-pill-warn'
                                  : 'ct-pill-neutral'
                              }`}
                            >
                              {rec.provenance.mode}
                            </span>
                            {rec.provenance.editedBy && (
                              <div className="ct-small ct-muted ct-mt-4">
                                By {rec.provenance.editedBy}
                              </div>
                            )}
                            <div className="ct-small ct-muted">
                              {formatDateTime(
                                rec.provenance.lastEditedAt ?? rec.provenance.capturedAt
                              )}
                            </div>
                          </td>
                          <td>
                            <div className="ct-btn-row">
                              {rec.kind === 'change' && (
                                <button
                                  type="button"
                                  className="ct-btn ct-btn-secondary ct-btn-xs"
                                  onClick={() => openManualEditorForRecord(env)}
                                >
                                  Edit
                                </button>
                              )}
                              <button
                                type="button"
                                className="ct-btn-link"
                                disabled={ledgerBusy === 'delete'}
                                onClick={() =>
                                  void handleDeleteLedgerRecord(env.ledgerId, env.recordId)
                                }
                              >
                                Delete
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      {/* ================================================================== */}
      {/* TAB 5: AUDIT TRAIL                                                 */}
      {/* ================================================================== */}
      {activeTab === 'audit' && (
        <section className="ct-section">
          <div className="ct-card">
            <div className="ct-card-head">
              <h2>Tenant Audit Trail</h2>
              <div className="ct-btn-row">
                <select
                  value={auditControlFilter}
                  onChange={(e) => {
                    const val = e.target.value;
                    setAuditControlFilter(val);
                    void loadAudit(val || undefined);
                  }}
                >
                  <option value="">All controls</option>
                  {controls.map((c) => (
                    <option key={c.control.id} value={c.control.id}>
                      {c.control.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary"
                  onClick={() => void loadAudit(auditControlFilter || undefined)}
                >
                  Refresh
                </button>
                <button
                  type="button"
                  className="ct-btn ct-btn-primary"
                  onClick={() => void handleExportAudit()}
                >
                  Export JSON
                </button>
              </div>
            </div>

            {auditEvents.length === 0 ? (
              <p className="ct-muted">No audit events recorded yet.</p>
            ) : (
              <div className="ct-table-wrap">
                <table className="ct-table">
                  <thead>
                    <tr>
                      <th>Timestamp</th>
                      <th>Event</th>
                      <th>Actor</th>
                      <th>Control</th>
                      <th>Target</th>
                    </tr>
                  </thead>
                  <tbody>
                    {auditEvents.map((ev) => (
                      <tr key={ev.id}>
                        <td className="ct-small">{formatDateTime(ev.at)}</td>
                        <td>
                          <span className="ct-pill ct-pill-neutral">{ev.type}</span>
                        </td>
                        <td className="ct-small">{ev.actor}</td>
                        <td className="ct-small">{ev.controlId ?? '—'}</td>
                        <td className="ct-small">{ev.target ?? ev.evaluationId ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {exportedAuditJson && (
              <div className="ct-mt-12">
                <div className="ct-card-head">
                  <h3>Exported Audit JSON</h3>
                  <button
                    type="button"
                    className="ct-btn-link"
                    onClick={() => setExportedAuditJson(null)}
                  >
                    Hide
                  </button>
                </div>
                <pre className="ct-pre ct-pre-scroll">{exportedAuditJson}</pre>
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

// ============================================================================
// 6. Scoped Atlassian-Inspired Styles (Zero External CSS Dependencies)
// ============================================================================

const APP_STYLES = `
  .ct-root {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, "Helvetica Neue", sans-serif;
    color: #172B4D;
    background: #F7F8F9;
    min-height: 100vh;
    padding: 20px 24px 40px;
    box-sizing: border-box;
  }
  .ct-header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    margin-bottom: 12px;
  }
  .ct-brand-row {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .ct-logo {
    width: 36px;
    height: 36px;
    border-radius: 8px;
    background: #0C66E4;
    color: #FFFFFF;
    font-weight: 700;
    font-size: 14px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .ct-title {
    margin: 0;
    font-size: 20px;
    line-height: 1.2;
  }
  .ct-subtitle {
    margin: 2px 0 0;
    font-size: 12px;
    color: #44546F;
  }
  .ct-header-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .ct-disclaimer {
    background: #E9F2FF;
    border: 1px solid #CCE0FF;
    color: #0055CC;
    border-radius: 6px;
    padding: 8px 12px;
    font-size: 12px;
    margin-bottom: 12px;
  }
  .ct-banner {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 10px 14px;
    border-radius: 6px;
    font-size: 13px;
    margin-bottom: 12px;
  }
  .ct-banner-info { background: #E9F2FF; border: 1px solid #85B8FF; color: #0055CC; }
  .ct-banner-success { background: #DCFFF1; border: 1px solid #7EE2B8; color: #216E4E; }
  .ct-banner-warning { background: #FFF7D6; border: 1px solid #F5CD47; color: #7F5F01; }
  .ct-banner-error { background: #FFECEB; border: 1px solid #FD9891; color: #AE2E24; }

  .ct-job-bar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 10px 14px;
    border-radius: 6px;
    background: #FFFFFF;
    border: 1px solid #0C66E4;
    margin-bottom: 12px;
    font-size: 13px;
  }
  .ct-job-bar-warn { border-color: #E56910; background: #FFF3EB; }

  .ct-tabs {
    display: flex;
    gap: 4px;
    border-bottom: 2px solid #DFE1E6;
    margin-bottom: 16px;
    overflow-x: auto;
  }
  .ct-tab {
    background: transparent;
    border: none;
    padding: 10px 16px;
    font-size: 14px;
    font-weight: 600;
    color: #44546F;
    cursor: pointer;
    border-bottom: 2px solid transparent;
    margin-bottom: -2px;
    white-space: nowrap;
  }
  .ct-tab:disabled { opacity: 0.45; cursor: not-allowed; }
  .ct-tab-active {
    color: #0C66E4;
    border-bottom-color: #0C66E4;
  }

  .ct-section { display: flex; flex-direction: column; gap: 16px; }
  .ct-kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    gap: 12px;
  }
  .ct-kpi {
    background: #FFFFFF;
    border: 1px solid #DCDFE4;
    border-radius: 8px;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .ct-kpi-label {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #626F86;
  }
  .ct-kpi-value { font-size: 24px; font-weight: 700; color: #172B4D; }

  .ct-card {
    background: #FFFFFF;
    border: 1px solid #DCDFE4;
    border-radius: 8px;
    padding: 18px 20px;
  }
  .ct-card h2 { margin: 0; font-size: 17px; }
  .ct-card h3 { margin: 0 0 8px; font-size: 15px; }
  .ct-card-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    margin-bottom: 14px;
  }

  .ct-control-list { display: flex; flex-direction: column; gap: 10px; }
  .ct-control-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 14px;
    border: 1px solid #EBECF0;
    border-radius: 8px;
    background: #FAFBFC;
  }
  .ct-control-main { flex: 1 1 320px; min-width: 0; }
  .ct-control-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .ct-control-name-btn {
    background: none;
    border: none;
    padding: 0;
    font-size: 15px;
    font-weight: 700;
    color: #0C66E4;
    cursor: pointer;
    text-align: left;
  }
  .ct-control-name-btn:hover { text-decoration: underline; }
  .ct-version-tag {
    font-size: 11px;
    font-weight: 700;
    background: #EBECF0;
    color: #44546F;
    padding: 2px 6px;
    border-radius: 4px;
  }

  .ct-badge-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
  }
  .ct-pill {
    display: inline-flex;
    align-items: center;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    white-space: nowrap;
  }
  .ct-pill-neutral { background: #F1F2F4; color: #44546F; }
  .ct-pill-pass, .ct-state-ready_for_review, .ct-conf-high { background: #DCFFF1; color: #216E4E; }
  .ct-pill-warn, .ct-state-at_risk, .ct-conf-moderate, .ct-sev-medium { background: #FFF7D6; color: #7F5F01; }
  .ct-pill-fail, .ct-state-degraded, .ct-sev-critical { background: #FFECEB; color: #AE2E24; }
  .ct-state-blocked, .ct-conf-unknown { background: #F3F0FF; color: #5E4DB2; }
  .ct-state-insufficient_evidence, .ct-conf-low { background: #FFF3EB; color: #A54800; }
  .ct-sev-high { background: #FFE2BD; color: #974F0C; }
  .ct-sev-low { background: #E9F2FF; color: #0055CC; }

  .ct-detail-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
    gap: 12px;
  }
  .ct-path-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 12px;
  }
  .ct-path-card {
    background: #FAFBFC;
    border: 1px solid #DFE1E6;
    border-radius: 8px;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
  }
  .ct-path-card h3 {
    margin: 4px 0 0;
    font-size: 15px;
  }
  .ct-subbox {
    background: #F7F8F9;
    border: 1px solid #EBECF0;
    border-radius: 6px;
    padding: 12px;
  }

  .ct-btn-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .ct-btn {
    border: none;
    border-radius: 6px;
    padding: 8px 14px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }
  .ct-btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .ct-btn-primary { background: #0C66E4; color: #FFFFFF; }
  .ct-btn-primary:hover:not(:disabled) { background: #0055CC; }
  .ct-btn-secondary { background: #EBECF0; color: #172B4D; }
  .ct-btn-secondary:hover:not(:disabled) { background: #DCDFE4; }
  .ct-btn-danger { background: #CA3521; color: #FFFFFF; }
  .ct-btn-xs { padding: 5px 10px; font-size: 12px; }
  .ct-btn-link {
    background: none;
    border: none;
    padding: 0;
    color: #0C66E4;
    font-weight: 600;
    font-size: 12px;
    cursor: pointer;
    text-decoration: underline;
  }

  .ct-inline-panel {
    background: #F7F8F9;
    border: 1px solid #C1C7D0;
    border-radius: 6px;
    padding: 12px 14px;
  }
  .ct-plan-box {
    border: 1px solid #85B8FF;
    background: #FCFDFF;
  }
  .ct-plan-action {
    padding: 10px 12px;
    border: 1px solid #DFE1E6;
    border-radius: 6px;
    background: #FFFFFF;
  }
  .ct-exc-active, .ct-exc-approved { background: #DCFFF1; color: #216E4E; }
  .ct-exc-requested { background: #E9F2FF; color: #0055CC; }
  .ct-exc-expiring_soon { background: #FFF7D6; color: #7F5F01; }
  .ct-exc-expired, .ct-exc-rejected { background: #FFECEB; color: #AE2E24; }
  .ct-exc-closed { background: #F1F2F4; color: #44546F; }

  .ct-form-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 12px;
  }
  .ct-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
    font-weight: 600;
    color: #44546F;
  }
  .ct-field-full { grid-column: 1 / -1; }
  .ct-field input, .ct-field select, .ct-field textarea {
    font-family: inherit;
    font-size: 13px;
    padding: 8px 10px;
    border: 1px solid #C1C7D0;
    border-radius: 6px;
    background: #FFFFFF;
    color: #172B4D;
  }
  .ct-chip-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; }
  .ct-check-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    border-radius: 6px;
    background: #F1F2F4;
    font-size: 12px;
    cursor: pointer;
  }
  .ct-ledger-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 8px;
    border-radius: 6px;
    background: #F7F8F9;
    border: 1px solid #DFE1E6;
  }
  .ct-rule-list { display: flex; flex-direction: column; gap: 8px; }
  .ct-rule-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border: 1px solid #EBECF0;
    border-radius: 6px;
    background: #FAFBFC;
    cursor: pointer;
  }
  .ct-rule-info { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; font-size: 13px; }
  .ct-check-inline {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: #44546F;
    cursor: pointer;
  }

  .ct-table-wrap { overflow-x: auto; }
  .ct-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  .ct-table th {
    text-align: left;
    padding: 8px 10px;
    border-bottom: 2px solid #DFE1E6;
    font-size: 11px;
    text-transform: uppercase;
    color: #626F86;
  }
  .ct-table td {
    padding: 10px;
    border-bottom: 1px solid #EBECF0;
    vertical-align: top;
  }

  .ct-pre {
    background: #1D2125;
    color: #E6EDF3;
    padding: 12px;
    border-radius: 6px;
    font-size: 12px;
    overflow-x: auto;
    white-space: pre-wrap;
    margin: 6px 0 0;
  }
  .ct-pre-scroll { max-height: 320px; overflow-y: auto; }
  .ct-empty { text-align: center; padding: 28px 16px; }
  .ct-list { margin: 4px 0 0; padding-left: 18px; }
  .ct-muted { color: #626F86; }
  .ct-small { font-size: 12px; }
  .ct-bold { font-weight: 600; }
  .ct-block { display: block; margin-bottom: 4px; }
  .ct-meta-inline { font-size: 12px; color: #626F86; }
  .ct-text-pass { color: #216E4E; }
  .ct-text-fail { color: #AE2E24; }
  .ct-text-warn { color: #974F0C; }
  .ct-mt-4 { margin-top: 4px; }
  .ct-mt-8 { margin-top: 8px; }
  .ct-mt-12 { margin-top: 12px; }
  .ct-mt-16 { margin-top: 16px; }
`;

export default App;