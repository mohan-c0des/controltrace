/**
 * ControlTrace v3 — Core Domain Types
 *
 * Pure TypeScript data contract shared across the domain evaluator, adapters,
 * services, resolvers, UI view models, and Rovo/MCP tool handlers.
 *
 * Hard constraints:
 * - Zero Forge or runtime platform imports.
 * - Evaluator reads `provenance.mode` only and never inspects `displayTags`.
 * - Four-outcome evaluation (`pass` | `fail` | `unknown` | `not_applicable`):
 *   unknown and missing data never collapse into pass.
 */

// ============================================================================
// 1. Primitives & Four-Outcome Evaluation Types
// ============================================================================

/** Four-outcome check status (three states plus explicit not_applicable). */
export type Outcome = 'pass' | 'fail' | 'unknown' | 'not_applicable';

/** Deterministic control assurance states derived strictly by the evaluator. */
export type ControlState =
  | 'ready_for_review'
  | 'at_risk'
  | 'degraded'
  | 'blocked'
  | 'insufficient_evidence';

/** Evidence confidence band, always reported separately from ControlState. */
export type Confidence = 'high' | 'moderate' | 'low' | 'unknown';

/** Transparent severity / priority band (never an opaque numerical score). */
export type Severity = 'low' | 'medium' | 'high' | 'critical';

/** Provenance mode of an evidence record — the only mode signal the evaluator uses. */
export type Mode = 'live' | 'imported' | 'manual';

/** Originating system for evidence records and source citations. */
export type System = 'jira' | 'confluence' | 'bitbucket' | 'ledger' | 'user';

// ============================================================================
// 2. Evidence & Provenance (Discriminated Union)
// ============================================================================

export interface Provenance {
  /** Only provenance field inspected by the evaluator for confidence scoring. */
  mode: Mode;
  /** Originating system identifier. */
  system: System;
  /** Stable identifier in the source system (issue key, page ID, PR ID, ledger ID). */
  sourceId: string;
  /** Direct browser URL to the source artifact when available. */
  sourceUrl?: string;
  /** ISO-8601 timestamp when the evidence was captured. */
  capturedAt: string;
  /** ISO-8601 timestamp of the last manual or system edit, if applicable. */
  lastEditedAt?: string;
  /** Actor who edited a manual or imported record. */
  editedBy?: string;
  /** UI display tags only. The evaluator strictly ignores this field. */
  displayTags?: string[];
}

export interface BaseEvidence {
  /** Stable composite identifier formatted as `${system}:${sourceId}`. */
  id: string;
  kind: 'jira_issue' | 'confluence_page' | 'change' | 'ledger';
  provenance: Provenance;
}

export interface JiraIssueLink {
  type: string;
  direction: 'in' | 'out';
  key: string;
  issueType?: string;
  createdAt?: string;
  statusCategory?: 'todo' | 'inprogress' | 'done';
}

export interface JiraIssueEvidence extends BaseEvidence {
  kind: 'jira_issue';
  key: string;
  projectKey: string;
  issueType: string;
  summary: string;
  status: string;
  statusCategory: 'todo' | 'inprogress' | 'done';
  priority?: string;
  labels: string[];
  components: string[];
  assignee?: string;
  reporter?: string;
  dueDate?: string;
  createdAt?: string;
  resolvedAt?: string;
  updatedAt?: string;
  links: JiraIssueLink[];
  /** Normalized custom and system field values. */
  fields: Record<string, string | number | boolean | string[] | null | undefined>;
  /**
   * Readability flags for fields and links.
   * When `fieldsReadable[field] === false`, rules return `unknown` instead of `fail`.
   */
  fieldsReadable: Record<string, boolean>;
}

export interface ConfluencePageEvidence extends BaseEvidence {
  kind: 'confluence_page';
  pageId: string;
  title: string;
  spaceKey: string;
  labels: string[];
  ownerAccountId?: string;
  /** Extracted owner identifier from labels or page metadata, if present. */
  ownerLabel?: string;
  lastUpdatedAt: string;
  versionNumber: number;
  /** Length-limited untrusted text excerpt; never treated as executable instructions. */
  excerpt?: string;
  /** Readability flags for metadata fields (e.g., labels). */
  fieldsReadable?: Record<string, boolean>;
}

export interface ChangeApproval {
  by: string;
  group?: string;
  /** Missing timestamp triggers `unknown` on merge-timing checks, never `pass`. */
  at?: string;
}

export interface ChangeCheck {
  name: string;
  status: 'pass' | 'fail' | 'pending';
  at?: string;
}

export interface ChangeEvidence extends BaseEvidence {
  kind: 'change';
  repository: string;
  changeId: string;
  title: string;
  author?: string;
  changedPaths: string[];
  linkedJiraKeys: string[];
  /** When `undefined`, approval evidence was absent from the record (`unknown`). */
  approvals?: ChangeApproval[];
  checks?: ChangeCheck[];
  mergedAt?: string;
  exceptionId?: string;
  /** Optional inline exception payload carried by an imported record. */
  inlineException?: ExceptionRecord;
}

export interface LedgerEvidence extends BaseEvidence {
  kind: 'ledger';
  recordType: string;
  subject: string;
  occurredAt: string;
  attributes: Record<string, string | number | boolean | string[]>;
}

export type Evidence =
  | JiraIssueEvidence
  | ConfluencePageEvidence
  | ChangeEvidence
  | LedgerEvidence;

// ============================================================================
// 3. Controls, Scope, Predicates & Recursive Rule Tree
// ============================================================================

export type PredicateOp = 'eq' | 'ne' | 'in' | 'contains' | 'exists' | 'gt' | 'lt';

export interface Predicate {
  field: string;
  op: PredicateOp;
  value?: unknown;
}

/** Full v3 rule catalogue (R01 through R14). */
export type RuleType =
  | 'field_required'        // R01
  | 'owner_required'        // R02
  | 'link_required'         // R03
  | 'status_allowed'        // R04
  | 'due_date_met'          // R05
  | 'within_sla_days'       // R06
  | 'freshness'             // R07
  | 'linked_item_timing'    // R08
  | 'linked_issue_required' // R09
  | 'reviewer_approval'     // R10
  | 'approval_before_merge' // R11
  | 'exception_valid'       // R12
  | 'checks_passed'         // R13
  | 'source_consistency';   // R14

export type RuleParamValue = string | number | boolean | string[];

export interface Rule {
  id: string;
  type: RuleType;
  label: string;
  severity: Severity;
  appliesTo: Evidence['kind'];
  /** Optional applicability predicates; if any fails, rule returns `not_applicable`. */
  when?: Predicate[];
  params: Record<string, RuleParamValue>;
}

export interface RuleGroup {
  op: 'all' | 'any' | 'at_least';
  /** Required when `op === 'at_least'`. */
  min?: number;
  label?: string;
  children: RuleNode[];
}

export type RuleNode = RuleGroup | Rule;

export interface JiraScope {
  projects: string[];
  issueTypes?: string[];
  jql?: string;
  dateField?: 'created' | 'updated' | 'resolved';
  from?: string;
  to?: string;
}

export interface ConfluenceScope {
  spaceKeys: string[];
  labels?: string[];
}

export interface LedgerScope {
  recordTypes: string[];
  subjects?: string[];
  repositories?: string[];
}

export interface ControlScope {
  jira?: JiraScope;
  confluence?: ConfluenceScope;
  ledger?: LedgerScope;
  /** Population filter predicates evaluated against normalized records. */
  populationFilter?: Predicate[];
  /** Configured sensitive path prefixes for `change` evidence. */
  pathPatterns?: string[];
  /** Hard cap on collected records (default 200). */
  maxRecords: number;
}

export interface ExceptionPolicy {
  allowExceptions: boolean;
  requireDistinctApprover: boolean;
  maxDurationDays: number;
  expiringSoonDays: number;
}

export interface ControlPolicySource {
  pageId: string;
  url: string;
  title?: string;
  section?: string;
  excerpt?: string;
}

export interface Control {
  id: string;
  name: string;
  statement: string;
  policy?: ControlPolicySource;
  owner?: string;
  severity: Severity;
  reviewWindowDays: number;
  scope: ControlScope;
  rules: RuleNode;
  exceptionPolicy: ExceptionPolicy;
  /** Default false: empty population produces `insufficient_evidence` unless true. */
  allowEmptyPopulation: boolean;
  /** Maximum ratio of unknown results before state drops to `insufficient_evidence` (default 0.1). */
  unknownThresholdRatio?: number;
  /** Opt-in periodic scheduled drift monitoring (P2 F21). */
  scheduledDriftEnabled?: boolean;
  /** Optional Jira issue key to comment on when scheduled drift is detected (F21). */
  driftTrackingIssueKey?: string;
  createdAt: string;
  updatedAt: string;
  version: number;
}

// ============================================================================
// 4. Collection Report & Evaluation Context
// ============================================================================

export type CollectionErrorKind =
  | 'permission_denied'
  | 'authentication_failed'
  | 'invalid_control'
  | 'rate_limited'
  | 'source_unavailable'
  | 'query_failed'
  | 'timeout';

export interface CollectionError {
  system: System;
  kind: CollectionErrorKind;
  message: string;
  required?: boolean;
}

export interface SourceCollectionStats {
  system: System;
  mode: Mode;
  matched: number;
  collected: number;
  pagesRead: number;
  truncated: boolean;
  capturedAt: string;
}

export interface CollectionReport {
  sources: SourceCollectionStats[];
  errors: CollectionError[];
  truncated: boolean;
  /** Set when Jira/Confluence reads ran as a specific user. */
  permissionNote?: string;
  /** Optional list of Jira issue keys known to exist for cross-system lookup (R09/R14). */
  resolvedJiraIndex?: Record<string, JiraIssueEvidence>;
  /** True when cross-system Jira lookup failed (causes R09/R14 to return `unknown`). */
  jiraLookupFailed?: boolean;
}

// ============================================================================
// 5. Results, Findings, Triage, Exceptions, Actions, Audit & Diff
// ============================================================================

export interface SourceLink {
  label: string;
  url?: string;
  system: System;
  sourceId: string;
}

export interface CheckResult {
  ruleId: string;
  ruleType: RuleType;
  recordId: string;
  status: Outcome;
  severity: Severity;
  /** Plain-language explanation generated deterministically from rule params and evidence. */
  reason: string;
  /** True when a valid, active, in-scope exception covered this failed check. */
  excepted?: boolean;
  /** Identifier of the exception that covered or failed this check, if any. */
  exceptionId?: string;
  refs: SourceLink[];
}

export type FindingStatus =
  | 'open'
  | 'confirmed'
  | 'accepted'
  | 'false_positive'
  | 'evidence_requested'
  | 'remediation_open'
  | 'resolved';

export interface Finding {
  /** Deterministic SHA-1 hash of `${controlId}|${ruleId}|${recordId}`. Stable across rechecks. */
  key: string;
  ruleId: string;
  ruleType: RuleType;
  recordId: string;
  severity: Severity;
  title: string;
  explanation: string;
  status: FindingStatus;
  refs: SourceLink[];
  humanReviewRequired: boolean;
  /** Explicit uncertainty note when missing/incomplete data affected this finding. */
  uncertaintyNote?: string;
  /** Set when a valid exception covers the finding. */
  excepted?: boolean;
  /** Set when a prior triage decision was invalidated due to expiry or changed evidence. */
  reopenedReason?: string;
}

export type TriageDecisionKind =
  | 'confirm'
  | 'accept_risk'
  | 'false_positive'
  | 'request_evidence'
  | 'assign_owner';

export interface TriageDecision {
  findingKey: string;
  decision: TriageDecisionKind;
  reason?: string;
  expiresAt?: string;
  owner?: string;
  /** SHA-1 hash of the underlying evidence record; changed evidence auto-reopens false_positive. */
  recordHash: string;
  decidedBy: string;
  decidedAt: string;
  evaluationId: string;
}

export type ExceptionStatus =
  | 'requested'
  | 'approved'
  | 'active'
  | 'expiring_soon'
  | 'expired'
  | 'rejected'
  | 'closed';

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

export type PlannedActionType =
  | 'jira_issue'
  | 'jira_link'
  | 'confluence_page'
  | 'confluence_update';

export interface RecommendedAction {
  id: string;
  actionType: PlannedActionType;
  ruleId?: string;
  title: string;
  description: string;
  affectedRecordIds: string[];
  affectedFindingKeys: string[];
  reversible: boolean;
}

export interface ScopeSummary {
  matched: number;
  evaluated: number;
  omitted: number;
  truncated: boolean;
  sources: {
    system: System;
    mode: Mode;
    count: number;
    capturedAt: string;
  }[];
  permissionNote?: string;
}

export interface OutcomeCounts {
  passed: number;
  failed: number;
  unknown: number;
  notApplicable: number;
}

export interface RecordRollup {
  recordId: string;
  kind: Evidence['kind'];
  status: Outcome;
  provenance: Provenance;
  checkCount: number;
  failedCount: number;
  unknownCount: number;
  exceptedCount: number;
}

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
  scopeSummary: ScopeSummary;
  counts: OutcomeCounts;
  recordRollups: RecordRollup[];
  checks: CheckResult[];
  findings: Finding[];
  actions: RecommendedAction[];
  incompleteReasons: string[];
}

export interface EvalContext {
  /** ISO-8601 evaluation clock timestamp. */
  now: string;
  /** Actor account ID or display label who triggered the run. */
  evaluatedBy: string;
  /** Optional explicit evaluation ID (deterministic for tests). */
  evaluationId?: string;
  /** Collection metadata, truncation flags, and errors from adapters. */
  collection: CollectionReport;
  /** Active triage decisions keyed by `findingKey`. */
  triage: Record<string, TriageDecision>;
  /** Exception records applicable to this control. */
  exceptions: ExceptionRecord[];
}

// ============================================================================
// 6. Action Execution, Audit Trail & Recheck Diff
// ============================================================================

export interface ActionRecord {
  /** Deterministic SHA-1 hash of `${controlId}|${evaluationId}|${actionType}|${targetScope}`. */
  idemKey: string;
  type: PlannedActionType;
  status: 'planned' | 'created' | 'failed';
  targetId?: string;
  targetUrl?: string;
  error?: string;
  createdAt: string;
}

export interface AuditEvent {
  id: string;
  at: string;
  actor: string;
  type: string;
  controlId?: string;
  evaluationId?: string;
  target?: string;
  before?: unknown;
  after?: unknown;
}

export interface DiffChange {
  key: string;
  ruleId: string;
  recordId: string;
  from: Outcome;
  to: Outcome;
  reason: string;
}

export interface EvaluationDiff {
  fromId: string;
  toId: string;
  resolved: string[];
  introduced: string[];
  changed: DiffChange[];
  unchanged: number;
  stateFrom: ControlState;
  stateTo: ControlState;
  confidenceFrom: Confidence;
  confidenceTo: Confidence;
}