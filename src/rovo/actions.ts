/**
 * ControlTrace v3 — Forge Rovo Agent, Rovo Actions & Atlassian MCP Handlers (WP12A)
 *
 * Implements Sections 10 (F19, F20), 13 (Layers 2, 4, 5, 6, 7, 9, 10), and
 * Master Build Plan WP23–WP24:
 * - Exposes the exact 6 deterministic tool handlers from `src/tools/contract.ts`
 *   to both `rovo:agent` and `rovo:mcp` (`action` modules in `manifest.yml`).
 * - Read-only by default: 5 `GET` actions (`list_controls`, `check_control_status`,
 *   `find_control_drift`, `explain_control_finding`, `draft_repair_plan`) and
 *   1 two-step confirmed `CREATE` action (`confirm_repair_plan`).
 * - Strictly extracts tenant `siteId` from Forge `payload.context.cloudId` or
 *   `context.installContext` ARI (`ari:cloud:<product>::site/<cloudId>`), failing
 *   closed if tenant identity is missing.
 * - Strictly reads acting user identity from Forge `context.principal.accountId`
 *   (never from LLM-populated payload inputs) so authorization and audit logs
 *   cannot be spoofed by prompt injection.
 * - Runs all Jira & Confluence API calls via `api.asUser()` so external writes
 *   honor user permissions and attribute changes to the acting human.
 */

import { ZodError } from 'zod';
import {
  ConfluenceEvidenceService,
} from '../adapters/confluence';
import { redactSecrets } from '../adapters/errors';
import {
  ConfluenceClient,
  createForgeConfluenceTransport,
  type AssumeTrustedConfluenceRouteFn,
  type ForgeConfluenceApiLike,
} from '../integrations/confluenceClient';
import {
  JiraClient,
  createForgeJiraTransport,
  type AssumeTrustedRouteFn,
  type ForgeJiraApiLike,
} from '../integrations/jiraClient';
import {
  ServiceNotFoundError,
  ServiceValidationError,
  createCoreServices,
  type ClockFn,
} from '../services/core';
import { createGovernanceServices } from '../services/remediation';
import {
  StorageError,
  createForgeKvStore,
  type ForgeKvsLike,
  type KvStore,
} from '../storage/keys';
import {
  createRepositories,
  type ControlTraceRepositories,
} from '../storage/repo';
import {
  READINESS_DISCLAIMER,
  UNTRUSTED_EVIDENCE_NOTICE,
  createToolHandlers,
  type ToolDataProvider,
} from '../tools/contract';

// ============================================================================
// 1. Forge Rovo / MCP Function Argument Shapes
// ============================================================================

export interface ForgeActionPayloadContext {
  cloudId?: string;
  moduleKey?: string;
  siteUrl?: string;
  jira?: {
    url?: string;
    issueKey?: string;
    projectKey?: string;
    resourceType?: string;
  };
  confluence?: {
    url?: string;
    contentId?: string;
    spaceKey?: string;
  };
}

export interface ForgeActionPayload {
  context?: ForgeActionPayloadContext;
  [key: string]: unknown;
}

export interface ForgeFunctionContext {
  installContext?: string;
  cloudId?: string;
  accountId?: string;
  actorAccountId?: string;
  siteUrl?: string;
  principal?: {
    accountId?: string;
  };
  installation?: {
    contexts?: { ari?: string }[];
  };
}

export interface RovoActionDeps {
  siteId: string;
  actorAccountId: string;
  siteBaseUrl?: string;
  repos: ControlTraceRepositories;
  jiraClient?: JiraClient;
  confluenceClient?: ConfluenceClient;
  now?: ClockFn;
}

export type RovoDepsFactory = (
  payload: ForgeActionPayload,
  context: ForgeFunctionContext
) => RovoActionDeps | Promise<RovoActionDeps>;

export interface RovoActionErrorEnvelope {
  ok: false;
  tool: string;
  error: {
    code: string;
    message: string;
    issues?: string[];
  };
  disclaimer: string;
  untrustedDataNotice: string;
}

const SITE_ARI_RE = /:site\/([a-zA-Z0-9._-]+)$/;

// ============================================================================
// 2. Verified Tenant, Principal & Origin Extractors (Layers 2 & 7)
// ============================================================================

/**
 * Extract the tenant `siteId` (`cloudId`) strictly from Forge-verified context
 * fields (`payload.context.cloudId`, `context.cloudId`, or `context.installContext` ARI).
 * Fails closed when absent so tenant data is never written to a global key.
 */
export function extractActionSiteId(
  payload?: ForgeActionPayload,
  context?: ForgeFunctionContext
): string {
  const directCandidates = [payload?.context?.cloudId, context?.cloudId];
  for (const candidate of directCandidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }

  const ariCandidates = [
    context?.installContext,
    ...(context?.installation?.contexts?.map((c) => c.ari) ?? []),
  ];
  for (const ari of ariCandidates) {
    if (typeof ari === 'string') {
      const match = ari.trim().match(SITE_ARI_RE);
      if (match?.[1]) {
        return match[1];
      }
    }
  }

  throw new StorageError(
    'invalid_key',
    'Missing verified Atlassian site cloudId in Forge action context.'
  );
}

/**
 * Extract the verified Atlassian acting user accountId strictly from Forge
 * runtime `context` (NEVER from LLM-extracted `payload` inputs).
 */
export function extractActionActorAccountId(
  context?: ForgeFunctionContext
): string {
  const candidates = [
    context?.principal?.accountId,
    context?.accountId,
    context?.actorAccountId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  throw new ServiceValidationError(
    'Missing verified user accountId in Forge action context.'
  );
}

/**
 * Derive site origin (`https://<site>.atlassian.net`) from Forge context URLs
 * when `siteUrl` is not explicitly provided.
 */
export function extractActionSiteBaseUrl(
  payload?: ForgeActionPayload,
  context?: ForgeFunctionContext
): string | undefined {
  const rawUrls = [
    context?.siteUrl,
    payload?.context?.siteUrl,
    payload?.context?.jira?.url,
    payload?.context?.confluence?.url,
  ];

  for (const raw of rawUrls) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed URL hints and try next source.
    }
  }
  return undefined;
}

// ============================================================================
// 3. Input Coercion & Structured Error Formatting
// ============================================================================

function readOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readOptionalBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return undefined;
}

function readOptionalInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return Math.floor(parsed);
  }
  return undefined;
}

/**
 * Forge `action` manifest inputs only allow scalar types (`string`, `integer`,
 * `number`, `boolean`), so finding keys may arrive as a comma-separated string
 * (`findingKeysCsv`) or directly as an array when invoked programmatically.
 */
function parseFindingKeys(payload: ForgeActionPayload): string[] | undefined {
  if (Array.isArray(payload.findingKeys)) {
    const cleaned = payload.findingKeys
      .filter((k): k is string => typeof k === 'string')
      .map((k) => k.trim())
      .filter(Boolean);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  const csv =
    readOptionalString(payload.findingKeysCsv) ??
    readOptionalString(payload.findingKeys);
  if (!csv) return undefined;
  const parts = csv
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

function formatActionError(tool: string, caught: unknown): RovoActionErrorEnvelope {
  if (caught instanceof ZodError) {
    const issues = caught.issues.map((i) =>
      redactSecrets(`${i.path.join('.') || 'input'}: ${i.message}`)
    );
    return {
      ok: false,
      tool,
      error: {
        code: 'validation_error',
        message: issues[0] ?? 'Invalid action input.',
        issues,
      },
      disclaimer: READINESS_DISCLAIMER,
      untrustedDataNotice: UNTRUSTED_EVIDENCE_NOTICE,
    };
  }

  if (caught instanceof ServiceValidationError) {
    return {
      ok: false,
      tool,
      error: {
        code: 'validation_error',
        message: redactSecrets(caught.message),
        issues: caught.issues.map(redactSecrets),
      },
      disclaimer: READINESS_DISCLAIMER,
      untrustedDataNotice: UNTRUSTED_EVIDENCE_NOTICE,
    };
  }

  if (caught instanceof ServiceNotFoundError) {
    return {
      ok: false,
      tool,
      error: {
        code: 'not_found',
        message: redactSecrets(caught.message),
      },
      disclaimer: READINESS_DISCLAIMER,
      untrustedDataNotice: UNTRUSTED_EVIDENCE_NOTICE,
    };
  }

  if (caught instanceof StorageError) {
    return {
      ok: false,
      tool,
      error: {
        code: caught.code,
        message: redactSecrets(caught.message),
      },
      disclaimer: READINESS_DISCLAIMER,
      untrustedDataNotice: UNTRUSTED_EVIDENCE_NOTICE,
    };
  }

  return {
    ok: false,
    tool,
    error: {
      code: 'action_error',
      message: redactSecrets(
        caught instanceof Error ? caught.message : String(caught)
      ),
    },
    disclaimer: READINESS_DISCLAIMER,
    untrustedDataNotice: UNTRUSTED_EVIDENCE_NOTICE,
  };
}

// ============================================================================
// 4. Shared ToolDataProvider Wiring (Identical Engine to UI & Resolvers)
// ============================================================================

function buildActionToolProvider(deps: RovoActionDeps): ToolDataProvider {
  const clock: ClockFn = deps.now ?? (() => new Date().toISOString());
  const core = createCoreServices(deps.repos, clock);
  const confluenceEvidence = deps.confluenceClient
    ? new ConfluenceEvidenceService({
        repos: deps.repos,
        idempotency: core.idempotency,
        client: deps.confluenceClient,
        now: clock,
      })
    : undefined;
  const governance = createGovernanceServices({
    repos: deps.repos,
    audit: core.audit,
    idempotency: core.idempotency,
    jiraClient: deps.jiraClient,
    confluencePublisher: confluenceEvidence?.asRepairPlanPublisher(),
    now: clock,
  });

  return {
    now: clock,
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
    executeRepairPlan: (draft, auth) =>
      governance.remediation.executeRepairPlan(draft, auth),
  };
}

async function resolveActorLabel(deps: RovoActionDeps): Promise<string> {
  if (!deps.jiraClient) return deps.actorAccountId;
  try {
    const me = await deps.jiraClient.getMyself();
    return me.displayName?.trim() || deps.actorAccountId;
  } catch {
    return deps.actorAccountId;
  }
}

// ============================================================================
// 5. Injectable Action Handler Factory (100% Testable in Node)
// ============================================================================

export function createRovoActionHandlers(getDeps: RovoDepsFactory) {
  /**
   * Action 1: `list-controls` (GET, Read-Only)
   */
  async function listControls(
    payload: ForgeActionPayload = {},
    context: ForgeFunctionContext = {}
  ): Promise<unknown> {
    try {
      const deps = await getDeps(payload, context);
      const handlers = createToolHandlers(buildActionToolProvider(deps));
      return await handlers.listControls({
        stateFilter: readOptionalString(payload.stateFilter),
        onlyAtRiskOrWorse: readOptionalBoolean(payload.onlyAtRiskOrWorse),
      });
    } catch (caught) {
      return formatActionError('list_controls', caught);
    }
  }

  /**
   * Action 2: `check-control-status` (GET, Read-Only)
   */
  async function checkControlStatus(
    payload: ForgeActionPayload = {},
    context: ForgeFunctionContext = {}
  ): Promise<unknown> {
    try {
      const deps = await getDeps(payload, context);
      const handlers = createToolHandlers(buildActionToolProvider(deps));
      return await handlers.checkControlStatus({
        controlId: readOptionalString(payload.controlId),
        evaluationId: readOptionalString(payload.evaluationId),
      });
    } catch (caught) {
      return formatActionError('check_control_status', caught);
    }
  }

  /**
   * Action 3: `find-control-drift` (GET, Read-Only)
   */
  async function findControlDrift(
    payload: ForgeActionPayload = {},
    context: ForgeFunctionContext = {}
  ): Promise<unknown> {
    try {
      const deps = await getDeps(payload, context);
      const handlers = createToolHandlers(buildActionToolProvider(deps));
      return await handlers.findControlDrift({
        controlId: readOptionalString(payload.controlId),
        onlyAtRiskOrWorse: readOptionalBoolean(payload.onlyAtRiskOrWorse),
        limitFindings: readOptionalInt(payload.limitFindings),
      });
    } catch (caught) {
      return formatActionError('find_control_drift', caught);
    }
  }

  /**
   * Action 4: `explain-control-finding` (GET, Read-Only)
   */
  async function explainControlFinding(
    payload: ForgeActionPayload = {},
    context: ForgeFunctionContext = {}
  ): Promise<unknown> {
    try {
      const deps = await getDeps(payload, context);
      const handlers = createToolHandlers(buildActionToolProvider(deps));
      return await handlers.explainControlFinding({
        controlId: readOptionalString(payload.controlId),
        findingKey: readOptionalString(payload.findingKey),
        evaluationId: readOptionalString(payload.evaluationId),
      });
    } catch (caught) {
      return formatActionError('explain_control_finding', caught);
    }
  }

  /**
   * Action 5: `draft-repair-plan` (GET, Read-Only Draft — Zero External Writes)
   */
  async function draftRepairPlan(
    payload: ForgeActionPayload = {},
    context: ForgeFunctionContext = {}
  ): Promise<unknown> {
    try {
      const deps = await getDeps(payload, context);
      const handlers = createToolHandlers(buildActionToolProvider(deps));
      const rawProject = readOptionalString(payload.targetProjectKey);
      return await handlers.draftRepairPlan({
        controlId: readOptionalString(payload.controlId),
        evaluationId: readOptionalString(payload.evaluationId),
        findingKeys: parseFindingKeys(payload),
        targetProjectKey: rawProject ? rawProject.toUpperCase() : undefined,
        targetSpaceKey: readOptionalString(payload.targetSpaceKey),
        owner: readOptionalString(payload.owner),
        dueDate: readOptionalString(payload.dueDate),
        includeConfluenceEvidencePage: readOptionalBoolean(
          payload.includeConfluenceEvidencePage
        ),
      });
    } catch (caught) {
      return formatActionError('draft_repair_plan', caught);
    }
  }

  /**
   * Action 6: `confirm-repair-plan` (CREATE, Two-Step Confirmed External Write)
   *
   * Security invariant (Layer 7): `authorizedBy` is ALWAYS derived from the
   * verified Forge `context.principal.accountId` (resolved to displayName via
   * Jira `/myself`), strictly ignoring any `authorizedBy` supplied in `payload`.
   */
  async function confirmRepairPlan(
    payload: ForgeActionPayload = {},
    context: ForgeFunctionContext = {}
  ): Promise<unknown> {
    try {
      const deps = await getDeps(payload, context);
      const confirmed = readOptionalBoolean(payload.confirmed);
      if (confirmed !== true) {
        throw new ServiceValidationError(
          'Explicit confirmation is required: set confirmed=true after reviewing the drafted planId.'
        );
      }

      const authorizedBy = await resolveActorLabel(deps);
      const handlers = createToolHandlers(buildActionToolProvider(deps));
      return await handlers.confirmRepairPlan({
        planId: readOptionalString(payload.planId),
        confirmed: true,
        authorizedBy,
        confirmationNote: readOptionalString(payload.confirmationNote),
      });
    } catch (caught) {
      return formatActionError('confirm_repair_plan', caught);
    }
  }

  return {
    listControls,
    checkControlStatus,
    findControlDrift,
    explainControlFinding,
    draftRepairPlan,
    confirmRepairPlan,
  };
}

// ============================================================================
// 6. Forge Runtime Binding (Lazy Imports for Pure Node Test Compatibility)
// ============================================================================

let cachedForgeKvStore: KvStore | null = null;
let cachedForgeApi: {
  jiraTransport: ReturnType<typeof createForgeJiraTransport>;
  confluenceTransport: ReturnType<typeof createForgeConfluenceTransport>;
} | null = null;

async function createForgeActionDeps(
  payload: ForgeActionPayload,
  context: ForgeFunctionContext
): Promise<RovoActionDeps> {
  const siteId = extractActionSiteId(payload, context);
  const actorAccountId = extractActionActorAccountId(context);
  const siteBaseUrl = extractActionSiteBaseUrl(payload, context);

  if (!cachedForgeKvStore || !cachedForgeApi) {
    const [forgeApiMod, forgeKvsMod] = await Promise.all([
      import('@forge/api'),
      import('@forge/kvs'),
    ]);

    const forgeApi = (forgeApiMod.default ?? forgeApiMod) as unknown;
    const assumeTrustedRoute = forgeApiMod.assumeTrustedRoute as unknown;
    const forgeKvs = forgeKvsMod.kvs as unknown as ForgeKvsLike;

    cachedForgeKvStore = createForgeKvStore(forgeKvs);
    cachedForgeApi = {
      jiraTransport: createForgeJiraTransport({
        api: forgeApi as ForgeJiraApiLike,
        assumeTrustedRoute: assumeTrustedRoute as AssumeTrustedRouteFn,
        authMode: 'asUser',
      }),
      confluenceTransport: createForgeConfluenceTransport({
        api: forgeApi as ForgeConfluenceApiLike,
        assumeTrustedRoute: assumeTrustedRoute as AssumeTrustedConfluenceRouteFn,
        authMode: 'asUser',
      }),
    };
  }

  return {
    siteId,
    actorAccountId,
    siteBaseUrl,
    repos: createRepositories(cachedForgeKvStore, siteId),
    jiraClient: new JiraClient({
      transport: cachedForgeApi.jiraTransport,
      siteBaseUrl,
    }),
    confluenceClient: new ConfluenceClient({
      transport: cachedForgeApi.confluenceTransport,
      siteBaseUrl,
    }),
  };
}

const forgeRovoHandlers = createRovoActionHandlers(createForgeActionDeps);

export const rovoListControls = forgeRovoHandlers.listControls;
export const rovoCheckControlStatus = forgeRovoHandlers.checkControlStatus;
export const rovoFindControlDrift = forgeRovoHandlers.findControlDrift;
export const rovoExplainControlFinding = forgeRovoHandlers.explainControlFinding;
export const rovoDraftRepairPlan = forgeRovoHandlers.draftRepairPlan;
export const rovoConfirmRepairPlan = forgeRovoHandlers.confirmRepairPlan;