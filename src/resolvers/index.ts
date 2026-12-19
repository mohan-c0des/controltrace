/**
 * ControlTrace v3 — Forge Custom UI Resolver Layer (WP07A)
 *
 * Exposes all tenant-scoped backend operations for the Custom UI (and shared
 * read-only tool parity) with Defense-in-Depth Layers 2, 4, 5, 8, and 9:
 * - Strict tenant isolation via `context.cloudId` (fails closed if absent).
 * - Strict Zod validation on every incoming payload.
 * - Secret-redacted, typed `{ ok: true, data } | { ok: false, error }` envelopes.
 * - Zero top-level Forge runtime imports so Node integration tests run cleanly
 *   using `InMemoryKvStore` + mock `JiraTransport` + `InMemoryEvaluationQueue`,
 *   while `src/index.ts` binds the exact same definitions to `@forge/resolver`.
 */

import { z, ZodError } from 'zod';
import {
  AdapterError,
  normalizeAdapterError,
  redactSecrets,
} from '../adapters/errors';
import {
  collectJiraEvidence,
  discoverJiraMetadata,
  previewJiraScope,
  resolveJiraIssuesByKeys,
  type JiraMetadataBundle,
  type JiraScopePreviewResult,
} from '../adapters/jira';
import {
  ConfluenceEvidenceService,
  collectConfluenceEvidence,
  createConfluenceCollector,
  discoverConfluenceMetadata,
  type ConfluenceMetadataBundle,
  type PublishedConfluencePageResult,
} from '../adapters/confluence';
import {
  describeRuleNode,
  diffEvaluations,
  validateControl,
} from '../domain/evaluator';
import { collectTargetKinds } from '../domain/population';
import {
  renderMarkdownEvidenceReport,
  type MarkdownEvidenceReport,
} from '../domain/markdownReport';
import type {
  ActionRecord,
  AuditEvent,
  ChangeEvidence,
  CheckResult,
  CollectionReport,
  Control,
  EvaluationDiff,
  EvaluationResult,
  Evidence,
  ExceptionRecord,
  Finding,
  JiraScope,
  Predicate,
  RuleNode,
  TriageDecision,
} from '../domain/types';
import type { JiraClient, JiraProjectDto } from '../integrations/jiraClient';
import type {
  ConfluenceClient,
  ConfluenceSpaceDto,
} from '../integrations/confluenceClient';
import { StorageError } from '../storage/keys';
import type {
  ConfluenceEvidencePageLink,
  ControlTraceRepositories,
  JobRecord,
  StaleMarkerRecord,
  StoredEvaluationRecord,
} from '../storage/repo';
import {
  ServiceNotFoundError,
  ServiceValidationError,
  createCoreServices,
  type ClockFn,
  type CreateControlInput,
  type UpdateControlInput,
} from '../services/core';
import {
  EvaluationService,
  type ConfluenceCollectorFn,
  type EvaluationQueueDispatcher,
  type StartEvaluationResult,
} from '../services/evaluation';
import {
  createGovernanceServices,
  type ConfluenceEvidencePublisherFn,
  type CreateExceptionInput,
  type TriageFindingInput,
} from '../services/remediation';
import {
  LedgerService,
  type LedgerImportResult,
  type LedgerRecordEnvelope,
  type LedgerRecordInput,
  type LedgerSummary,
} from '../services/ledger';
import {
  PackInstallerService,
  type PackHealthReport,
  type PackInstallResult,
  type PackResetResult,
} from '../services/pack';
import {
  createToolHandlers,
  type StoredDraftPlan,
  type ToolDataProvider,
} from '../tools/contract';

// ============================================================================
// 1. Resolver Request Context, Envelope & Dependency Contracts
// ============================================================================

export interface ForgeResolverContext {
  cloudId?: string;
  accountId?: string;
  siteUrl?: string;
  extension?: {
    project?: { id?: string; key?: string };
    issue?: { id?: string; key?: string };
  };
}

export interface ResolverRequest {
  payload?: unknown;
  context?: ForgeResolverContext;
}

export type ResolverResponse<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      error: {
        code: string;
        message: string;
        issues?: string[];
      };
    };

export interface ResolverDeps {
  siteId: string;
  actorAccountId: string;
  siteBaseUrl?: string;
  repos: ControlTraceRepositories;
  jiraClient?: JiraClient;
  confluenceClient?: ConfluenceClient;
  queue?: EvaluationQueueDispatcher;
  confluenceCollector?: ConfluenceCollectorFn;
  now?: ClockFn;
  pageSize?: number;
  maxPagesPerJob?: number;
  /** Optional Confluence evidence publisher hook (auto-derived from confluenceClient when omitted). */
  confluencePublisher?: ConfluenceEvidencePublisherFn;
  /** Optional write executor hook override for confirmed repair plans. */
  executeRepairPlan?: (
    draft: StoredDraftPlan,
    authorization: { authorizedBy: string; confirmationNote?: string }
  ) => Promise<ActionRecord[]>;
}

export type ResolverDepsFactory = (
  context: ForgeResolverContext
) => Promise<ResolverDeps> | ResolverDeps;

export interface ForgeResolverLike {
  define(
    functionKey: string,
    cb: (req: ResolverRequest) => Promise<unknown>
  ): unknown;
}

// ============================================================================
// 2. Strict Zod Input Schemas (Defense-in-Depth Layer 5)
// ============================================================================

const SafeIdSchema = z
  .string()
  .trim()
  .min(1, 'Identifier is required.')
  .max(160, 'Identifier is too long.')
  .regex(/^[a-zA-Z0-9._#-]+$/, 'Identifier contains disallowed characters.');

const ProjectKeySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z0-9_]{1,15}$/, 'Invalid Jira project key format.');

const SeveritySchema = z.enum(['low', 'medium', 'high', 'critical']);
const EvidenceKindSchema = z.enum([
  'jira_issue',
  'confluence_page',
  'change',
  'ledger',
]);

const RuleTypeSchema = z.enum([
  'field_required',
  'owner_required',
  'link_required',
  'status_allowed',
  'due_date_met',
  'within_sla_days',
  'freshness',
  'linked_item_timing',
  'linked_issue_required',
  'reviewer_approval',
  'approval_before_merge',
  'exception_valid',
  'checks_passed',
  'source_consistency',
]);

const PredicateSchema: z.ZodType<Predicate> = z.object({
  field: z.string().trim().min(1).max(120),
  op: z.enum(['eq', 'ne', 'in', 'contains', 'exists', 'gt', 'lt']),
  value: z.unknown().optional(),
});

const RuleParamValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
]);

const LeafRuleSchema = z.object({
  id: SafeIdSchema,
  type: RuleTypeSchema,
  label: z.string().trim().min(1).max(200),
  severity: SeveritySchema,
  appliesTo: EvidenceKindSchema,
  when: z.array(PredicateSchema).optional(),
  params: z.record(z.string(), RuleParamValueSchema),
});

const RuleNodeSchema: z.ZodType<RuleNode> = z.lazy(() =>
  z.union([
    z.object({
      op: z.enum(['all', 'any', 'at_least']),
      min: z.number().int().min(1).optional(),
      label: z.string().trim().max(200).optional(),
      children: z.array(RuleNodeSchema).min(1),
    }),
    LeafRuleSchema,
  ])
);

const JiraScopeSchema: z.ZodType<JiraScope> = z.object({
  projects: z.array(ProjectKeySchema).max(25),
  issueTypes: z.array(z.string().trim().min(1).max(80)).max(25).optional(),
  jql: z.string().trim().max(1000).optional(),
  dateField: z.enum(['created', 'updated', 'resolved']).optional(),
  from: z.string().trim().max(40).optional(),
  to: z.string().trim().max(40).optional(),
});

const ConfluenceScopeSchema = z.object({
  spaceKeys: z.array(z.string().trim().min(1).max(64)).max(25),
  labels: z.array(z.string().trim().min(1).max(100)).max(25).optional(),
});

const LedgerScopeSchema = z.object({
  recordTypes: z.array(z.string().trim().min(1).max(80)).max(25),
  subjects: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  repositories: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
});

const ControlScopeSchema = z.object({
  jira: JiraScopeSchema.optional(),
  confluence: ConfluenceScopeSchema.optional(),
  ledger: LedgerScopeSchema.optional(),
  populationFilter: z.array(PredicateSchema).max(25).optional(),
  pathPatterns: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  maxRecords: z.number().int().min(1).max(2000).default(200),
});

const ControlPolicySourceSchema = z.object({
  pageId: z.string().trim().min(1).max(64),
  url: z.string().trim().url().max(500),
  title: z.string().trim().max(200).optional(),
  section: z.string().trim().max(200).optional(),
  excerpt: z.string().trim().max(600).optional(),
});

const ExceptionPolicyPatchSchema = z.object({
  allowExceptions: z.boolean().optional(),
  requireDistinctApprover: z.boolean().optional(),
  maxDurationDays: z.number().int().min(1).max(365).optional(),
  expiringSoonDays: z.number().int().min(1).max(180).optional(),
});

const DiscoverMetadataInputSchema = z
  .object({
    projectKey: ProjectKeySchema.optional(),
  })
  .default({});

const PreviewJiraScopeInputSchema = z.object({
  scope: JiraScopeSchema,
  populationFilter: z.array(PredicateSchema).max(25).optional(),
  maxRecords: z.number().int().min(1).max(500).optional(),
  previewLimit: z.number().int().min(1).max(20).optional(),
  extraFields: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
});

const ControlIdInputSchema = z.object({
  controlId: SafeIdSchema,
});

const GetControlDetailInputSchema = z.object({
  controlId: SafeIdSchema,
  evaluationId: SafeIdSchema.optional(),
  historyLimit: z.number().int().min(1).max(50).optional(),
});

const CreateControlInputSchema = z.object({
  id: SafeIdSchema.optional(),
  name: z.string().trim().min(2).max(160),
  statement: z.string().trim().min(5).max(1000),
  policy: ControlPolicySourceSchema.optional(),
  owner: z.string().trim().max(120).optional(),
  severity: SeveritySchema,
  reviewWindowDays: z.number().int().min(0).max(3650),
  scope: ControlScopeSchema,
  rules: RuleNodeSchema,
  exceptionPolicy: ExceptionPolicyPatchSchema.optional(),
  allowEmptyPopulation: z.boolean().optional(),
  unknownThresholdRatio: z.number().min(0).max(1).optional(),
});

const UpdateControlInputSchema = z.object({
  controlId: SafeIdSchema,
  patch: z.object({
    name: z.string().trim().min(2).max(160).optional(),
    statement: z.string().trim().min(5).max(1000).optional(),
    policy: ControlPolicySourceSchema.nullable().optional(),
    owner: z.string().trim().max(120).optional(),
    severity: SeveritySchema.optional(),
    reviewWindowDays: z.number().int().min(0).max(3650).optional(),
    scope: ControlScopeSchema.optional(),
    rules: RuleNodeSchema.optional(),
    exceptionPolicy: ExceptionPolicyPatchSchema.optional(),
    allowEmptyPopulation: z.boolean().optional(),
    unknownThresholdRatio: z.number().min(0).max(1).optional(),
  }),
});

const DryRunControlInputSchema = z.object({
  control: CreateControlInputSchema,
  maxPreviewRecords: z.number().int().min(1).max(100).optional(),
});

const RunEvaluationInputSchema = z.object({
  controlId: SafeIdSchema,
  forceAsync: z.boolean().optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
  extraJiraFields: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
});

const JobIdInputSchema = z.object({
  jobId: SafeIdSchema,
});

const ListAuditInputSchema = z
  .object({
    controlId: SafeIdSchema.optional(),
    type: z.string().trim().min(1).max(80).optional(),
    yyyymm: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'Month must be YYYYMM.')
      .optional(),
    limit: z.number().int().min(1).max(500).optional(),
  })
  .default({});

const InvokeReadOnlyToolInputSchema = z.object({
  tool: z.enum([
    'list_controls',
    'check_control_status',
    'find_control_drift',
    'explain_control_finding',
    'draft_repair_plan',
  ]),
  input: z.unknown().optional(),
});

const TriageFindingInputSchema = z.object({
  controlId: SafeIdSchema,
  findingKey: SafeIdSchema,
  decision: z.enum([
    'confirm',
    'accept_risk',
    'false_positive',
    'request_evidence',
    'assign_owner',
  ]),
  reason: z.string().trim().max(1000).optional(),
  expiresAt: z.string().trim().max(40).optional(),
  owner: z.string().trim().max(120).optional(),
  evaluationId: SafeIdSchema.optional(),
});

const ClearFindingTriageInputSchema = z.object({
  controlId: SafeIdSchema,
  findingKey: SafeIdSchema,
});

const ListExceptionsInputSchema = z
  .object({
    controlId: SafeIdSchema.optional(),
  })
  .default({});

const CreateExceptionInputSchema = z.object({
  id: SafeIdSchema.optional(),
  controlId: SafeIdSchema,
  scope: z.object({
    repository: z.string().trim().min(1).max(160).optional(),
    recordIds: z.array(z.string().trim().min(1).max(160)).max(200).optional(),
  }),
  reason: z.string().trim().min(3).max(1000),
  owner: z.string().trim().min(1).max(120),
  expiresAt: z.string().trim().min(8).max(40),
  compensatingControl: z.string().trim().max(1000).optional(),
  sourceUrl: z.string().trim().url().max(500).optional(),
});

const ApproveExceptionInputSchema = z.object({
  exceptionId: SafeIdSchema,
  note: z.string().trim().max(500).optional(),
});

const ExceptionReasonActionSchema = z.object({
  exceptionId: SafeIdSchema,
  reason: z.string().trim().max(500).optional(),
});

const DraftRepairPlanResolverInputSchema = z.object({
  controlId: SafeIdSchema,
  evaluationId: SafeIdSchema.optional(),
  findingKeys: z.array(SafeIdSchema).max(200).optional(),
  targetProjectKey: ProjectKeySchema.optional(),
  targetSpaceKey: z.string().trim().min(1).max(64).optional(),
  owner: z.string().trim().min(1).max(120).optional(),
  dueDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Due date must be YYYY-MM-DD.')
    .optional(),
  includeConfluenceEvidencePage: z.boolean().optional(),
});

const ConfirmRepairPlanResolverInputSchema = z.object({
  planId: SafeIdSchema,
  confirmed: z.literal(true),
  confirmationNote: z.string().trim().max(500).optional(),
});

const ListLedgerRecordsInputSchema = z
  .object({
    ledgerId: SafeIdSchema.optional(),
  })
  .default({});

const ImportLedgerJsonInputSchema = z.object({
  ledgerId: SafeIdSchema,
  jsonText: z.string().min(1, 'JSON payload cannot be empty.'),
  mode: z.enum(['imported', 'manual']).optional(),
});

const UpsertManualLedgerRecordInputSchema = z.object({
  ledgerId: SafeIdSchema,
  record: z.record(z.string(), z.unknown()),
});

const DeleteLedgerRecordInputSchema = z.object({
  ledgerId: SafeIdSchema,
  recordId: SafeIdSchema,
});

const DeleteLedgerInputSchema = z.object({
  ledgerId: SafeIdSchema,
});

const DiscoverConfluenceMetadataInputSchema = z
  .object({
    spaceKey: z.string().trim().min(1).max(255).optional(),
  })
  .default({});

const PublishConfluenceEvidenceInputSchema = z.object({
  controlId: SafeIdSchema,
  evaluationId: SafeIdSchema.optional(),
  spaceKey: z.string().trim().min(1).max(255).optional(),
  note: z.string().trim().max(500).optional(),
});

const InstallSamplePackInputSchema = z.object({
  projectKey: ProjectKeySchema,
  confluenceSpaceKey: z.string().trim().min(1).max(255).optional(),
});

const GetIssuePanelFindingsInputSchema = z
  .object({
    issueKey: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z][A-Z0-9_]{1,15}-\d+$/, 'Invalid Jira issue key format.')
      .optional(),
  })
  .default({});

const ExportMarkdownEvidenceInputSchema = z.object({
  controlId: SafeIdSchema,
  evaluationId: SafeIdSchema.optional(),
});

// ============================================================================
// 3. View-Model Output Types
// ============================================================================

export interface WorkspaceContextData {
  siteId: string;
  siteBaseUrl?: string;
  actor: {
    accountId: string;
    displayName: string;
  };
  extensionProjectKey?: string;
  extensionIssueKey?: string;
  jiraConnected: boolean;
  jiraError?: string;
  projects: JiraProjectDto[];
  permissions: Record<string, boolean>;
  confluenceConnected: boolean;
  confluenceError?: string;
  confluenceSpaces: ConfluenceSpaceDto[];
  controlCount: number;
  recentAuditCount: number;
}

export interface ControlOverviewItem {
  control: Control;
  ruleDescription: string;
  latestEvaluation: EvaluationResult | null;
  activeFindingCount: number;
  staleMarker: StaleMarkerRecord | null;
  activeJob: JobRecord | null;
}

export interface ControlDetailData {
  control: Control;
  ruleDescription: string;
  latestEvaluation: EvaluationResult | null;
  previousEvaluation: EvaluationResult | null;
  diff: EvaluationDiff | null;
  evidence: Evidence[];
  history: StoredEvaluationRecord[];
  triage: Record<string, TriageDecision>;
  exceptions: ExceptionRecord[];
  evidencePageLink: ConfluenceEvidencePageLink | null;
  staleMarker: StaleMarkerRecord | null;
  activeJob: JobRecord | null;
}

export interface JobStatusData {
  job: JobRecord;
  evaluation?: EvaluationResult | null;
  diff?: EvaluationDiff | null;
}

export interface DryRunControlData {
  validationErrors: string[];
  ruleDescription: string;
  previewResult: EvaluationResult;
  jql?: string;
}

export interface IssuePanelControlItem {
  controlId: string;
  controlName: string;
  controlStatement: string;
  severity: Control['severity'];
  evaluationId: string | null;
  evaluatedAt: string | null;
  state: EvaluationResult['state'] | null;
  confidence: EvaluationResult['confidence'] | null;
  confidenceReasons: string[];
  staleMarker: StaleMarkerRecord | null;
  matchKind: 'direct_evidence' | 'linked_change';
  recordIds: string[];
  checks: CheckResult[];
  findings: Finding[];
  triage: Record<string, TriageDecision>;
  passedCount: number;
  failedCount: number;
  unknownCount: number;
}

export interface IssuePanelFindingsData {
  issueKey: string;
  projectKey: string;
  siteBaseUrl?: string;
  controls: IssuePanelControlItem[];
  totalFindings: number;
  actionableFindings: number;
  evaluatedControlCount: number;
  disclaimer: string;
}

// ============================================================================
// 4. Shared Helpers (Error Normalization, Tool Provider & Active Job Lookup)
// ============================================================================

const defaultClock: ClockFn = () => new Date().toISOString();

function toErrorResponse<T>(caught: unknown): ResolverResponse<T> {
  if (caught instanceof ZodError) {
    const issues = caught.issues.map((i) => {
      const path = i.path.length > 0 ? `${i.path.join('.')}: ` : '';
      return redactSecrets(`${path}${i.message}`);
    });
    return {
      ok: false,
      error: {
        code: 'validation_error',
        message: issues[0] ?? 'Invalid request payload.',
        issues,
      },
    };
  }

  if (caught instanceof ServiceValidationError) {
    return {
      ok: false,
      error: {
        code: 'validation_error',
        message: redactSecrets(caught.message),
        issues: caught.issues.map(redactSecrets),
      },
    };
  }

  if (caught instanceof ServiceNotFoundError) {
    return {
      ok: false,
      error: {
        code: 'not_found',
        message: redactSecrets(caught.message),
      },
    };
  }

  if (caught instanceof AdapterError) {
    return {
      ok: false,
      error: {
        code: caught.kind,
        message: redactSecrets(caught.message),
      },
    };
  }

  if (caught instanceof StorageError) {
    return {
      ok: false,
      error: {
        code: caught.code,
        message: redactSecrets(caught.message),
      },
    };
  }

  const rawMsg = caught instanceof Error ? caught.message : String(caught);
  return {
    ok: false,
    error: {
      code: 'internal_error',
      message: redactSecrets(rawMsg || 'Unexpected resolver error.'),
    },
  };
}

/**
 * Build a `ToolDataProvider` directly over a tenant's repositories so the UI,
 * Rovo actions, and Atlassian MCP handlers execute identical projections.
 */
export function buildToolDataProvider(
  deps: Pick<ResolverDeps, 'repos' | 'now' | 'executeRepairPlan'>
): ToolDataProvider {
  const now = deps.now ?? defaultClock;

  return {
    now,
    listControls: () => deps.repos.controls.list(),
    getControl: (controlId) => deps.repos.controls.get(controlId),
    getLatestEvaluation: (controlId) => deps.repos.evaluations.getLatest(controlId),
    getPreviousEvaluation: (controlId, beforeEvalId) =>
      deps.repos.evaluations.getPrevious(controlId, beforeEvalId),
    getEvaluationById: (controlId, evalId) =>
      deps.repos.evaluations.getById(controlId, evalId),
    getEvidenceForEvaluation: (_controlId, evalId) =>
      deps.repos.evaluations.getEvidence(evalId),
    saveDraftPlan: (draft) => deps.repos.actions.saveDraftPlan(draft),
    getDraftPlan: (planId) => deps.repos.actions.getDraftPlan(planId),
    executeRepairPlan: async (draft, authorization) => {
      if (deps.executeRepairPlan) {
        return deps.executeRepairPlan(draft, authorization);
      }
      throw new Error(
        'Repair plan execution is not wired in read-only mode. Enable WP08 write service to confirm plans.'
      );
    },
  };
}

async function getActiveJobForControl(
  repos: ControlTraceRepositories,
  controlId: string
): Promise<JobRecord | null> {
  const lock = await repos.jobs.getControlLock(controlId);
  if (!lock) return null;
  const job = await repos.jobs.get(lock.jobId);
  if (!job) return null;
  if (job.status === 'queued' || job.status === 'running') {
    return job;
  }
  return null;
}

function countActionableFindings(evaluation: EvaluationResult | null): number {
  if (!evaluation) return 0;
  return evaluation.findings.filter(
    (f) =>
      !f.excepted &&
      f.status !== 'accepted' &&
      f.status !== 'false_positive' &&
      f.status !== 'resolved'
  ).length;
}

// ============================================================================
// 5. Resolver Factory (Testable in Node & Bindable to `@forge/resolver`)
// ============================================================================

export function createControlTraceResolvers(getDeps: ResolverDepsFactory) {
  async function withContext<T>(
    req: ResolverRequest,
    fn: (deps: ResolverDeps, context: ForgeResolverContext) => Promise<T>
  ): Promise<ResolverResponse<T>> {
    try {
      const context: ForgeResolverContext = req?.context ?? {};
      if (!context.cloudId || !context.cloudId.trim()) {
        throw new StorageError(
          'invalid_key',
          'Missing Forge tenant cloudId in resolver context.'
        );
      }
      const deps = await getDeps(context);
      const data = await fn(deps, context);
      return { ok: true, data };
    } catch (caught) {
      return toErrorResponse<T>(caught);
    }
  }

  function buildEvaluationService(deps: ResolverDeps) {
    const core = createCoreServices(deps.repos, deps.now);
    const confluenceCollector =
      deps.confluenceCollector ??
      (deps.confluenceClient
        ? createConfluenceCollector(deps.confluenceClient, deps.siteBaseUrl)
        : undefined);
    const evaluations = new EvaluationService({
      repos: deps.repos,
      audit: core.audit,
      jiraClient: deps.jiraClient,
      queue: deps.queue,
      confluenceCollector,
      siteBaseUrl: deps.siteBaseUrl,
      pageSize: deps.pageSize,
      maxPagesPerJob: deps.maxPagesPerJob,
      now: deps.now,
    });
    return { core, evaluations };
  }

  function buildGovernance(deps: ResolverDeps) {
    const core = createCoreServices(deps.repos, deps.now);
    const confluencePublisher =
      deps.confluencePublisher ??
      (deps.confluenceClient
        ? new ConfluenceEvidenceService({
            repos: deps.repos,
            idempotency: core.idempotency,
            client: deps.confluenceClient,
            now: deps.now,
          }).asRepairPlanPublisher()
        : undefined);
    const governance = createGovernanceServices({
      repos: deps.repos,
      audit: core.audit,
      idempotency: core.idempotency,
      jiraClient: deps.jiraClient,
      confluencePublisher,
      now: deps.now,
    });
    return { core, governance };
  }

  function buildLedger(deps: ResolverDeps) {
    const core = createCoreServices(deps.repos, deps.now);
    const ledger = new LedgerService(deps.repos, core.audit, deps.now);
    return { core, ledger };
  }

  function buildPackInstaller(deps: ResolverDeps) {
    const core = createCoreServices(deps.repos, deps.now);
    const ledger = new LedgerService(deps.repos, core.audit, deps.now);
    const pack = new PackInstallerService({
      repos: deps.repos,
      audit: core.audit,
      controls: core.controls,
      ledger,
      jiraClient: deps.jiraClient,
      confluenceClient: deps.confluenceClient,
      siteBaseUrl: deps.siteBaseUrl,
      now: deps.now,
    });
    return { core, ledger, pack };
  }

  async function resolveActorDisplayName(deps: ResolverDeps): Promise<string> {
    if (deps.jiraClient) {
      try {
        const me = await deps.jiraClient.getMyself();
        if (me.displayName?.trim()) {
          return me.displayName.trim();
        }
      } catch {
        // Non-fatal: fall back to Forge accountId.
      }
    }
    return deps.actorAccountId;
  }

  const handlers = {
    /**
     * Load initial workspace context: acting user, Jira projects, permissions,
     * and local control/audit counts. Degrades gracefully if Jira permissions
     * are restricted so the user sees an explicit actionable message.
     */
    getWorkspaceContext: (req: ResolverRequest): Promise<ResolverResponse<WorkspaceContextData>> =>
      withContext(req, async (deps, context) => {
        const extensionProjectKey = context.extension?.project?.key;
        const extensionIssueKey = context.extension?.issue?.key;

        let displayName = deps.actorAccountId;
        let jiraConnected = false;
        let jiraError: string | undefined;
        let projects: JiraProjectDto[] = [];
        let permissions: Record<string, boolean> = {};
        let confluenceConnected = false;
        let confluenceError: string | undefined;
        let confluenceSpaces: ConfluenceSpaceDto[] = [];

        if (deps.jiraClient) {
          try {
            const [me, projPage, perms] = await Promise.all([
              deps.jiraClient.getMyself(),
              deps.jiraClient.listProjects({ maxResults: 100 }),
              deps.jiraClient.getMyPermissions({
                projectKey: extensionProjectKey,
                permissions: [
                  'BROWSE_PROJECTS',
                  'CREATE_ISSUES',
                  'LINK_ISSUES',
                  'EDIT_ISSUES',
                ],
              }),
            ]);
            displayName = me.displayName?.trim() || me.accountId || deps.actorAccountId;
            projects = projPage.values;
            permissions = perms;
            jiraConnected = true;
          } catch (caught) {
            const err = normalizeAdapterError(caught, 'jira', 'getWorkspaceContext');
            jiraConnected = false;
            jiraError = err.message;
          }
        } else {
          jiraError = 'Jira client is not configured.';
        }

        if (deps.confluenceClient) {
          try {
            const spacePage = await deps.confluenceClient.listSpaces({
              limit: 50,
              status: 'current',
            });
            confluenceSpaces = spacePage.results;
            confluenceConnected = true;
          } catch (caught) {
            const err = normalizeAdapterError(
              caught,
              'confluence',
              'getWorkspaceContext'
            );
            confluenceConnected = false;
            confluenceError = err.message;
          }
        } else {
          confluenceError = 'Confluence client is not configured.';
        }

        const [controls, recentAudit] = await Promise.all([
          deps.repos.controls.list(),
          deps.repos.audit.list({ limit: 50 }),
        ]);

        return {
          siteId: deps.siteId,
          siteBaseUrl: deps.siteBaseUrl,
          actor: {
            accountId: deps.actorAccountId,
            displayName,
          },
          extensionProjectKey,
          extensionIssueKey,
          jiraConnected,
          jiraError,
          projects,
          permissions,
          confluenceConnected,
          confluenceError,
          confluenceSpaces,
          controlCount: controls.length,
          recentAuditCount: recentAudit.length,
        };
      }),

    /**
     * Discover live Jira projects, system/custom fields, link types, issue types
     * for an optional project, and acting user permissions (F02 & F03).
     */
    discoverJiraMetadata: (
      req: ResolverRequest
    ): Promise<ResolverResponse<JiraMetadataBundle>> =>
      withContext(req, async (deps) => {
        const input = DiscoverMetadataInputSchema.parse(req?.payload ?? {});
        if (!deps.jiraClient) {
          throw new AdapterError({
            system: 'jira',
            kind: 'source_unavailable',
            message: 'Jira client is unavailable.',
          });
        }
        return discoverJiraMetadata(deps.jiraClient, input.projectKey);
      }),

    /**
     * Preview a candidate Jira scope & population filter before saving (F02).
     */
    previewJiraScope: (
      req: ResolverRequest
    ): Promise<ResolverResponse<JiraScopePreviewResult>> =>
      withContext(req, async (deps) => {
        const input = PreviewJiraScopeInputSchema.parse(req?.payload ?? {});
        if (!deps.jiraClient) {
          throw new AdapterError({
            system: 'jira',
            kind: 'source_unavailable',
            message: 'Jira client is unavailable.',
          });
        }
        return previewJiraScope(deps.jiraClient, {
          scope: input.scope,
          populationFilter: input.populationFilter,
          maxRecords: input.maxRecords,
          previewLimit: input.previewLimit,
          extraFields: input.extraFields,
          siteBaseUrl: deps.siteBaseUrl,
        });
      }),

    /**
     * List all controls in the current site with their latest evaluation state,
     * evidence confidence, active findings, stale markers, and running jobs.
     */
    listControls: (
      req: ResolverRequest
    ): Promise<ResolverResponse<ControlOverviewItem[]>> =>
      withContext(req, async (deps) => {
        const controls = await deps.repos.controls.list();
        const items: ControlOverviewItem[] = [];

        for (const control of controls) {
          const [latestEvaluation, staleMarker, activeJob] = await Promise.all([
            deps.repos.evaluations.getLatest(control.id),
            deps.repos.jobs.getStaleMarker(control.id),
            getActiveJobForControl(deps.repos, control.id),
          ]);

          items.push({
            control,
            ruleDescription: describeRuleNode(control.rules, control.name),
            latestEvaluation,
            activeFindingCount: countActionableFindings(latestEvaluation),
            staleMarker,
            activeJob,
          });
        }

        return items;
      }),

    /**
     * Load complete detail for a single control including latest/selected
     * evaluation, before/after diff, normalized evidence, evaluation history,
     * triage decisions, exceptions, stale marker, and active job status.
     */
    getControlDetail: (
      req: ResolverRequest
    ): Promise<ResolverResponse<ControlDetailData>> =>
      withContext(req, async (deps) => {
        const input = GetControlDetailInputSchema.parse(req?.payload ?? {});
        const control = await deps.repos.controls.get(input.controlId);
        if (!control) {
          throw new ServiceNotFoundError(`Control "${input.controlId}" not found.`);
        }

        const { governance } = buildGovernance(deps);
        const latestEvaluation = input.evaluationId
          ? await deps.repos.evaluations.getById(control.id, input.evaluationId)
          : await deps.repos.evaluations.getLatest(control.id);

        const [
          previousEvaluation,
          evidence,
          history,
          triage,
          exceptions,
          evidencePageLink,
          staleMarker,
          activeJob,
        ] = await Promise.all([
          latestEvaluation
            ? deps.repos.evaluations.getPrevious(control.id, latestEvaluation.id)
            : Promise.resolve(null),
          latestEvaluation
            ? deps.repos.evaluations.getEvidence(latestEvaluation.id)
            : Promise.resolve([]),
          deps.repos.evaluations.listHistory(control.id, input.historyLimit ?? 20),
          deps.repos.triage.listMap(control.id),
          governance.exceptions.list(control.id),
          deps.repos.actions.getEvidencePageLink(control.id),
          deps.repos.jobs.getStaleMarker(control.id),
          getActiveJobForControl(deps.repos, control.id),
        ]);

        const diff =
          previousEvaluation && latestEvaluation
            ? diffEvaluations(previousEvaluation, latestEvaluation)
            : null;

        return {
          control,
          ruleDescription: describeRuleNode(control.rules, control.name),
          latestEvaluation,
          previousEvaluation,
          diff,
          evidence,
          history,
          triage,
          exceptions,
          evidencePageLink,
          staleMarker,
          activeJob,
        };
      }),

    /**
     * Validate and create a new version-1 Control (F03).
     */
    createControl: (
      req: ResolverRequest
    ): Promise<ResolverResponse<{ control: Control; ruleDescription: string }>> =>
      withContext(req, async (deps) => {
        const parsed = CreateControlInputSchema.parse(req?.payload ?? {});
        const core = createCoreServices(deps.repos, deps.now);
        const control = await core.controls.create(
          parsed as CreateControlInput,
          deps.actorAccountId
        );
        return {
          control,
          ruleDescription: describeRuleNode(control.rules, control.name),
        };
      }),

    /**
     * Validate and update an existing Control, incrementing version (F03).
     */
    updateControl: (
      req: ResolverRequest
    ): Promise<ResolverResponse<{ control: Control; ruleDescription: string }>> =>
      withContext(req, async (deps) => {
        const parsed = UpdateControlInputSchema.parse(req?.payload ?? {});
        const core = createCoreServices(deps.repos, deps.now);
        const control = await core.controls.update(
          parsed.controlId,
          parsed.patch as UpdateControlInput,
          deps.actorAccountId
        );
        return {
          control,
          ruleDescription: describeRuleNode(control.rules, control.name),
        };
      }),

    /**
     * Delete a Control and all associated history/triage/markers.
     */
    deleteControl: (
      req: ResolverRequest
    ): Promise<ResolverResponse<{ deleted: true; controlId: string }>> =>
      withContext(req, async (deps) => {
        const parsed = ControlIdInputSchema.parse(req?.payload ?? {});
        const core = createCoreServices(deps.repos, deps.now);
        await core.controls.delete(parsed.controlId, deps.actorAccountId);
        return { deleted: true, controlId: parsed.controlId };
      }),

    /**
     * Non-persisted Control Builder dry-run against a bounded first page of
     * real Jira / Ledger evidence (F03).
     */
    dryRunControl: (
      req: ResolverRequest
    ): Promise<ResolverResponse<DryRunControlData>> =>
      withContext(req, async (deps) => {
        const parsed = DryRunControlInputSchema.parse(req?.payload ?? {});
        const core = createCoreServices(deps.repos, deps.now);
        const nowIso = (deps.now ?? defaultClock)();

        const candidate: Control = {
          id: parsed.control.id ?? 'ctl_dryrun_preview',
          name: parsed.control.name,
          statement: parsed.control.statement,
          policy: parsed.control.policy,
          owner: parsed.control.owner,
          severity: parsed.control.severity,
          reviewWindowDays: parsed.control.reviewWindowDays,
          scope: parsed.control.scope,
          rules: parsed.control.rules,
          exceptionPolicy: {
            allowExceptions: parsed.control.exceptionPolicy?.allowExceptions ?? true,
            requireDistinctApprover:
              parsed.control.exceptionPolicy?.requireDistinctApprover ?? true,
            maxDurationDays: parsed.control.exceptionPolicy?.maxDurationDays ?? 30,
            expiringSoonDays: parsed.control.exceptionPolicy?.expiringSoonDays ?? 14,
          },
          allowEmptyPopulation: parsed.control.allowEmptyPopulation ?? false,
          unknownThresholdRatio: parsed.control.unknownThresholdRatio,
          createdAt: nowIso,
          updatedAt: nowIso,
          version: 1,
        };

        const validationErrors = validateControl(candidate);
        const targetKinds = collectTargetKinds(candidate.rules);
        const evidence: Evidence[] = [];
        const collection: Partial<CollectionReport> = {
          sources: [],
          errors: [],
          truncated: false,
        };
        let jql: string | undefined;

        if (validationErrors.length === 0) {
          if (targetKinds.includes('jira_issue') && candidate.scope.jira && deps.jiraClient) {
            const col = await collectJiraEvidence(deps.jiraClient, {
              scope: candidate.scope.jira,
              maxRecords: parsed.maxPreviewRecords ?? Math.min(50, candidate.scope.maxRecords),
              maxPages: 1,
              capturedAt: nowIso,
              siteBaseUrl: deps.siteBaseUrl,
            });
            jql = col.jql;
            evidence.push(...col.evidence);
            collection.sources = [col.stats];
            collection.errors = col.errors;
            collection.truncated = col.truncated;
          }

          if (targetKinds.includes('change') || targetKinds.includes('ledger')) {
            const ledgerItems = await deps.repos.ledger.listAll();
            evidence.push(...ledgerItems);

            if (deps.jiraClient) {
              const linkedKeys = new Set<string>();
              for (const rec of ledgerItems) {
                if (rec.kind === 'change') {
                  for (const key of (rec as ChangeEvidence).linkedJiraKeys) {
                    if (key.trim()) linkedKeys.add(key.trim().toUpperCase());
                  }
                }
              }
              if (linkedKeys.size > 0) {
                const lookup = await resolveJiraIssuesByKeys(
                  deps.jiraClient,
                  Array.from(linkedKeys),
                  {
                    capturedAt: nowIso,
                    siteBaseUrl: deps.siteBaseUrl,
                  }
                );
                collection.resolvedJiraIndex = lookup.resolvedJiraIndex;
                collection.jiraLookupFailed = lookup.jiraLookupFailed;
                if (lookup.errors.length > 0) {
                  collection.errors = [...(collection.errors ?? []), ...lookup.errors];
                }
                evidence.push(...lookup.evidence);
              }
            }
          }

          if (
            targetKinds.includes('confluence_page') &&
            candidate.scope.confluence &&
            deps.confluenceClient
          ) {
            const confCol = await collectConfluenceEvidence(deps.confluenceClient, {
              scope: candidate.scope.confluence,
              maxRecords:
                parsed.maxPreviewRecords ?? Math.min(50, candidate.scope.maxRecords),
              maxPagesPerSpace: 1,
              capturedAt: nowIso,
              siteBaseUrl: deps.siteBaseUrl,
            });
            evidence.push(...confCol.evidence);
            collection.sources = [...(collection.sources ?? []), confCol.stats];
            collection.errors = [...(collection.errors ?? []), ...confCol.errors];
            if (confCol.truncated) collection.truncated = true;
          }
        }

        const preview = core.controls.dryRunPreview({
          control: candidate,
          evidence,
          evaluatedBy: deps.actorAccountId,
          collection,
        });

        return {
          validationErrors: preview.validationErrors,
          ruleDescription: describeRuleNode(candidate.rules, candidate.name),
          previewResult: preview.previewResult,
          jql,
        };
      }),

    /**
     * Start a live evaluation (synchronous fast path for small scopes, or
     * async chunked job via `@forge/events` v2 for multi-page scopes) (F04).
     */
    runEvaluation: (
      req: ResolverRequest
    ): Promise<ResolverResponse<StartEvaluationResult>> =>
      withContext(req, async (deps) => {
        const input = RunEvaluationInputSchema.parse(req?.payload ?? {});
        const { evaluations } = buildEvaluationService(deps);
        const actorDisplayName = await resolveActorDisplayName(deps);
        return evaluations.startEvaluation({
          controlId: input.controlId,
          actor: deps.actorAccountId,
          actorDisplayName,
          extraJiraFields: input.extraJiraFields,
          pageSize: input.pageSize,
          forceAsync: input.forceAsync,
        });
      }),

    /**
     * Poll an async evaluation job's progress and return the completed
     * EvaluationResult + diff automatically once finished (F04).
     */
    getJobStatus: (
      req: ResolverRequest
    ): Promise<ResolverResponse<JobStatusData>> =>
      withContext(req, async (deps) => {
        const input = JobIdInputSchema.parse(req?.payload ?? {});
        const { evaluations } = buildEvaluationService(deps);
        const job = await evaluations.getJobStatus(input.jobId);
        if (!job) {
          throw new ServiceNotFoundError(`Job "${input.jobId}" not found.`);
        }

        let evaluation: EvaluationResult | null = null;
        let diff: EvaluationDiff | null = null;

        if (job.status === 'completed' && job.controlId && job.evaluationId) {
          evaluation = await deps.repos.evaluations.getById(
            job.controlId,
            job.evaluationId
          );
          if (evaluation) {
            const prev = await deps.repos.evaluations.getPrevious(
              job.controlId,
              evaluation.id
            );
            if (prev) {
              diff = diffEvaluations(prev, evaluation);
            }
          }
        }

        return { job, evaluation, diff };
      }),

    /**
     * Request safe mid-run cancellation of an active evaluation job (F04).
     */
    cancelEvaluation: (req: ResolverRequest): Promise<ResolverResponse<JobRecord>> =>
      withContext(req, async (deps) => {
        const input = JobIdInputSchema.parse(req?.payload ?? {});
        const { evaluations } = buildEvaluationService(deps);
        return evaluations.cancelEvaluation(input.jobId, deps.actorAccountId);
      }),

    /**
     * Resume a failed chunked evaluation job from its saved cursor (F15).
     */
    resumeEvaluation: (
      req: ResolverRequest
    ): Promise<ResolverResponse<StartEvaluationResult>> =>
      withContext(req, async (deps) => {
        const input = JobIdInputSchema.parse(req?.payload ?? {});
        const { evaluations } = buildEvaluationService(deps);
        return evaluations.resumeEvaluation(input.jobId, deps.actorAccountId);
      }),

    /**
     * List monthly-partitioned audit trail events newest-first (F14).
     */
    listAuditEvents: (req: ResolverRequest): Promise<ResolverResponse<AuditEvent[]>> =>
      withContext(req, async (deps) => {
        const input = ListAuditInputSchema.parse(req?.payload ?? {});
        const core = createCoreServices(deps.repos, deps.now);
        return core.audit.list(input);
      }),

    /**
     * Export filtered audit trail as formatted JSON (F14).
     */
    exportAuditJson: (
      req: ResolverRequest
    ): Promise<ResolverResponse<{ filename: string; json: string }>> =>
      withContext(req, async (deps) => {
        const input = ListAuditInputSchema.parse(req?.payload ?? {});
        const core = createCoreServices(deps.repos, deps.now);
        const json = await core.audit.exportJson(input);
        const stamp = (deps.now ?? defaultClock)().slice(0, 10);
        return {
          filename: `controltrace-audit-${stamp}.json`,
          json,
        };
      }),

    /**
     * Shared read-only Rovo/MCP tool contract entry point for UI parity checks.
     */
    invokeReadOnlyTool: (req: ResolverRequest): Promise<ResolverResponse<unknown>> =>
      withContext(req, async (deps) => {
        const parsed = InvokeReadOnlyToolInputSchema.parse(req?.payload ?? {});
        const tools = createToolHandlers(buildToolDataProvider(deps));

        switch (parsed.tool) {
          case 'list_controls':
            return tools.listControls(parsed.input);
          case 'check_control_status':
            return tools.checkControlStatus(parsed.input);
          case 'find_control_drift':
            return tools.findControlDrift(parsed.input);
          case 'explain_control_finding':
            return tools.explainControlFinding(parsed.input);
          case 'draft_repair_plan':
            return tools.draftRepairPlan(parsed.input);
        }
      }),

    /**
     * Record a finding triage decision (`confirm`, `accept_risk`, `false_positive`,
     * `request_evidence`, `assign_owner`) anchored to the evidence record hash (F07).
     */
    triageFinding: (
      req: ResolverRequest
    ): Promise<ResolverResponse<TriageDecision>> =>
      withContext(req, async (deps) => {
        const parsed = TriageFindingInputSchema.parse(req?.payload ?? {});
        const { governance } = buildGovernance(deps);
        return governance.triage.decide(
          parsed as TriageFindingInput,
          deps.actorAccountId
        );
      }),

    /**
     * Clear an existing triage decision so a finding returns to `open` on Recheck (F07).
     */
    clearFindingTriage: (
      req: ResolverRequest
    ): Promise<ResolverResponse<{ cleared: boolean }>> =>
      withContext(req, async (deps) => {
        const parsed = ClearFindingTriageInputSchema.parse(req?.payload ?? {});
        const { governance } = buildGovernance(deps);
        return governance.triage.clear(
          parsed.controlId,
          parsed.findingKey,
          deps.actorAccountId
        );
      }),

    /**
     * List control exceptions with live computed `expiring_soon` / `expired` status (F13).
     */
    listExceptions: (
      req: ResolverRequest
    ): Promise<ResolverResponse<ExceptionRecord[]>> =>
      withContext(req, async (deps) => {
        const parsed = ListExceptionsInputSchema.parse(req?.payload ?? {});
        const { governance } = buildGovernance(deps);
        return governance.exceptions.list(parsed.controlId);
      }),

    /**
     * Request a scoped, time-bounded exception validated against the control's policy (F13).
     */
    createException: (
      req: ResolverRequest
    ): Promise<ResolverResponse<ExceptionRecord>> =>
      withContext(req, async (deps) => {
        const parsed = CreateExceptionInputSchema.parse(req?.payload ?? {});
        const { governance } = buildGovernance(deps);
        return governance.exceptions.create(
          parsed as CreateExceptionInput,
          deps.actorAccountId
        );
      }),

    /**
     * Approve a requested exception (enforces distinct-approver separation of duties).
     */
    approveException: (
      req: ResolverRequest
    ): Promise<ResolverResponse<ExceptionRecord>> =>
      withContext(req, async (deps) => {
        const parsed = ApproveExceptionInputSchema.parse(req?.payload ?? {});
        const { governance } = buildGovernance(deps);
        return governance.exceptions.approve(
          parsed.exceptionId,
          deps.actorAccountId,
          parsed.note
        );
      }),

    /**
     * Reject a pending exception request.
     */
    rejectException: (
      req: ResolverRequest
    ): Promise<ResolverResponse<ExceptionRecord>> =>
      withContext(req, async (deps) => {
        const parsed = ExceptionReasonActionSchema.parse(req?.payload ?? {});
        const { governance } = buildGovernance(deps);
        return governance.exceptions.reject(
          parsed.exceptionId,
          deps.actorAccountId,
          parsed.reason
        );
      }),

    /**
     * Close/revoke an exception early so failures resume counting on Recheck.
     */
    closeException: (
      req: ResolverRequest
    ): Promise<ResolverResponse<ExceptionRecord>> =>
      withContext(req, async (deps) => {
        const parsed = ExceptionReasonActionSchema.parse(req?.payload ?? {});
        const { governance } = buildGovernance(deps);
        return governance.exceptions.close(
          parsed.exceptionId,
          deps.actorAccountId,
          parsed.reason
        );
      }),

    /**
     * Step 1 of Two-Step Confirmed Remediation: draft a minimal repair plan with
     * deterministic `planId` and idempotency keys without performing external writes (F08).
     */
    draftRepairPlan: (req: ResolverRequest): Promise<ResolverResponse<unknown>> =>
      withContext(req, async (deps) => {
        const parsed = DraftRepairPlanResolverInputSchema.parse(req?.payload ?? {});
        const tools = createToolHandlers(buildToolDataProvider(deps));
        return tools.draftRepairPlan(parsed);
      }),

    /**
     * Step 2 of Two-Step Confirmed Remediation: execute a drafted plan idempotently
     * after explicit human confirmation, deriving actor identity server-side (F08).
     */
    confirmRepairPlan: (req: ResolverRequest): Promise<ResolverResponse<unknown>> =>
      withContext(req, async (deps) => {
        const parsed = ConfirmRepairPlanResolverInputSchema.parse(req?.payload ?? {});
        const { governance } = buildGovernance(deps);
        const authorizedBy = await resolveActorDisplayName(deps);
        const tools = createToolHandlers(
          buildToolDataProvider({
            repos: deps.repos,
            now: deps.now,
            executeRepairPlan:
              deps.executeRepairPlan ??
              ((draft, auth) =>
                governance.remediation.executeRepairPlan(draft, auth)),
          })
        );
        return tools.confirmRepairPlan({
          planId: parsed.planId,
          confirmed: parsed.confirmed,
          authorizedBy,
          confirmationNote: parsed.confirmationNote,
        });
      }),

    /**
     * List all user-owned Evidence Ledgers with counts and provenance modes (F11).
     */
    listLedgers: (req: ResolverRequest): Promise<ResolverResponse<LedgerSummary[]>> =>
      withContext(req, async (deps) => {
        const { ledger } = buildLedger(deps);
        return ledger.listLedgers();
      }),

    /**
     * List normalized Evidence Ledger records (all ledgers or filtered by ledgerId) (F11).
     */
    listLedgerRecords: (
      req: ResolverRequest
    ): Promise<ResolverResponse<LedgerRecordEnvelope[]>> =>
      withContext(req, async (deps) => {
        const parsed = ListLedgerRecordsInputSchema.parse(req?.payload ?? {});
        const { ledger } = buildLedger(deps);
        return ledger.listRecords(parsed.ledgerId);
      }),

    /**
     * Validate and import a JSON batch of change or generic ledger records (F11).
     */
    importLedgerJson: (
      req: ResolverRequest
    ): Promise<ResolverResponse<LedgerImportResult>> =>
      withContext(req, async (deps) => {
        const parsed = ImportLedgerJsonInputSchema.parse(req?.payload ?? {});
        const { ledger } = buildLedger(deps);
        const actor = await resolveActorDisplayName(deps);
        return ledger.importJson(parsed, actor);
      }),

    /**
     * Create or manually edit a single Evidence Ledger record, stamping `mode: 'manual'`,
     * `editedBy`, and `lastEditedAt` (F11).
     */
    upsertManualLedgerRecord: (
      req: ResolverRequest
    ): Promise<ResolverResponse<LedgerRecordEnvelope>> =>
      withContext(req, async (deps) => {
        const parsed = UpsertManualLedgerRecordInputSchema.parse(req?.payload ?? {});
        const { ledger } = buildLedger(deps);
        const actor = await resolveActorDisplayName(deps);
        return ledger.upsertManualRecord(
          {
            ledgerId: parsed.ledgerId,
            record: parsed.record as unknown as LedgerRecordInput,
          },
          actor
        );
      }),

    /**
     * Delete a single Evidence Ledger record and write an audit event (F11).
     */
    deleteLedgerRecord: (
      req: ResolverRequest
    ): Promise<ResolverResponse<{ deleted: boolean }>> =>
      withContext(req, async (deps) => {
        const parsed = DeleteLedgerRecordInputSchema.parse(req?.payload ?? {});
        const { ledger } = buildLedger(deps);
        const actor = await resolveActorDisplayName(deps);
        return ledger.deleteRecord(parsed.ledgerId, parsed.recordId, actor);
      }),

    /**
     * Delete an entire Evidence Ledger and all records inside it (F11).
     */
    deleteLedger: (
      req: ResolverRequest
    ): Promise<ResolverResponse<{ deletedCount: number }>> =>
      withContext(req, async (deps) => {
        const parsed = DeleteLedgerInputSchema.parse(req?.payload ?? {});
        const { ledger } = buildLedger(deps);
        const actor = await resolveActorDisplayName(deps);
        return ledger.deleteLedger(parsed.ledgerId, actor);
      }),

    /**
     * Discover accessible Confluence spaces and (optionally) recent pages in a
     * space for policy-source linking and evidence report publishing (WP10).
     */
    discoverConfluenceMetadata: (
      req: ResolverRequest
    ): Promise<ResolverResponse<ConfluenceMetadataBundle>> =>
      withContext(req, async (deps) => {
        const parsed = DiscoverConfluenceMetadataInputSchema.parse(req?.payload ?? {});
        if (!deps.confluenceClient) {
          throw new AdapterError({
            system: 'confluence',
            kind: 'source_unavailable',
            message: 'Confluence client is unavailable.',
          });
        }
        return discoverConfluenceMetadata(deps.confluenceClient, parsed.spaceKey);
      }),

    /**
     * Publish or update a dated Confluence Storage Format evidence page for a
     * control's evaluation, strictly idempotent per evaluation run (F09).
     */
    publishConfluenceEvidence: (
      req: ResolverRequest
    ): Promise<ResolverResponse<PublishedConfluencePageResult>> =>
      withContext(req, async (deps) => {
        const parsed = PublishConfluenceEvidenceInputSchema.parse(req?.payload ?? {});
        if (!deps.confluenceClient) {
          throw new AdapterError({
            system: 'confluence',
            kind: 'source_unavailable',
            message: 'Confluence client is unavailable.',
          });
        }
        const core = createCoreServices(deps.repos, deps.now);
        const actor = await resolveActorDisplayName(deps);
        const publisher = new ConfluenceEvidenceService({
          repos: deps.repos,
          idempotency: core.idempotency,
          client: deps.confluenceClient,
          now: deps.now,
        });
        return publisher.publishForControl({
          controlId: parsed.controlId,
          evaluationId: parsed.evaluationId,
          spaceKey: parsed.spaceKey,
          actor,
          note: parsed.note,
        });
      }),

    /**
     * Inspect Sample Pack installation status and verify manifest objects exist (F12).
     */
    getSamplePackHealth: (
      req: ResolverRequest
    ): Promise<ResolverResponse<PackHealthReport>> =>
      withContext(req, async (deps) => {
        const { pack } = buildPackInstaller(deps);
        return pack.getHealth();
      }),

    /**
     * Idempotently install or repair the declarative Identity & Security Sample
     * Pack v1 using only public Jira, Confluence, Ledger, and Control services (F12).
     */
    installSamplePack: (
      req: ResolverRequest
    ): Promise<ResolverResponse<PackInstallResult>> =>
      withContext(req, async (deps) => {
        const parsed = InstallSamplePackInputSchema.parse(req?.payload ?? {});
        const { pack } = buildPackInstaller(deps);
        const actorDisplayName = await resolveActorDisplayName(deps);
        return pack.install({
          projectKey: parsed.projectKey,
          confluenceSpaceKey: parsed.confluenceSpaceKey,
          actorAccountId: deps.actorAccountId,
          actorDisplayName,
        });
      }),

    /**
     * Cleanly reset ONLY the objects recorded in the Sample Pack manifest,
     * leaving all user-owned Jira, Confluence, Ledger, and Control data untouched (F12).
     */
    resetSamplePack: (
      req: ResolverRequest
    ): Promise<ResolverResponse<PackResetResult>> =>
      withContext(req, async (deps) => {
        const { pack } = buildPackInstaller(deps);
        return pack.reset(deps.actorAccountId);
      }),
    /**
     * Load all ControlTrace controls, checks, and findings touching a specific
     * Jira issue (directly as Jira evidence or via linked ChangeEvidence) (F16).
     */
    getIssuePanelFindings: (
      req: ResolverRequest
    ): Promise<ResolverResponse<IssuePanelFindingsData>> =>
      withContext(req, async (deps, context) => {
        const parsed = GetIssuePanelFindingsInputSchema.parse(req?.payload ?? {});
        const resolvedKey = (
          parsed.issueKey ?? context.extension?.issue?.key ?? ''
        )
          .trim()
          .toUpperCase();

        if (!resolvedKey) {
          throw new ServiceValidationError(
            'Jira issue key is required for the ControlTrace issue panel.'
          );
        }

        const projectKey =
          (context.extension?.project?.key ?? resolvedKey.split('-')[0] ?? '')
            .trim()
            .toUpperCase();

        const controls = await deps.repos.controls.list();
        const matchedControls: IssuePanelControlItem[] = [];
        let evaluatedControlCount = 0;

        for (const control of controls) {
          const [latestEvaluation, staleMarker, triage] = await Promise.all([
            deps.repos.evaluations.getLatest(control.id),
            deps.repos.jobs.getStaleMarker(control.id),
            deps.repos.triage.listMap(control.id),
          ]);

          if (!latestEvaluation) continue;
          evaluatedControlCount += 1;

          const evidence = await deps.repos.evaluations.getEvidence(
            latestEvaluation.id
          );

          const directRecordIds = new Set<string>();
          const linkedRecordIds = new Set<string>();

          for (const ev of evidence) {
            if (ev.kind === 'jira_issue' && ev.key.toUpperCase() === resolvedKey) {
              directRecordIds.add(ev.id);
            } else if (
              ev.kind === 'change' &&
              ev.linkedJiraKeys.some((k) => k.trim().toUpperCase() === resolvedKey)
            ) {
              linkedRecordIds.add(ev.id);
            }
          }

          const allRecordIds = new Set<string>([
            ...directRecordIds,
            ...linkedRecordIds,
          ]);
          const expectedJiraRecordId = `jira:${resolvedKey}`.toUpperCase();

          const checks = latestEvaluation.checks.filter(
            (c) =>
              allRecordIds.has(c.recordId) ||
              c.recordId.toUpperCase() === expectedJiraRecordId ||
              c.refs.some((r) => r.sourceId.trim().toUpperCase() === resolvedKey)
          );

          const findings = latestEvaluation.findings.filter(
            (f) =>
              allRecordIds.has(f.recordId) ||
              f.recordId.toUpperCase() === expectedJiraRecordId ||
              f.refs.some((r) => r.sourceId.trim().toUpperCase() === resolvedKey)
          );

          if (allRecordIds.size === 0 && checks.length === 0 && findings.length === 0) {
            continue;
          }

          const relevantTriage: Record<string, TriageDecision> = {};
          for (const f of findings) {
            if (triage[f.key]) {
              relevantTriage[f.key] = triage[f.key];
            }
          }

          const hasDirect =
            directRecordIds.size > 0 ||
            checks.some((c) => c.recordId.toUpperCase() === expectedJiraRecordId);

          matchedControls.push({
            controlId: control.id,
            controlName: control.name,
            controlStatement: control.statement,
            severity: control.severity,
            evaluationId: latestEvaluation.id,
            evaluatedAt: latestEvaluation.evaluatedAt,
            state: latestEvaluation.state,
            confidence: latestEvaluation.confidence,
            confidenceReasons: latestEvaluation.confidenceReasons,
            staleMarker,
            matchKind: hasDirect ? 'direct_evidence' : 'linked_change',
            recordIds: Array.from(allRecordIds),
            checks,
            findings,
            triage: relevantTriage,
            passedCount: checks.filter((c) => c.status === 'pass').length,
            failedCount: checks.filter((c) => c.status === 'fail' && !c.excepted).length,
            unknownCount: checks.filter((c) => c.status === 'unknown').length,
          });
        }

        matchedControls.sort((a, b) => {
          if (b.failedCount !== a.failedCount) return b.failedCount - a.failedCount;
          if (b.unknownCount !== a.unknownCount) return b.unknownCount - a.unknownCount;
          return a.controlName.localeCompare(b.controlName);
        });

        let totalFindings = 0;
        let actionableFindings = 0;
        for (const item of matchedControls) {
          totalFindings += item.findings.length;
          actionableFindings += item.findings.filter(
            (f) =>
              !f.excepted &&
              f.status !== 'accepted' &&
              f.status !== 'false_positive' &&
              f.status !== 'resolved'
          ).length;
        }

        return {
          issueKey: resolvedKey,
          projectKey,
          siteBaseUrl: deps.siteBaseUrl,
          controls: matchedControls,
          totalFindings,
          actionableFindings,
          evaluatedControlCount,
          disclaimer:
            'ControlTrace provides readiness evidence for human review. It is not a certification and does not guarantee compliance.',
        };
      }),

    /**
     * Render a downloadable Markdown Evidence Report for any evaluated control,
     * providing a zero-dependency fallback when Confluence publishing is unavailable (F09).
     */
    exportMarkdownEvidenceReport: (
      req: ResolverRequest
    ): Promise<ResolverResponse<MarkdownEvidenceReport>> =>
      withContext(req, async (deps) => {
        const parsed = ExportMarkdownEvidenceInputSchema.parse(req?.payload ?? {});
        const control = await deps.repos.controls.get(parsed.controlId);
        if (!control) {
          throw new ServiceNotFoundError(`Control "${parsed.controlId}" not found.`);
        }

        const evaluation = parsed.evaluationId
          ? await deps.repos.evaluations.getById(control.id, parsed.evaluationId)
          : await deps.repos.evaluations.getLatest(control.id);

        if (!evaluation) {
          throw new ServiceValidationError(
            'Run an evaluation before exporting a Markdown evidence report.'
          );
        }

        const { governance } = buildGovernance(deps);
        const [previousEvaluation, evidence, triage, exceptions] = await Promise.all([
          deps.repos.evaluations.getPrevious(control.id, evaluation.id),
          deps.repos.evaluations.getEvidence(evaluation.id),
          deps.repos.triage.listMap(control.id),
          governance.exceptions.list(control.id),
        ]);

        const diff = previousEvaluation
          ? diffEvaluations(previousEvaluation, evaluation)
          : null;

        return renderMarkdownEvidenceReport({
          control,
          evaluation,
          diff,
          evidence,
          triage,
          exceptions,
          generatedAt: (deps.now ?? defaultClock)(),
        });
      }),
  };

  return handlers;
}

export type ControlTraceResolverMap = ReturnType<typeof createControlTraceResolvers>;

/**
 * Register every ControlTrace resolver handler onto a Forge `@forge/resolver`
 * instance. Used by `src/index.ts` when exporting `handler`.
 */
export function registerControlTraceResolvers(
  resolver: ForgeResolverLike,
  getDeps: ResolverDepsFactory
): ControlTraceResolverMap {
  const map = createControlTraceResolvers(getDeps);
  for (const [name, fn] of Object.entries(map)) {
    resolver.define(name, fn);
  }
  return map;
}