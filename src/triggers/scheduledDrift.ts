/**
 * ControlTrace v3 — Scheduled Drift Detection Trigger (WP15A / F21)
 *
 * Implements the Monitor stage of the Control Assurance Loop (Section 10 F21):
 * - Runs on Forge's hourly `scheduledTrigger` (`scheduled-drift-trigger`).
 * - Evaluates ONLY opt-in controls (`control.scheduledDriftEnabled === true`),
 *   prioritizing controls with active stale markers first and bounding runs via
 *   `maxControlsPerRun` to respect Forge runtime limits.
 * - Uses the exact same `EvaluationService` and pure deterministic evaluator
 *   used by the interactive UI, Rovo Agent, and Atlassian MCP server.
 * - Records a structured `drift_detected` audit event whenever a control's
 *   state worsens or a new high/critical finding is introduced, and optionally
 *   notifies a tracking issue via an injected comment hook.
 * - Never performs automatic remediation.
 */

import { redactSecrets } from '../adapters/errors';
import { createConfluenceCollector } from '../adapters/confluence';
import type {
  Control,
  ControlState,
  EvaluationDiff,
  EvaluationResult,
  Finding,
} from '../domain/types';
import type { JiraClient } from '../integrations/jiraClient';
import type { ConfluenceClient } from '../integrations/confluenceClient';
import {
  createForgeKvStore,
  type ForgeKvsLike,
  type KvStore,
} from '../storage/keys';
import { createRepositories } from '../storage/repo';
import { AuditService, type ClockFn } from '../services/core';
import {
  EvaluationService,
  type ConfluenceCollectorFn,
} from '../services/evaluation';
import {
  extractCloudIdFromTrigger,
  type ForgeTriggerContext,
  type JiraProductTriggerEvent,
} from './staleEvidence';

// ============================================================================
// 1. Drift Detection Contracts & Helpers
// ============================================================================

export const SCHEDULED_DRIFT_ACTOR = 'controltrace-scheduled-drift';
export const SCHEDULED_DRIFT_ACTOR_LABEL = 'ControlTrace Scheduled Drift Monitor';

export interface DriftAssessment {
  drifted: boolean;
  stateWorsened: boolean;
  stateFrom: ControlState;
  stateTo: ControlState;
  introducedHighCriticalFindings: Finding[];
  summary: string;
}

export interface ScheduledDriftControlOutcome {
  controlId: string;
  controlName: string;
  evaluationId?: string;
  status: 'evaluated' | 'skipped_active_lock' | 'failed';
  drifted: boolean;
  summary?: string;
  error?: string;
}

export interface ScheduledDriftRunResult {
  handled: boolean;
  siteId?: string;
  evaluatedCount: number;
  driftedControlIds: string[];
  skippedControlCount: number;
  outcomes: ScheduledDriftControlOutcome[];
  reason?: string;
}

export type TrackingCommentFn = (
  issueKey: string,
  commentBody: string
) => Promise<void>;

export interface ScheduledDriftHandlerDeps {
  kvStore: KvStore;
  jiraClient?: JiraClient;
  confluenceClient?: ConfluenceClient;
  confluenceCollector?: ConfluenceCollectorFn;
  siteBaseUrl?: string;
  /** Maximum opt-in controls evaluated per scheduled invocation (default 5). */
  maxControlsPerRun?: number;
  /** Optional hook to comment on `control.driftTrackingIssueKey` on drift. */
  postTrackingComment?: TrackingCommentFn;
  now?: ClockFn;
}

const STATE_SEVERITY_RANK: Record<ControlState, number> = {
  ready_for_review: 0,
  at_risk: 1,
  insufficient_evidence: 2,
  degraded: 3,
  blocked: 4,
};

const defaultClock: ClockFn = () => new Date().toISOString();

function isActionableFinding(f: Finding): boolean {
  return (
    !f.excepted &&
    f.status !== 'accepted' &&
    f.status !== 'false_positive' &&
    f.status !== 'resolved'
  );
}

/**
 * Pure deterministic drift check (Section 10 F21):
 * Drift occurs when the control's assurance state worsens OR at least one new
 * actionable `high` or `critical` finding is introduced compared to the prior run.
 */
export function assessControlDrift(
  evaluation: EvaluationResult,
  diff?: EvaluationDiff | null
): DriftAssessment {
  if (!diff) {
    return {
      drifted: false,
      stateWorsened: false,
      stateFrom: evaluation.state,
      stateTo: evaluation.state,
      introducedHighCriticalFindings: [],
      summary: 'Initial baseline evaluation — no prior run to compare for drift.',
    };
  }

  const stateWorsened =
    STATE_SEVERITY_RANK[diff.stateTo] > STATE_SEVERITY_RANK[diff.stateFrom];

  const introducedSet = new Set(diff.introduced);
  const introducedHighCriticalFindings = evaluation.findings.filter(
    (f) =>
      introducedSet.has(f.key) &&
      isActionableFinding(f) &&
      (f.severity === 'high' || f.severity === 'critical')
  );

  const drifted = stateWorsened || introducedHighCriticalFindings.length > 0;
  const reasons: string[] = [];

  if (stateWorsened) {
    reasons.push(`state worsened from ${diff.stateFrom} to ${diff.stateTo}`);
  }
  if (introducedHighCriticalFindings.length > 0) {
    reasons.push(
      `${introducedHighCriticalFindings.length} new high/critical finding(s) introduced`
    );
  }

  const summary = drifted
    ? `Drift detected: ${reasons.join(' and ')}.`
    : `No worsening drift (${diff.stateFrom} -> ${diff.stateTo}, ${diff.resolved.length} resolved, ${diff.introduced.length} introduced).`;

  return {
    drifted,
    stateWorsened,
    stateFrom: diff.stateFrom,
    stateTo: diff.stateTo,
    introducedHighCriticalFindings,
    summary,
  };
}

function buildDriftComment(
  control: Control,
  evaluation: EvaluationResult,
  assessment: DriftAssessment
): string {
  const lines = [
    `[ControlTrace Scheduled Drift Alert] ${control.name}`,
    `Summary: ${assessment.summary}`,
    `Current State: ${evaluation.state} | Confidence: ${evaluation.confidence} | Priority: ${evaluation.priority}`,
    `Counts: ${evaluation.counts.passed} pass, ${evaluation.counts.failed} fail, ${evaluation.counts.unknown} unknown`,
  ];
  if (assessment.introducedHighCriticalFindings.length > 0) {
    lines.push('Newly introduced high/critical findings:');
    for (const f of assessment.introducedHighCriticalFindings.slice(0, 5)) {
      lines.push(`- [${f.severity.toUpperCase()}] ${f.title} (${f.recordId})`);
    }
  }
  lines.push(
    'Note: ControlTrace never performs automatic remediation. Open ControlTrace in Jira to triage and review.'
  );
  return lines.join('\n');
}

// ============================================================================
// 2. Testable Scheduled Drift Handler Factory
// ============================================================================

/**
 * Create a tenant-scoped Forge `scheduledTrigger` handler for periodic drift
 * detection across opt-in controls.
 */
export function createScheduledDriftHandler(deps: ScheduledDriftHandlerDeps) {
  const now = deps.now ?? defaultClock;
  const maxControlsPerRun = Math.max(
    1,
    Math.min(20, Math.floor(deps.maxControlsPerRun ?? 5))
  );

  return async function handleScheduledDrift(
    event?: JiraProductTriggerEvent,
    context?: ForgeTriggerContext
  ): Promise<ScheduledDriftRunResult> {
    const siteId = extractCloudIdFromTrigger(event, context);
    if (!siteId) {
      return {
        handled: false,
        evaluatedCount: 0,
        driftedControlIds: [],
        skippedControlCount: 0,
        outcomes: [],
        reason: 'Missing Forge tenant cloudId in scheduled trigger context.',
      };
    }

    const repos = createRepositories(deps.kvStore, siteId);
    const audit = new AuditService(repos, now);
    const allControls = await repos.controls.list();

    // Strictly opt-in per control (Section 10 F21)
    const optedInControls = allControls.filter(
      (c) => c.scheduledDriftEnabled === true
    );

    if (optedInControls.length === 0) {
      return {
        handled: true,
        siteId,
        evaluatedCount: 0,
        driftedControlIds: [],
        skippedControlCount: allControls.length,
        outcomes: [],
        reason: 'No controls have scheduled drift detection enabled.',
      };
    }

    // Prioritize stale controls first, then oldest evaluatedAt first
    const prioritized = await Promise.all(
      optedInControls.map(async (control) => {
        const [stale, latest] = await Promise.all([
          repos.jobs.getStaleMarker(control.id),
          repos.evaluations.getLatest(control.id),
        ]);
        return {
          control,
          isStale: Boolean(stale),
          lastEvaluatedAt: latest?.evaluatedAt ?? '',
        };
      })
    );

    prioritized.sort((a, b) => {
      if (a.isStale !== b.isStale) return a.isStale ? -1 : 1;
      return a.lastEvaluatedAt.localeCompare(b.lastEvaluatedAt);
    });

    const batch = prioritized.slice(0, maxControlsPerRun);
    const confluenceCollector =
      deps.confluenceCollector ??
      (deps.confluenceClient
        ? createConfluenceCollector(deps.confluenceClient, deps.siteBaseUrl)
        : undefined);

    const evaluationService = new EvaluationService({
      repos,
      audit,
      jiraClient: deps.jiraClient,
      confluenceCollector,
      siteBaseUrl: deps.siteBaseUrl,
      now,
    });

    const outcomes: ScheduledDriftControlOutcome[] = [];
    const driftedControlIds: string[] = [];
    let evaluatedCount = 0;

    for (const item of batch) {
      const { control } = item;
      try {
        const run = await evaluationService.startEvaluation({
          controlId: control.id,
          actor: SCHEDULED_DRIFT_ACTOR,
          actorDisplayName: SCHEDULED_DRIFT_ACTOR_LABEL,
        });

        if (run.reusedActiveJob) {
          outcomes.push({
            controlId: control.id,
            controlName: control.name,
            status: 'skipped_active_lock',
            drifted: false,
            summary: 'Skipped because another evaluation job is already active.',
          });
          continue;
        }

        if (!run.evaluation) {
          outcomes.push({
            controlId: control.id,
            controlName: control.name,
            status: 'failed',
            drifted: false,
            error: run.job.error ?? 'Evaluation did not complete synchronously.',
          });
          continue;
        }

        evaluatedCount += 1;
        const assessment = assessControlDrift(run.evaluation, run.diff);

        if (assessment.drifted) {
          driftedControlIds.push(control.id);
          await audit.record({
            actor: SCHEDULED_DRIFT_ACTOR,
            type: 'drift_detected',
            controlId: control.id,
            evaluationId: run.evaluation.id,
            target: control.driftTrackingIssueKey ?? control.id,
            before: run.diff
              ? {
                  evaluationId: run.diff.fromId,
                  state: run.diff.stateFrom,
                  confidence: run.diff.confidenceFrom,
                }
              : undefined,
            after: {
              evaluationId: run.evaluation.id,
              state: run.evaluation.state,
              confidence: run.evaluation.confidence,
              stateWorsened: assessment.stateWorsened,
              introducedHighCriticalCount:
                assessment.introducedHighCriticalFindings.length,
              introducedFindingKeys: assessment.introducedHighCriticalFindings.map(
                (f) => f.key
              ),
              summary: assessment.summary,
            },
            at: now(),
          });

          if (control.driftTrackingIssueKey && deps.postTrackingComment) {
            try {
              await deps.postTrackingComment(
                control.driftTrackingIssueKey,
                buildDriftComment(control, run.evaluation, assessment)
              );
            } catch (commentErr) {
              // Never fail the drift scan if tracking-issue commenting is denied.
              console.warn(
                `[ControlTrace Drift] Tracking comment failed for ${control.driftTrackingIssueKey}: ${redactSecrets(
                  commentErr instanceof Error
                    ? commentErr.message
                    : String(commentErr)
                )}`
              );
            }
          }
        }

        outcomes.push({
          controlId: control.id,
          controlName: control.name,
          evaluationId: run.evaluation.id,
          status: 'evaluated',
          drifted: assessment.drifted,
          summary: assessment.summary,
        });
      } catch (caught) {
        const safeErr = redactSecrets(
          caught instanceof Error ? caught.message : String(caught)
        );
        outcomes.push({
          controlId: control.id,
          controlName: control.name,
          status: 'failed',
          drifted: false,
          error: safeErr,
        });
      }
    }

    return {
      handled: true,
      siteId,
      evaluatedCount,
      driftedControlIds,
      skippedControlCount:
        allControls.length - optedInControls.length +
        Math.max(0, optedInControls.length - batch.length),
      outcomes,
    };
  };
}

// ============================================================================
// 3. Standalone Forge Runtime Entry Point (`asApp` Background Context)
// ============================================================================

export async function handleScheduledDriftTrigger(
  event?: JiraProductTriggerEvent,
  context?: ForgeTriggerContext
): Promise<ScheduledDriftRunResult> {
  try {
    const [forgeApiMod, forgeKvsMod, jiraClientMod, confClientMod] =
      await Promise.all([
        import('@forge/api'),
        import('@forge/kvs'),
        import('../integrations/jiraClient'),
        import('../integrations/confluenceClient'),
      ]);

    const forgeApi = forgeApiMod.default ?? forgeApiMod;
    const assumeTrustedRoute = forgeApiMod.assumeTrustedRoute;
    const kvStore = createForgeKvStore(
      forgeKvsMod.kvs as unknown as ForgeKvsLike
    );

    // Scheduled triggers execute without an interactive user token -> use `asApp`.
    const jiraTransport = jiraClientMod.createForgeJiraTransport({
      api: forgeApi as unknown as Parameters<
        typeof jiraClientMod.createForgeJiraTransport
      >[0]['api'],
      assumeTrustedRoute: assumeTrustedRoute as unknown as Parameters<
        typeof jiraClientMod.createForgeJiraTransport
      >[0]['assumeTrustedRoute'],
      authMode: 'asApp',
    });

    const confluenceTransport =
      confClientMod.createForgeConfluenceTransport({
        api: forgeApi as unknown as Parameters<
          typeof confClientMod.createForgeConfluenceTransport
        >[0]['api'],
        assumeTrustedRoute: assumeTrustedRoute as unknown as Parameters<
          typeof confClientMod.createForgeConfluenceTransport
        >[0]['assumeTrustedRoute'],
        authMode: 'asApp',
      });

    const runner = createScheduledDriftHandler({
      kvStore,
      jiraClient: new jiraClientMod.JiraClient({ transport: jiraTransport }),
      confluenceClient: new confClientMod.ConfluenceClient({
        transport: confluenceTransport,
      }),
    });

    return await runner(event, context);
  } catch (caught) {
    const safeMsg = redactSecrets(
      caught instanceof Error ? caught.message : String(caught)
    );
    console.error(`[ControlTrace Drift] Unhandled scheduled error: ${safeMsg}`);
    return {
      handled: false,
      evaluatedCount: 0,
      driftedControlIds: [],
      skippedControlCount: 0,
      outcomes: [],
      reason: safeMsg,
    };
  }
}