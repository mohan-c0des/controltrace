/**
 * ControlTrace v3 — Shared Custom UI View-Model Types & Helpers (WP14C-1)
 *
 * Single source of truth for all Custom UI tabs (`App`, `ControlDetailTab`,
 * `ControlBuilderTab`, `LedgerAndSetupTabs`) so types remain strictly aligned
 * with `src/resolvers/index.ts`, `EvidenceDrawer.tsx`, `CoverageDashboard.tsx`,
 * and `RuleChecklist.tsx`.
 */

import { invoke, router } from '@forge/bridge';
import type {
  DrawerCheckResult,
  DrawerEvidenceRecord,
  DrawerFinding,
  DrawerSourceLink,
} from './EvidenceDrawer';

// ============================================================================
// 1. Core Domain-Aligned UI Types
// ============================================================================

export type ControlState =
  | 'ready_for_review'
  | 'at_risk'
  | 'degraded'
  | 'blocked'
  | 'insufficient_evidence';

export type Confidence = 'high' | 'moderate' | 'low' | 'unknown';
export type Severity = 'low' | 'medium' | 'high' | 'critical';
export type Outcome = 'pass' | 'fail' | 'unknown' | 'not_applicable';

export type TriageDecisionKind =
  | 'confirm'
  | 'accept_risk'
  | 'false_positive'
  | 'request_evidence'
  | 'assign_owner';

export type ExceptionStatus =
  | 'requested'
  | 'approved'
  | 'active'
  | 'expiring_soon'
  | 'expired'
  | 'rejected'
  | 'closed';

export type ActiveTab =
  | 'setup'
  | 'overview'
  | 'detail'
  | 'create'
  | 'ledger'
  | 'audit'
  | 'connections';
export type BuilderMode = 'jira' | 'change' | 'confluence' | 'incident' | 'access_review';
export type ApprovalFormMode = 'omit' | 'none' | 'approved';
export type CheckFormMode = 'omit' | 'pass' | 'fail' | 'pending';

export interface BannerMessage {
  tone: 'info' | 'success' | 'warning' | 'error';
  text: string;
}

export type ResolverResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; issues?: string[] } };

export interface ForgeViewContext {
  moduleKey?: string;
  extension?: {
    type?: string;
    issue?: { id?: string; key?: string };
    project?: { id?: string; key?: string };
    content?: { id?: string };
    space?: { id?: string; key?: string };
  };
}

// ============================================================================
// 2. Jira, Confluence & Workspace Metadata Types
// ============================================================================

export interface JiraProject {
  id: string;
  key: string;
  name: string;
}

export interface JiraIssueType {
  id: string;
  name: string;
  subtask: boolean;
}

export interface JiraLinkType {
  id: string;
  name: string;
  inward: string;
  outward: string;
}

export interface JiraFieldMeta {
  id: string;
  name: string;
  custom: boolean;
}

export interface ConfluenceSpace {
  id: string;
  key: string;
  name: string;
  type?: string;
  status?: string;
}

export interface ConfluenceEvidencePageLink {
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

export interface PublishedConfluencePageResult {
  action: 'created' | 'updated' | 'reused';
  link: ConfluenceEvidencePageLink;
}

export interface MarkdownEvidenceReport {
  filename: string;
  markdown: string;
}

export interface WorkspaceContextData {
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

export interface JiraMetadataBundle {
  projects: JiraProject[];
  fields: JiraFieldMeta[];
  linkTypes: JiraLinkType[];
  issueTypes: JiraIssueType[];
  permissions: Record<string, boolean>;
}

// ============================================================================
// 3. Control, Evaluation, Triage, Exception & Remediation View Models
// ============================================================================

export type SourceLink = DrawerSourceLink;
export type CheckResult = DrawerCheckResult;
export type Finding = DrawerFinding;
export type EvidenceRecord = DrawerEvidenceRecord;

export interface EvaluationResult {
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

export interface EvaluationDiff {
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

export interface Control {
  id: string;
  name: string;
  statement: string;
  policy?: {
    pageId: string;
    url: string;
    title?: string;
    section?: string;
    excerpt?: string;
  };
  owner?: string;
  severity: Severity;
  reviewWindowDays: number;
  version: number;
  createdAt: string;
  updatedAt: string;
  allowEmptyPopulation: boolean;
  scheduledDriftEnabled?: boolean;
  driftTrackingIssueKey?: string;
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
    ledger?: {
      recordTypes: string[];
      subjects?: string[];
      repositories?: string[];
    };
    populationFilter?: { field: string; op: string; value?: unknown }[];
    pathPatterns?: string[];
    maxRecords: number;
  };
  rules: unknown;
}

export interface JobRecord {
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

export interface StaleMarkerRecord {
  controlId: string;
  reason: string;
  triggeredByIssueKey?: string;
  markedAt: string;
}

export interface ControlOverviewItem {
  control: Control;
  ruleDescription: string;
  latestEvaluation: EvaluationResult | null;
  activeFindingCount: number;
  staleMarker: StaleMarkerRecord | null;
  activeJob: JobRecord | null;
}

export interface LedgerSummary {
  ledgerId: string;
  recordCount: number;
  changeCount: number;
  genericCount: number;
  modes: ('live' | 'imported' | 'manual')[];
  lastCapturedAt?: string;
}

export interface LedgerRecordEnvelope {
  ledgerId: string;
  recordId: string;
  record: EvidenceRecord;
}

export interface LedgerImportResult {
  ledgerId: string;
  mode: 'imported' | 'manual';
  importedCount: number;
  updatedCount: number;
  totalProcessed: number;
  records: LedgerRecordEnvelope[];
}

export interface StoredHistoryItem {
  id: string;
  evaluatedAt: string;
  evaluatedBy: string;
  state: ControlState;
  confidence: Confidence;
  priority: Severity;
  counts: EvaluationResult['counts'];
  compacted?: boolean;
}

export interface TriageDecision {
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

export interface ExceptionRecord {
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

export interface PlannedActionItem {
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

export interface DraftRepairPlanData {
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

export interface ExecutedActionResult {
  idemKey: string;
  actionType: 'jira_issue' | 'jira_link' | 'confluence_page' | 'confluence_update';
  status: 'planned' | 'created' | 'failed';
  targetId?: string;
  targetUrl?: string;
  error?: string;
  createdAt: string;
}

export interface ConfirmRepairPlanData {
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

export interface ControlDetailData {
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

export interface ScopePreviewData {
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

export interface DryRunData {
  validationErrors: string[];
  ruleDescription: string;
  previewResult: EvaluationResult;
  jql?: string;
}

export interface AuditEvent {
  id: string;
  at: string;
  actor: string;
  type: string;
  controlId?: string;
  evaluationId?: string;
  target?: string;
}

export interface StartEvaluationResponse {
  mode: 'sync' | 'async';
  reusedActiveJob: boolean;
  job: JobRecord;
  evaluation?: EvaluationResult;
  diff?: EvaluationDiff;
}

export interface JobStatusData {
  job: JobRecord;
  evaluation?: EvaluationResult | null;
  diff?: EvaluationDiff | null;
}

export interface PackManifestRecord {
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

export interface PackStepOutcome {
  id: string;
  label: string;
  status: 'done' | 'reused' | 'skipped' | 'failed';
  detail: string;
}

export interface PackVerificationItem {
  controlId: string;
  controlName: string;
  matched: boolean;
  expectedSummary: string;
  actualSummary: string;
  mismatchReasons: string[];
}

export interface PackInstallResult {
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

export interface PackResetResult {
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

export interface PackHealthReport {
  installed: boolean;
  healthy: boolean;
  manifest: PackManifestRecord | null;
  missingJiraKeys: string[];
  missingConfluencePageIds: string[];
  missingControlIds: string[];
  ledgerRecordCount: number;
  notes: string[];
}

export interface BitbucketCapabilityCheck {
  supported: boolean;
  detail: string;
}

export interface BitbucketCapabilityReport {
  connected: boolean;
  workspace: string;
  checkedAt: string;
  checkedRepository?: string;
  capabilities: {
    repositories: BitbucketCapabilityCheck;
    pullRequests: BitbucketCapabilityCheck;
    approvals: BitbucketCapabilityCheck;
    changedPaths: BitbucketCapabilityCheck;
    mergeMetadata: BitbucketCapabilityCheck;
    jiraKeys: BitbucketCapabilityCheck;
  };
  discoveredRepositories: string[];
}

export interface BitbucketConnectionView {
  configured: boolean;
  enabled: boolean;
  workspace: string;
  repositories: string[];
  reviewerGroup?: string;
  securityReviewers: string[];
  windowDays: number;
  hasToken: boolean;
  tokenHint?: string;
  updatedAt?: string;
  updatedBy?: string;
  lastCapabilityReport?: BitbucketCapabilityReport | null;
}

// ============================================================================
// 4. Display Labels & Shared Utility Functions
// ============================================================================

export const STATE_LABELS: Record<ControlState, string> = {
  ready_for_review: 'Ready for review',
  at_risk: 'At risk',
  degraded: 'Degraded',
  blocked: 'Blocked',
  insufficient_evidence: 'Insufficient evidence',
};

export const CONFIDENCE_LABELS: Record<Confidence, string> = {
  high: 'High confidence',
  moderate: 'Moderate confidence',
  low: 'Low confidence',
  unknown: 'Unknown confidence',
};

export const TRIAGE_LABELS: Record<TriageDecisionKind, string> = {
  confirm: 'Confirm finding',
  accept_risk: 'Accept risk (time-bounded)',
  false_positive: 'Mark false positive',
  request_evidence: 'Request evidence',
  assign_owner: 'Assign owner',
};

export const EXCEPTION_STATUS_LABELS: Record<ExceptionStatus, string> = {
  requested: 'Requested',
  approved: 'Approved',
  active: 'Active',
  expiring_soon: 'Expiring soon',
  expired: 'Expired',
  rejected: 'Rejected',
  closed: 'Closed',
};

export function defaultFutureDate(daysFromNow: number): string {
  const target = new Date(Date.now() + daysFromNow * 24 * 60 * 60 * 1000);
  return target.toISOString().slice(0, 10);
}

export function formatDateTime(iso?: string): string {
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

export async function openExternalUrl(url?: string): Promise<void> {
  if (!url) return;
  try {
    await router.open(url);
  } catch {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export async function callResolver<T>(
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

export function triggerFileDownload(
  filename: string,
  content: string,
  mimeType: string
): boolean {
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

export function openPrintableMarkdown(report: MarkdownEvidenceReport): boolean {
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