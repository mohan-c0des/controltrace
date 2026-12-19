/**
 * ControlTrace v3 — Live Stale-Evidence Jira Product Trigger (WP13B / F18)
 *
 * Listens for Jira Cloud product events (`avi:jira:updated:issue`,
 * `avi:jira:created:issuelink`, `avi:jira:deleted:issuelink`) and marks
 * affected, previously evaluated controls as stale in `repos.jobs` so the UI
 * displays `"Evidence changed since last evaluation. Recheck."`
 *
 * Architectural constraints:
 * - Zero top-level Forge runtime imports so Node tests run deterministically.
 * - No heavy work or outbound Jira REST calls inside the trigger — KVS lookups
 *   and `markStale()` only.
 * - Fails closed if tenant `cloudId` cannot be resolved from Forge context.
 * - Secret-redacted logging only (Defense-in-Depth Layer 4).
 */

import { redactSecrets } from '../adapters/errors';
import { collectTargetKinds } from '../domain/population';
import type { Control, RuleNode } from '../domain/types';
import {
  createForgeKvStore,
  type ForgeKvsLike,
  type KvStore,
} from '../storage/keys';
import {
  createRepositories,
  type StaleMarkerRecord,
} from '../storage/repo';
import type { ClockFn } from '../services/core';

// ============================================================================
// 1. Forge Product Trigger Event & Context Contracts
// ============================================================================

export interface JiraTriggerIssueRef {
  id?: string | number;
  key?: string;
  fields?: {
    project?: {
      id?: string;
      key?: string;
    };
  };
}

export interface JiraTriggerChangelogItem {
  field?: string;
  fieldId?: string;
  fromString?: string | null;
  toString?: string | null;
}

export interface JiraProductTriggerEvent {
  eventType?: string;
  cloudId?: string;
  context?: {
    cloudId?: string;
    installContext?: string;
  };
  issue?: JiraTriggerIssueRef;
  project?: {
    id?: string;
    key?: string;
  };
  changelog?: {
    items?: JiraTriggerChangelogItem[];
  };
  issueLink?: {
    id?: string | number;
    sourceIssueId?: string | number;
    destinationIssueId?: string | number;
    inwardIssue?: JiraTriggerIssueRef;
    outwardIssue?: JiraTriggerIssueRef;
    sourceIssue?: JiraTriggerIssueRef;
    destinationIssue?: JiraTriggerIssueRef;
    issueLinkType?: {
      id?: string;
      name?: string;
    };
  };
  issueLinkType?: {
    id?: string;
    name?: string;
  };
  sourceIssueId?: string | number;
  destinationIssueId?: string | number;
}

export interface ForgeTriggerContext {
  cloudId?: string;
  installContext?: string;
}

export interface ExtractedJiraTriggerSignal {
  eventType: string;
  issueKeys: string[];
  projectKeys: string[];
  changedFields: string[];
  linkTypeName?: string;
  isIssueLinkEvent: boolean;
  hasNumericLinkIds: boolean;
}

export interface StaleEvidenceTriggerResult {
  handled: boolean;
  siteId?: string;
  eventType?: string;
  issueKeys: string[];
  projectKeys: string[];
  markedControlIds: string[];
  skippedUnevaluatedCount: number;
  reason?: string;
}

export interface StaleEvidenceHandlerDeps {
  kvStore: KvStore;
  now?: ClockFn;
}

const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]{1,15}-\d+$/;
const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]{1,15}$/;
const LINK_RELATED_RULE_TYPES = new Set<string>([
  'link_required',
  'linked_item_timing',
  'linked_issue_required',
  'source_consistency',
]);

const defaultClock: ClockFn = () => new Date().toISOString();

// ============================================================================
// 2. Tenant Extraction & Event Signal Normalization
// ============================================================================

/**
 * Extract the tenant `cloudId` from Forge trigger `context` or `event`.
 * Supports direct `cloudId` as well as ARI `installContext` values such as
 * `ari:cloud:jira::site/12345678-abcd-...`.
 */
export function extractCloudIdFromTrigger(
  event?: JiraProductTriggerEvent,
  context?: ForgeTriggerContext
): string | null {
  const directCandidates = [
    context?.cloudId,
    event?.context?.cloudId,
    event?.cloudId,
  ];
  for (const candidate of directCandidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }

  const ariCandidates = [
    context?.installContext,
    event?.context?.installContext,
  ];
  for (const ari of ariCandidates) {
    if (typeof ari !== 'string') continue;
    const trimmed = ari.trim();
    const slashIdx = trimmed.lastIndexOf('/');
    if (slashIdx >= 0 && slashIdx < trimmed.length - 1) {
      const extracted = trimmed.slice(slashIdx + 1).trim();
      if (extracted.length > 0) return extracted;
    }
  }

  return null;
}

function normalizeIssueKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  return ISSUE_KEY_PATTERN.test(upper) ? upper : null;
}

function normalizeProjectKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  return PROJECT_KEY_PATTERN.test(upper) ? upper : null;
}

/**
 * Normalize Jira issue-update and issue-link Forge product events into a
 * minimal matching signal with zero external API calls.
 */
export function extractJiraTriggerSignal(
  event?: JiraProductTriggerEvent
): ExtractedJiraTriggerSignal {
  const eventType =
    typeof event?.eventType === 'string' && event.eventType.trim().length > 0
      ? event.eventType.trim()
      : 'avi:jira:updated:issue';

  const issueKeySet = new Set<string>();
  const projectKeySet = new Set<string>();

  const candidateIssueRefs: (JiraTriggerIssueRef | undefined)[] = [
    event?.issue,
    event?.issueLink?.inwardIssue,
    event?.issueLink?.outwardIssue,
    event?.issueLink?.sourceIssue,
    event?.issueLink?.destinationIssue,
  ];

  for (const ref of candidateIssueRefs) {
    const issueKey = normalizeIssueKey(ref?.key);
    if (issueKey) {
      issueKeySet.add(issueKey);
      const derivedProject = issueKey.split('-')[0];
      const proj = normalizeProjectKey(derivedProject);
      if (proj) projectKeySet.add(proj);
    }

    const explicitProj = normalizeProjectKey(ref?.fields?.project?.key);
    if (explicitProj) {
      projectKeySet.add(explicitProj);
    }
  }

  const topProject = normalizeProjectKey(event?.project?.key);
  if (topProject) {
    projectKeySet.add(topProject);
  }

  const changedFieldSet = new Set<string>();
  if (Array.isArray(event?.changelog?.items)) {
    for (const item of event.changelog.items) {
      const name = item?.field?.trim();
      if (name) changedFieldSet.add(name);
    }
  }

  const linkTypeName =
    event?.issueLink?.issueLinkType?.name?.trim() ||
    event?.issueLinkType?.name?.trim() ||
    undefined;

  const isIssueLinkEvent =
    eventType.includes('issuelink') ||
    Boolean(event?.issueLink) ||
    event?.sourceIssueId !== undefined ||
    event?.destinationIssueId !== undefined;

  const hasNumericLinkIds =
    event?.issueLink?.sourceIssueId !== undefined ||
    event?.issueLink?.destinationIssueId !== undefined ||
    event?.sourceIssueId !== undefined ||
    event?.destinationIssueId !== undefined;

  return {
    eventType,
    issueKeys: Array.from(issueKeySet).sort(),
    projectKeys: Array.from(projectKeySet).sort(),
    changedFields: Array.from(changedFieldSet).sort(),
    linkTypeName,
    isIssueLinkEvent,
    hasNumericLinkIds,
  };
}

function ruleTreeHasLinkRule(node: RuleNode): boolean {
  if ('op' in node) {
    return node.children.some((child) => ruleTreeHasLinkRule(child));
  }
  return LINK_RELATED_RULE_TYPES.has(node.type);
}

function buildStaleReason(signal: ExtractedJiraTriggerSignal): string {
  const keySummary =
    signal.issueKeys.length > 0 ? signal.issueKeys.join(', ') : undefined;

  if (signal.eventType === 'avi:jira:created:issuelink') {
    const linkLabel = signal.linkTypeName ? ` (${signal.linkTypeName})` : '';
    return keySummary
      ? `Jira issue link${linkLabel} created involving ${keySummary}.`
      : `Jira issue link${linkLabel} created since last evaluation.`;
  }

  if (signal.eventType === 'avi:jira:deleted:issuelink') {
    const linkLabel = signal.linkTypeName ? ` (${signal.linkTypeName})` : '';
    return keySummary
      ? `Jira issue link${linkLabel} deleted involving ${keySummary}.`
      : `Jira issue link${linkLabel} deleted since last evaluation.`;
  }

  const fieldSuffix =
    signal.changedFields.length > 0
      ? ` (changed: ${signal.changedFields.slice(0, 5).join(', ')})`
      : '';

  if (keySummary) {
    return `Jira issue ${keySummary} was updated${fieldSuffix}.`;
  }

  return `In-scope Jira issue was updated${fieldSuffix}.`;
}

// ============================================================================
// 3. Testable Trigger Handler Factory
// ============================================================================

/**
 * Create a lightweight, tenant-scoped Forge product trigger handler.
 * Checks each evaluated control's Jira scope and last evaluated population
 * purely via KVS reads and writes stale markers for impacted controls.
 */
export function createStaleEvidenceHandler(deps: StaleEvidenceHandlerDeps) {
  const now = deps.now ?? defaultClock;

  return async function handleTrigger(
    event?: JiraProductTriggerEvent,
    context?: ForgeTriggerContext
  ): Promise<StaleEvidenceTriggerResult> {
    const signal = extractJiraTriggerSignal(event);
    const siteId = extractCloudIdFromTrigger(event, context);

    if (!siteId) {
      return {
        handled: false,
        eventType: signal.eventType,
        issueKeys: signal.issueKeys,
        projectKeys: signal.projectKeys,
        markedControlIds: [],
        skippedUnevaluatedCount: 0,
        reason: 'Missing Forge tenant cloudId in trigger context.',
      };
    }

    if (
      signal.issueKeys.length === 0 &&
      signal.projectKeys.length === 0 &&
      !(signal.isIssueLinkEvent && signal.hasNumericLinkIds)
    ) {
      return {
        handled: true,
        siteId,
        eventType: signal.eventType,
        issueKeys: [],
        projectKeys: [],
        markedControlIds: [],
        skippedUnevaluatedCount: 0,
        reason: 'Event contained no actionable Jira issue or link identifiers.',
      };
    }

    const repos = createRepositories(deps.kvStore, siteId);
    const controls = await repos.controls.list();
    const issueKeySet = new Set(signal.issueKeys);
    const projectKeySet = new Set(signal.projectKeys);
    const expectedRecordIds = new Set(
      signal.issueKeys.map((key) => `JIRA:${key}`)
    );

    const markedControlIds: string[] = [];
    let skippedUnevaluatedCount = 0;
    const markedAt = now();
    const reason = buildStaleReason(signal);
    const primaryIssueKey = signal.issueKeys[0];

    for (const control of controls) {
      const latest = await repos.evaluations.getLatest(control.id);
      if (!latest) {
        skippedUnevaluatedCount += 1;
        continue;
      }

      let affected = false;

      // 1. Check Jira project scope match (fast in-memory check).
      const scopedProjects = (control.scope.jira?.projects ?? []).map((p) =>
        p.trim().toUpperCase()
      );
      if (scopedProjects.some((p) => projectKeySet.has(p))) {
        affected = true;
      }

      // 2. Check last evaluation rollups, checks, and findings for exact issue key.
      if (!affected && issueKeySet.size > 0) {
        if (
          latest.recordRollups.some((r) =>
            expectedRecordIds.has(r.recordId.toUpperCase())
          ) ||
          latest.checks.some(
            (c) =>
              expectedRecordIds.has(c.recordId.toUpperCase()) ||
              c.refs.some((ref) =>
                issueKeySet.has(ref.sourceId.trim().toUpperCase())
              )
          ) ||
          latest.findings.some(
            (f) =>
              expectedRecordIds.has(f.recordId.toUpperCase()) ||
              f.refs.some((ref) =>
                issueKeySet.has(ref.sourceId.trim().toUpperCase())
              )
          )
        ) {
          affected = true;
        }
      }

      // 3. Check cross-system controls (e.g., C2 ChangeEvidence linkedJiraKeys)
      //    whose last evaluated evidence references the updated Jira issue key.
      if (!affected && issueKeySet.size > 0) {
        const targetKinds = collectTargetKinds(control.rules);
        const inspectsChangesOrLedger =
          targetKinds.includes('change') ||
          targetKinds.includes('ledger') ||
          Boolean(control.scope.ledger);

        if (inspectsChangesOrLedger) {
          const evidence = await repos.evaluations.getEvidence(latest.id);
          affected = evidence.some((ev) => {
            if (ev.kind === 'jira_issue') {
              return issueKeySet.has(ev.key.trim().toUpperCase());
            }
            if (ev.kind === 'change') {
              return ev.linkedJiraKeys.some((k) =>
                issueKeySet.has(k.trim().toUpperCase())
              );
            }
            return false;
          });
        }
      }

      // 4. Fallback for Jira issue-link events that omit keys and only carry
      //    numeric sourceIssueId / destinationIssueId: mark evaluated Jira-link
      //    or Jira-scoped controls so no link change silently goes unnoticed.
      if (
        !affected &&
        signal.isIssueLinkEvent &&
        signal.issueKeys.length === 0 &&
        signal.projectKeys.length === 0 &&
        signal.hasNumericLinkIds
      ) {
        if (Boolean(control.scope.jira) || ruleTreeHasLinkRule(control.rules)) {
          affected = true;
        }
      }

      if (!affected) continue;

      const marker: StaleMarkerRecord = {
        controlId: control.id,
        reason,
        triggeredByIssueKey: primaryIssueKey,
        markedAt,
      };
      await repos.jobs.markStale(marker);
      markedControlIds.push(control.id);
    }

    return {
      handled: true,
      siteId,
      eventType: signal.eventType,
      issueKeys: signal.issueKeys,
      projectKeys: signal.projectKeys,
      markedControlIds,
      skippedUnevaluatedCount,
    };
  };
}

// ============================================================================
// 4. Standalone Forge Runtime Entry Point (Lazy `@forge/kvs` Binding)
// ============================================================================

/**
 * Convenience Forge runtime handler that lazily binds `@forge/kvs`.
 * `src/index.ts` may either re-export this or bind `createStaleEvidenceHandler`
 * directly to its shared module-level `kvStore`.
 */
export async function handleStaleEvidenceTrigger(
  event?: JiraProductTriggerEvent,
  context?: ForgeTriggerContext
): Promise<StaleEvidenceTriggerResult> {
  try {
    const forgeKvsMod = await import('@forge/kvs');
    const kvStore = createForgeKvStore(
      forgeKvsMod.kvs as unknown as ForgeKvsLike
    );
    const runner = createStaleEvidenceHandler({ kvStore });
    return await runner(event, context);
  } catch (caught) {
    const safeMsg = redactSecrets(
      caught instanceof Error ? caught.message : String(caught)
    );
    console.error(`[ControlTrace Trigger] Stale-evidence error: ${safeMsg}`);
    return {
      handled: false,
      issueKeys: [],
      projectKeys: [],
      markedControlIds: [],
      skippedUnevaluatedCount: 0,
      reason: safeMsg,
    };
  }
}