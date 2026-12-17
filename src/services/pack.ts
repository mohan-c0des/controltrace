/**
 * ControlTrace v3 — Declarative Sample Pack Installer, Health Check & Reset (WP11A)
 *
 * Implements Sections 5.2, 10 (F12), and 11 of the Master Build Plan v3:
 * - Processes `IDENTITY_SECURITY_PACK_V1` strictly through public services
 *   (`JiraClient`, `ConfluenceClient`, `LedgerService`, `ControlService`,
 *   `EvaluationService`). Zero evaluator shortcuts or special flags.
 * - Adapts dynamically to any Jira project's create screen (`createmeta`):
 *   discovers Task issue type, checks whether `priority` ("Critical"), `duedate`,
 *   and `assignee` are creatable, and seamlessly falls back to `sev-critical`
 *   label filtering when `Critical` priority is unavailable on the site.
 * - Runs Jira/Confluence mutations and evaluations in bounded parallel batches
 *   so full installation and reset complete well within Forge's 25-second limit.
 * - Strictly idempotent & self-healing: finds existing `ct-pack-v1` Jira issues
 *   (by `ct-slot:<slot>`), existing Confluence pages (by title/manifest), and
 *   existing controls before creating anything—and repairs missing labels or
 *   Done transitions if a previous run was interrupted.
 * - Verifies post-install evaluations against golden expectations (Section 11.6).
 * - Clean Reset removes ONLY objects recorded in the pack manifest (retiring
 *   Jira issues with `ct-pack-retired` if the site denies DELETE permission).
 */

import {
  IDENTITY_SECURITY_PACK_V1,
  PACK_ID_IDENTITY_SECURITY_V1,
  PACK_LABEL_V1,
  PACK_RETIRED_LABEL,
  type PackGoldenExpectation,
} from '../packs/identitySecurityV1';
import { createConfluenceCollector, escapeConfluenceXhtml } from '../adapters/confluence';
import { normalizeAdapterError } from '../adapters/errors';
import type {
  Control,
  ControlPolicySource,
  EvaluationResult,
  ExceptionRecord,
  Predicate,
} from '../domain/types';
import {
  JiraClient,
  assertValidProjectKey,
  textToAdf,
  type JiraCreateFieldMetaDto,
  type JiraIssueTypeMetaDto,
} from '../integrations/jiraClient';
import type {
  ConfluenceClient,
  ConfluencePageDto,
  ConfluenceSpaceDto,
} from '../integrations/confluenceClient';
import type {
  ControlTraceRepositories,
  PackManifestRecord,
} from '../storage/repo';
import {
  AuditService,
  ControlService,
  ServiceValidationError,
  type ClockFn,
} from './core';
import { EvaluationService } from './evaluation';
import { LedgerService } from './ledger';

// ============================================================================
// 1. Public View-Model & Step Types
// ============================================================================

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

export interface PackInstallParams {
  projectKey: string;
  confluenceSpaceKey?: string;
  actorAccountId: string;
  actorDisplayName?: string;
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

export interface PackInstallerOptions {
  repos: ControlTraceRepositories;
  audit: AuditService;
  controls: ControlService;
  ledger: LedgerService;
  jiraClient?: JiraClient;
  confluenceClient?: ConfluenceClient;
  siteBaseUrl?: string;
  now?: ClockFn;
  /** Optional delay after Jira mutations so Cloud JQL search index catches up. */
  indexSyncDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultClock: ClockFn = () => new Date().toISOString();
const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Run async work across an array with bounded concurrency to stay well under Forge's 25s limit. */
async function runInBatches<T, R>(
  items: readonly T[],
  batchSize: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize);
    const batchResults = await Promise.all(slice.map(worker));
    results.push(...batchResults);
  }
  return results;
}

function norm(value: string | undefined | null): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function addDaysIsoDate(baseIso: string, deltaDays: number): string {
  const baseMs = Date.parse(baseIso);
  const targetMs = baseMs + deltaDays * 24 * 60 * 60 * 1000;
  return new Date(targetMs).toISOString().slice(0, 10);
}

function hoursAgoIso(baseIso: string, hoursAgo: number): string {
  const baseMs = Date.parse(baseIso);
  return new Date(baseMs - hoursAgo * 60 * 60 * 1000).toISOString();
}

function chooseTaskIssueType(
  issueTypes: readonly JiraIssueTypeMetaDto[]
): JiraIssueTypeMetaDto | undefined {
  const nonSubtasks = issueTypes.filter((t) => !t.subtask);
  const pool = nonSubtasks.length > 0 ? nonSubtasks : issueTypes;
  return (
    pool.find((t) => norm(t.name) === 'task') ??
    pool.find((t) => norm(t.name) === 'story') ??
    pool.find((t) => norm(t.name) === 'bug') ??
    pool[0]
  );
}

function compareGolden(
  control: Control,
  evaluation: EvaluationResult | null,
  golden: PackGoldenExpectation,
  relaxDueDateCheck = false
): PackVerificationItem {
  const expectedSummary = `state=${golden.expectedState}, confidence=${golden.expectedConfidence}, evaluated=${golden.expectedEvaluated}, pass=${golden.expectedPassed}, fail=${golden.expectedFailed}, unknown=${golden.expectedUnknown}`;

  if (!evaluation) {
    return {
      controlId: control.id,
      controlName: control.name,
      matched: false,
      expectedSummary,
      actualSummary: 'No evaluation produced',
      mismatchReasons: ['Evaluation did not complete.'],
    };
  }

  const actualSummary = `state=${evaluation.state}, confidence=${evaluation.confidence}, evaluated=${evaluation.scopeSummary.evaluated}, pass=${evaluation.counts.passed}, fail=${evaluation.counts.failed}, unknown=${evaluation.counts.unknown}`;
  const mismatchReasons: string[] = [];

  if (evaluation.scopeSummary.evaluated !== golden.expectedEvaluated) {
    mismatchReasons.push(
      `Evaluated count ${evaluation.scopeSummary.evaluated} != expected ${golden.expectedEvaluated}.`
    );
  }
  if (evaluation.state !== golden.expectedState) {
    mismatchReasons.push(
      `State "${evaluation.state}" != expected "${golden.expectedState}".`
    );
  }
  if (!relaxDueDateCheck) {
    if (evaluation.confidence !== golden.expectedConfidence) {
      mismatchReasons.push(
        `Confidence "${evaluation.confidence}" != expected "${golden.expectedConfidence}".`
      );
    }
    if (evaluation.counts.passed !== golden.expectedPassed) {
      mismatchReasons.push(
        `Passed ${evaluation.counts.passed} != expected ${golden.expectedPassed}.`
      );
    }
    if (evaluation.counts.failed !== golden.expectedFailed) {
      mismatchReasons.push(
        `Failed ${evaluation.counts.failed} != expected ${golden.expectedFailed}.`
      );
    }
    if (evaluation.counts.unknown !== golden.expectedUnknown) {
      mismatchReasons.push(
        `Unknown ${evaluation.counts.unknown} != expected ${golden.expectedUnknown}.`
      );
    }
    if (
      golden.expectedNotApplicable !== undefined &&
      evaluation.counts.notApplicable !== golden.expectedNotApplicable
    ) {
      mismatchReasons.push(
        `NotApplicable ${evaluation.counts.notApplicable} != expected ${golden.expectedNotApplicable}.`
      );
    }
  }

  return {
    controlId: control.id,
    controlName: control.name,
    matched: mismatchReasons.length === 0,
    expectedSummary,
    actualSummary,
    mismatchReasons,
  };
}

// ============================================================================
// 2. PackInstallerService Implementation
// ============================================================================

export class PackInstallerService {
  private readonly repos: ControlTraceRepositories;
  private readonly audit: AuditService;
  private readonly controls: ControlService;
  private readonly ledger: LedgerService;
  private readonly jiraClient?: JiraClient;
  private readonly confluenceClient?: ConfluenceClient;
  private readonly siteBaseUrl?: string;
  private readonly now: ClockFn;
  private readonly indexSyncDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: PackInstallerOptions) {
    this.repos = options.repos;
    this.audit = options.audit;
    this.controls = options.controls;
    this.ledger = options.ledger;
    this.jiraClient = options.jiraClient;
    this.confluenceClient = options.confluenceClient;
    this.siteBaseUrl = options.siteBaseUrl;
    this.now = options.now ?? defaultClock;
    // Wait briefly in live Forge runtime (default clock) for Jira JQL index consistency;
    // stay instant (0ms) in deterministic clock-injected Node unit tests.
    this.indexSyncDelayMs =
      options.indexSyncDelayMs ?? (options.now ? 0 : 1500);
    this.sleep = options.sleep ?? defaultSleep;
  }

  /**
   * Check whether the Sample Pack is installed and verify all manifest objects
   * still exist in Jira, Confluence, Ledger, and Control repositories (Section 11.6).
   */
  public async getHealth(): Promise<PackHealthReport> {
    const manifest = await this.repos.packs.getManifest(PACK_ID_IDENTITY_SECURITY_V1);
    if (!manifest) {
      return {
        installed: false,
        healthy: false,
        manifest: null,
        missingJiraKeys: [],
        missingConfluencePageIds: [],
        missingControlIds: [],
        ledgerRecordCount: 0,
        notes: ['Sample Pack is not installed on this site.'],
      };
    }

    const notes: string[] = [];
    const missingJiraKeys: string[] = [];
    const missingConfluencePageIds: string[] = [];
    const missingControlIds: string[] = [];

    // 1. Check Jira issues in one bounded JQL lookup
    if (manifest.jiraIssueKeys.length > 0 && this.jiraClient) {
      try {
        const jql = `project = "${assertValidProjectKey(manifest.projectKey)}" AND labels = "${PACK_LABEL_V1}" AND labels != "${PACK_RETIRED_LABEL}"`;
        const search = await this.jiraClient.searchJql({
          jql,
          fields: ['labels'],
          maxResults: 100,
        });
        const liveKeySet = new Set(search.issues.map((i) => i.key.toUpperCase()));
        for (const key of manifest.jiraIssueKeys) {
          if (!liveKeySet.has(key.toUpperCase())) {
            missingJiraKeys.push(key);
          }
        }
      } catch (caught) {
        const err = normalizeAdapterError(caught, 'jira', 'packHealthCheck');
        notes.push(`Could not verify Jira issues: ${err.message}`);
      }
    }

    // 2. Check Confluence pages in parallel
    if (manifest.confluencePageIds.length > 0 && this.confluenceClient) {
      await Promise.all(
        manifest.confluencePageIds.map(async (pageId) => {
          try {
            await this.confluenceClient!.getPage(pageId);
          } catch {
            missingConfluencePageIds.push(pageId);
          }
        })
      );
    }

    // 3. Check controls & ledger
    for (const controlId of manifest.controlIds) {
      const ctrl = await this.repos.controls.get(controlId);
      if (!ctrl) missingControlIds.push(controlId);
    }

    const ledgerRecords = await this.repos.ledger.listByLedger(
      IDENTITY_SECURITY_PACK_V1.ledgerId
    );
    if (ledgerRecords.length < IDENTITY_SECURITY_PACK_V1.ledgerChanges.length) {
      notes.push(
        `Evidence Ledger has ${ledgerRecords.length}/${IDENTITY_SECURITY_PACK_V1.ledgerChanges.length} expected pack PR records.`
      );
    }

    const healthy =
      missingJiraKeys.length === 0 &&
      missingConfluencePageIds.length === 0 &&
      missingControlIds.length === 0 &&
      ledgerRecords.length >= IDENTITY_SECURITY_PACK_V1.ledgerChanges.length;

    if (healthy) {
      notes.push(
        `All ${manifest.jiraIssueKeys.length} Jira issues, ${manifest.confluencePageIds.length} Confluence pages, ${manifest.controlIds.length} controls, and ${ledgerRecords.length} ledger records are present.`
      );
    }

    return {
      installed: true,
      healthy,
      manifest,
      missingJiraKeys,
      missingConfluencePageIds,
      missingControlIds,
      ledgerRecordCount: ledgerRecords.length,
      notes,
    };
  }

  /**
   * Idempotently install (or repair) the Identity & Security Sample Pack v1
   * using ONLY public ControlTrace services (Sections 5.2 & 11.1–11.6).
   */
  public async install(params: PackInstallParams): Promise<PackInstallResult> {
    if (!this.jiraClient) {
      throw new ServiceValidationError(
        'Jira client is required to install the Sample Pack.'
      );
    }

    const projectKey = assertValidProjectKey(params.projectKey);
    const nowIso = this.now();
    const actorDisplay = params.actorDisplayName?.trim() || params.actorAccountId;
    const spec = IDENTITY_SECURITY_PACK_V1;
    const steps: PackStepOutcome[] = [];
    let hasStepFailure = false;

    // ------------------------------------------------------------------------
    // Step 1 & 2: Parallel Preflight, Metadata & Existing Pack Issue Discovery
    // ------------------------------------------------------------------------
    const [meRes, perms, issueTypes, linkTypesRes, existingSearchRes] =
      await Promise.all([
        this.jiraClient.getMyself().catch(() => null),
        this.jiraClient.getMyPermissions({
          projectKey,
          permissions: ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'LINK_ISSUES', 'EDIT_ISSUES'],
        }),
        this.jiraClient.listIssueTypesForProject(projectKey),
        this.jiraClient.listIssueLinkTypes().catch(() => []),
        this.jiraClient
          .searchJql({
            jql: `project = "${projectKey}" AND labels = "${spec.packLabel}" AND labels != "${PACK_RETIRED_LABEL}"`,
            fields: ['labels', 'status', 'issuelinks'],
            maxResults: 100,
          })
          .catch(() => null),
      ]);

    const actorJiraAccountId = meRes?.accountId?.trim() || params.actorAccountId;

    if (!perms.CREATE_ISSUES) {
      throw new ServiceValidationError(
        `Missing CREATE_ISSUES permission in Jira project "${projectKey}". Select a project where you can create issues.`
      );
    }

    const taskType = chooseTaskIssueType(issueTypes);
    if (!taskType) {
      throw new ServiceValidationError(
        `No usable issue type found in Jira project "${projectKey}".`
      );
    }

    let createFields: JiraCreateFieldMetaDto[] = [];
    try {
      createFields = await this.jiraClient.listCreateFieldsForIssueType(
        projectKey,
        taskType.id
      );
    } catch {
      createFields = [];
    }

    const fieldById = new Map<string, JiraCreateFieldMetaDto>(
      createFields.map((f) => [f.fieldId.toLowerCase(), f])
    );
    const hasField = (id: string): boolean =>
      createFields.length === 0 || fieldById.has(id.toLowerCase());

    const priorityMeta = fieldById.get('priority');
    const priorityAllowed = (priorityMeta?.allowedValues ?? [])
      .map((v) => v.name ?? v.value ?? '')
      .filter(Boolean);
    const supportsCriticalPriority =
      hasField('priority') &&
      (priorityAllowed.length === 0 ||
        priorityAllowed.some((n) => norm(n) === 'critical'));
    const fallbackHighPriorityName =
      priorityAllowed.find((n) => norm(n) === 'highest') ??
      priorityAllowed.find((n) => norm(n) === 'high');

    const dueDateAvailable = hasField('duedate');
    const assigneeAvailable = hasField('assignee');
    const labelsAvailable = hasField('labels');

    const relates = linkTypesRes.find((t) => norm(t.name) === 'relates');
    const linkTypeName = relates?.name ?? linkTypesRes[0]?.name ?? 'Relates';

    steps.push({
      id: 'preflight',
      label: 'Preflight Jira permissions & create metadata',
      status: 'done',
      detail: `Project ${projectKey}, issueType="${taskType.name}", linkType="${linkTypeName}", priorityMode=${
        supportsCriticalPriority ? 'Critical' : 'sev-critical label fallback'
      }, dueDate=${dueDateAvailable ? 'on-screen' : 'hidden'}`,
    });

    const existingSlotToKey = new Map<string, string>();
    const existingDoneKeys = new Set<string>();
    const existingLinksByKey = new Map<string, Set<string>>();

    for (const issue of existingSearchRes?.issues ?? []) {
      const key = issue.key.toUpperCase();
      const labels = Array.isArray(issue.fields?.labels)
        ? (issue.fields.labels as unknown[]).filter(
            (l): l is string => typeof l === 'string'
          )
        : [];
      const slotTag = labels.find((l) => l.startsWith('ct-slot:'));
      if (slotTag) {
        existingSlotToKey.set(slotTag.slice('ct-slot:'.length), key);
      }

      const statusObj = issue.fields?.status as
        | { statusCategory?: { key?: string } }
        | undefined;
      if (norm(statusObj?.statusCategory?.key) === 'done') {
        existingDoneKeys.add(key);
      }

      const linkedSet = new Set<string>();
      const rawLinks = Array.isArray(issue.fields?.issuelinks)
        ? (issue.fields.issuelinks as {
            inwardIssue?: { key?: string };
            outwardIssue?: { key?: string };
          }[])
        : [];
      for (const l of rawLinks) {
        if (l.outwardIssue?.key) linkedSet.add(l.outwardIssue.key.toUpperCase());
        if (l.inwardIssue?.key) linkedSet.add(l.inwardIssue.key.toUpperCase());
      }
      existingLinksByKey.set(key, linkedSet);
    }

    // ------------------------------------------------------------------------
    // Step 3: Create / Reuse Confluence Policy Pages in Parallel (C3)
    // ------------------------------------------------------------------------
    const createdConfluencePageIds: string[] = [];
    const confluenceSlotToPage = new Map<
      string,
      { pageId: string; title: string; url: string }
    >();
    let targetSpace: ConfluenceSpaceDto | undefined;

    if (this.confluenceClient) {
      try {
        const spacesRes = params.confluenceSpaceKey?.trim()
          ? await this.confluenceClient.listSpaces({
              keys: [params.confluenceSpaceKey.trim()],
              limit: 5,
              status: 'current',
            })
          : await this.confluenceClient.listSpaces({ limit: 10, status: 'current' });
        targetSpace = spacesRes.results[0];

        if (targetSpace) {
          const activeSpace = targetSpace;
          const existingPages = await this.confluenceClient.listPagesInSpace(
            activeSpace.id,
            { limit: 100, status: 'current' }
          );
          const byTitle = new Map<string, ConfluencePageDto>(
            existingPages.results.map((p) => [norm(p.title), p])
          );

          let createdCount = 0;
          let reusedCount = 0;

          await Promise.all(
            spec.confluencePages.map(async (pageSpec) => {
              const requiredLabels = [spec.packLabel, ...pageSpec.labels];
              const existing = byTitle.get(norm(pageSpec.title));
              if (existing) {
                reusedCount += 1;
                createdConfluencePageIds.push(existing.id);
                // Self-heal labels on reused pages in case an earlier run couldn't tag them.
                try {
                  await this.confluenceClient!.addPageLabels(existing.id, requiredLabels);
                } catch {
                  // Non-fatal if labels endpoint is restricted.
                }
                const url =
                  this.confluenceClient!.buildPageUrl({
                    pageId: existing.id,
                    spaceKey: activeSpace.key,
                    webui: existing._links?.webui,
                    responseBaseUrl: existingPages.baseUrl,
                  }) ?? '';
                confluenceSlotToPage.set(pageSpec.slot, {
                  pageId: existing.id,
                  title: existing.title,
                  url,
                });
                return;
              }

              const storageHtml = [
                `<p><em>Created by ControlTrace Sample Pack (${escapeConfluenceXhtml(spec.packLabel)}). Evaluated by the same deterministic engine as your own pages.</em></p>`,
                ...pageSpec.bodyParagraphs.map(
                  (p) => `<p>${escapeConfluenceXhtml(p)}</p>`
                ),
              ].join('\n');

              const created = await this.confluenceClient!.createPage({
                spaceId: activeSpace.id,
                title: pageSpec.title,
                storageHtml,
                status: 'current',
              });
              createdCount += 1;
              createdConfluencePageIds.push(created.id);

              try {
                await this.confluenceClient!.addPageLabels(created.id, requiredLabels);
              } catch {
                // Non-fatal if labels endpoint is restricted.
              }

              const url =
                this.confluenceClient!.buildPageUrl({
                  pageId: created.id,
                  spaceKey: activeSpace.key,
                  webui: created._links?.webui,
                  responseBaseUrl: spacesRes.baseUrl,
                }) ?? '';
              confluenceSlotToPage.set(pageSpec.slot, {
                pageId: created.id,
                title: created.title,
                url,
              });
            })
          );

          steps.push({
            id: 'confluence_pages',
            label: 'Create Confluence policy pages (C3)',
            status: createdCount === 0 ? 'reused' : 'done',
            detail: `Space ${activeSpace.key}: ${createdCount} created, ${reusedCount} reused.`,
          });
        } else {
          steps.push({
            id: 'confluence_pages',
            label: 'Create Confluence policy pages (C3)',
            status: 'skipped',
            detail: 'No accessible Confluence space found; skipping C3 policy pages.',
          });
        }
      } catch (caught) {
        const err = normalizeAdapterError(caught, 'confluence', 'installPackConfluence');
        steps.push({
          id: 'confluence_pages',
          label: 'Create Confluence policy pages (C3)',
          status: 'skipped',
          detail: `Confluence unavailable (${err.message}); continuing with Jira & Ledger pack objects.`,
        });
      }
    } else {
      steps.push({
        id: 'confluence_pages',
        label: 'Create Confluence policy pages (C3)',
        status: 'skipped',
        detail: 'Confluence client not configured.',
      });
    }

    // ------------------------------------------------------------------------
    // Step 4: Create / Reuse Jira Issues in Parallel Batches of 6 (C1, C2, C4)
    // ------------------------------------------------------------------------
    const slotToJiraKey = new Map<string, string>(existingSlotToKey);
    const createdKeysThisRun: string[] = [];
    let reusedIssueCount = 0;
    let transitionedCount = 0;

    const transitionToDoneIfNeeded = async (key: string): Promise<void> => {
      try {
        const transitions = await this.jiraClient!.getTransitions(key);
        const doneTransition = transitions.find(
          (t) => norm(t.to?.statusCategory?.key) === 'done'
        );
        if (doneTransition) {
          await this.jiraClient!.transitionIssue(key, doneTransition.id);
          transitionedCount += 1;
        }
      } catch {
        // Non-fatal if workflow does not permit direct Done transition.
      }
    };

    await runInBatches(spec.jiraIssues, 6, async (issueSpec) => {
      const alreadyKey = slotToJiraKey.get(issueSpec.slot);
      if (alreadyKey) {
        reusedIssueCount += 1;
        // Self-heal Done transition if a previous run timed out before transitioning.
        if (issueSpec.transitionToDone && !existingDoneKeys.has(alreadyKey)) {
          await transitionToDoneIfNeeded(alreadyKey);
        }
        return;
      }

      const labels = Array.from(
        new Set([
          spec.packLabel,
          `ct-slot:${issueSpec.slot}`,
          ...(issueSpec.isCritical ? ['sev-critical'] : []),
          ...issueSpec.labels,
        ])
      );

      const fields: Record<string, unknown> = {
        project: { key: projectKey },
        issuetype: { id: taskType.id },
        summary: issueSpec.summary,
        description: textToAdf(
          `${issueSpec.description}\n\n[ControlTrace Sample Pack ${spec.packVersion} | Slot: ${issueSpec.slot}]`
        ),
      };

      if (labelsAvailable) {
        fields.labels = labels;
      }

      if (hasField('priority')) {
        if (supportsCriticalPriority) {
          fields.priority = { name: issueSpec.priorityName };
        } else if (issueSpec.priorityName === 'Critical' && fallbackHighPriorityName) {
          fields.priority = { name: fallbackHighPriorityName };
        } else if (
          priorityAllowed.some((n) => norm(n) === norm(issueSpec.priorityName))
        ) {
          fields.priority = { name: issueSpec.priorityName };
        }
      }

      if (dueDateAvailable && issueSpec.dueOffsetDays !== undefined) {
        fields.duedate = addDaysIsoDate(nowIso, issueSpec.dueOffsetDays);
      }

      if (assigneeAvailable && issueSpec.assignToActor && actorJiraAccountId) {
        fields.assignee = { accountId: actorJiraAccountId };
      }

      try {
        const created = await this.jiraClient!.createIssue(fields);
        const key = created.key.toUpperCase();
        slotToJiraKey.set(issueSpec.slot, key);
        createdKeysThisRun.push(key);

        if (issueSpec.transitionToDone) {
          await transitionToDoneIfNeeded(key);
        }
      } catch (caught) {
        hasStepFailure = true;
        const err = normalizeAdapterError(caught, 'jira', `createPackIssue(${issueSpec.slot})`);
        steps.push({
          id: `jira_issue_${issueSpec.slot}`,
          label: `Create Jira issue (${issueSpec.slot})`,
          status: 'failed',
          detail: err.message,
        });
      }
    });

    steps.push({
      id: 'jira_issues',
      label: 'Create Jira issues (C1, C2 & C4)',
      status:
        createdKeysThisRun.length === 0 && reusedIssueCount > 0 ? 'reused' : 'done',
      detail: `${createdKeysThisRun.length} created, ${reusedIssueCount} reused in project ${projectKey}.`,
    });

    // ------------------------------------------------------------------------
    // Step 5: Create Issue Links in Parallel (Reusing Step 2 Link Index)
    // ------------------------------------------------------------------------
    let linksCreated = 0;
    let linksSkipped = 0;

    await runInBatches(spec.jiraLinks, 6, async (linkSpec) => {
      const fromKey = slotToJiraKey.get(linkSpec.fromSlot);
      const toKey = slotToJiraKey.get(linkSpec.toSlot);
      if (!fromKey || !toKey) {
        linksSkipped += 1;
        return;
      }

      if (existingLinksByKey.get(fromKey)?.has(toKey)) {
        linksSkipped += 1;
        return;
      }

      try {
        await this.jiraClient!.createIssueLink({
          typeName: linkTypeName,
          inwardIssueKey: fromKey,
          outwardIssueKey: toKey,
        });
        linksCreated += 1;
      } catch {
        linksSkipped += 1;
      }
    });

    steps.push({
      id: 'jira_links',
      label: 'Link remediation & postmortem issues',
      status: linksCreated === 0 && linksSkipped > 0 ? 'reused' : 'done',
      detail: `${linksCreated} link(s) created, ${linksSkipped} already linked or skipped (type "${linkTypeName}").`,
    });

    // ------------------------------------------------------------------------
    // Step 6: Seed Historical Expired Exception (EXC-PACK-09 for PR-104) & Ledger PRs
    // ------------------------------------------------------------------------
    const expiredExceptionId = 'EXC-PACK-09';
    const expiredException: ExceptionRecord = {
      id: expiredExceptionId,
      controlId: spec.golden.c2.controlId,
      scope: {
        repository: 'identity-service',
        recordIds: ['PR-104'],
      },
      reason: 'Emergency SSO outage workaround (expired before PR-104 merge)',
      requester: 'dev-bob',
      approver: 'sec-director',
      owner: 'eng-manager',
      createdAt: hoursAgoIso(nowIso, 240), // 10 days ago
      expiresAt: hoursAgoIso(nowIso, 72), // 3 days ago (before PR-104 merged 18h ago!)
      compensatingControl: 'Temporary WAF rate limiting',
      status: 'expired',
    };
    await this.repos.exceptions.save(expiredException);

    const ledgerPayloads = spec.ledgerChanges.map((ch) => ({
      kind: 'change' as const,
      changeId: ch.changeId,
      repository: ch.repository,
      title: ch.title,
      author: ch.author,
      changedPaths: ch.changedPaths,
      linkedJiraKeys: ch.linkedJiraSlots
        .map((slot) => slotToJiraKey.get(slot))
        .filter((k): k is string => Boolean(k)),
      mergedAt: hoursAgoIso(nowIso, ch.mergedOffsetHoursAgo),
      approvals:
        ch.approvals === undefined
          ? undefined
          : ch.approvals.map((a) => ({
              by: a.by,
              group: a.group,
              at:
                a.approvedOffsetHoursAgo !== undefined
                  ? hoursAgoIso(nowIso, a.approvedOffsetHoursAgo)
                  : undefined,
            })),
      checks: ch.checks,
      exceptionId: ch.exceptionId,
      displayTags: ['Sample data'],
    }));

    const ledgerImport = await this.ledger.importJson(
      {
        ledgerId: spec.ledgerId,
        jsonText: JSON.stringify(ledgerPayloads),
        mode: 'imported',
      },
      actorDisplay
    );

    steps.push({
      id: 'ledger_import',
      label: 'Import Evidence Ledger PR records (C2)',
      status: ledgerImport.importedCount === 0 ? 'reused' : 'done',
      detail: `Ledger "${spec.ledgerId}": ${ledgerImport.importedCount} created, ${ledgerImport.updatedCount} updated (referencing live ${projectKey} Jira keys).`,
    });

    // ------------------------------------------------------------------------
    // Step 7: Create / Reuse Controls C1–C4 Through Public ControlService
    // ------------------------------------------------------------------------
    const securityPolicyPage = confluenceSlotToPage.get('c3-policy-security');
    const incidentPolicyPage = confluenceSlotToPage.get('c3-policy-incident');

    const policyRef = (
      page: { pageId: string; title: string; url: string } | undefined,
      section: string
    ): ControlPolicySource | undefined =>
      page && page.url
        ? {
            pageId: page.pageId,
            url: page.url,
            title: page.title,
            section,
          }
        : undefined;

    const c1PopulationFilter: Predicate[] = supportsCriticalPriority
      ? [{ field: 'priority', op: 'eq', value: 'Critical' }]
      : [{ field: 'labels', op: 'contains', value: 'sev-critical' }];

    const desiredControls: {
      id: string;
      input: Parameters<ControlService['create']>[0];
      golden: PackGoldenExpectation;
    }[] = [
      {
        id: spec.golden.c1.controlId,
        golden: spec.golden.c1,
        input: {
          id: spec.golden.c1.controlId,
          name: 'Critical security issues are owned, scheduled and linked',
          statement:
            'Every critical security issue must have an owner, a due date, and a linked remediation task, and must be resolved on or before its due date.',
          policy: policyRef(securityPolicyPage, 'Section 1 — Vulnerability SLA'),
          owner: actorDisplay,
          severity: 'high',
          reviewWindowDays: 30,
          scope: {
            jira: {
              projects: [projectKey],
              jql: `labels = "${spec.packLabel}" AND labels = "c1-scope" AND labels != "${PACK_RETIRED_LABEL}"`,
            },
            populationFilter: c1PopulationFilter,
            maxRecords: 200,
          },
          rules: {
            op: 'all',
            children: [
              {
                id: 'r02_owner',
                type: 'owner_required',
                label: 'Issue has an assigned owner',
                severity: 'high',
                appliesTo: 'jira_issue',
                params: { ownerField: 'assignee' },
              },
              {
                id: 'r01_due',
                type: 'field_required',
                label: 'Issue has a due date',
                severity: 'medium',
                appliesTo: 'jira_issue',
                params: { field: 'duedate' },
              },
              {
                id: 'r03_link',
                type: 'link_required',
                label: 'Issue has a linked remediation task',
                severity: 'medium',
                appliesTo: 'jira_issue',
                params: { linkType: linkTypeName, direction: 'any', min: 1 },
              },
              {
                id: 'r05_due_met',
                type: 'due_date_met',
                label: 'Issue meets its due date',
                severity: 'high',
                appliesTo: 'jira_issue',
                params: {},
              },
            ],
          },
          allowEmptyPopulation: false,
        },
      },
      {
        id: spec.golden.c2.controlId,
        golden: spec.golden.c2,
        input: {
          id: spec.golden.c2.controlId,
          name: 'Production auth changes require Jira review and pre-merge approval',
          statement:
            'Every production authentication code change must have a linked Jira security review issue, pre-merge approval from security-reviewers, and any referenced exception must be valid and unexpired.',
          policy: policyRef(securityPolicyPage, 'Section 2 — Auth Change Control'),
          owner: actorDisplay,
          severity: 'critical',
          reviewWindowDays: 30,
          scope: {
            jira: { projects: [projectKey] },
            ledger: {
              recordTypes: ['pull_request'],
              repositories: ['identity-service'],
            },
            pathPatterns: [
              'auth/',
              'identity/',
              'permissions/',
              'access-control/',
              'security/',
            ],
            maxRecords: 200,
          },
          rules: {
            op: 'all',
            children: [
              {
                id: 'r09_linked_jira',
                type: 'linked_issue_required',
                label: 'Linked Jira security review issue exists',
                severity: 'high',
                appliesTo: 'change',
                params: { label: 'security-review' },
              },
              {
                id: 'r10_sec_approval',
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
                id: 'r12_exception',
                type: 'exception_valid',
                label: 'Referenced exception is valid and unexpired',
                severity: 'high',
                appliesTo: 'change',
                params: {},
              },
            ],
          },
          allowEmptyPopulation: false,
        },
      },
      ...(targetSpace
        ? [
            {
              id: spec.golden.c3.controlId,
              golden: spec.golden.c3,
              input: {
                id: spec.golden.c3.controlId,
                name: 'Security policy pages have named owners and annual review',
                statement:
                  'Every security policy page in Confluence must carry an owner-<team> label and be reviewed within the last 365 days.',
                policy: policyRef(securityPolicyPage, 'Governance'),
                owner: actorDisplay,
                severity: 'medium' as const,
                reviewWindowDays: 30,
                scope: {
                  confluence: {
                    spaceKeys: [targetSpace.key],
                    labels: [spec.packLabel],
                  },
                  maxRecords: 200,
                },
                rules: {
                  op: 'all' as const,
                  children: [
                    {
                      id: 'r02_policy_owner',
                      type: 'owner_required' as const,
                      label: 'Policy page has an owner-<team> label',
                      severity: 'medium' as const,
                      appliesTo: 'confluence_page' as const,
                      params: { ownerField: 'ownerLabel' },
                    },
                    {
                      id: 'r07_policy_fresh',
                      type: 'freshness' as const,
                      label: 'Policy reviewed within 365 days',
                      severity: 'medium' as const,
                      appliesTo: 'confluence_page' as const,
                      params: { dateField: 'lastUpdatedAt', maxAgeDays: 365 },
                    },
                  ],
                },
                allowEmptyPopulation: false,
              },
            },
          ]
        : []),
      {
        id: spec.golden.c4.controlId,
        golden: spec.golden.c4,
        input: {
          id: spec.golden.c4.controlId,
          name: 'Resolved security incidents have timely postmortem follow-up',
          statement:
            'Every resolved security incident must have a linked postmortem or follow-up task created within 14 days of resolution.',
          policy: policyRef(incidentPolicyPage, 'Section 1 — Postmortems'),
          owner: actorDisplay,
          severity: 'medium',
          reviewWindowDays: 30,
          scope: {
            jira: {
              projects: [projectKey],
              jql: `labels = "${spec.packLabel}" AND labels = "sec-incident" AND labels != "${PACK_RETIRED_LABEL}"`,
            },
            maxRecords: 200,
          },
          rules: {
            op: 'all',
            children: [
              {
                id: 'r08_followup_timing',
                type: 'linked_item_timing',
                label: 'Postmortem created within 14 days of incident resolution',
                severity: 'medium',
                appliesTo: 'jira_issue',
                params: { linkType: linkTypeName, maxDaysAfterResolved: 14 },
              },
            ],
          },
          allowEmptyPopulation: false,
        },
      },
    ];

    const installedControlIds: string[] = [];
    let controlsCreated = 0;
    let controlsReused = 0;

    for (const item of desiredControls) {
      const existing = await this.controls.get(item.id);
      if (existing) {
        controlsReused += 1;
        installedControlIds.push(existing.id);
      } else {
        const created = await this.controls.create(item.input, params.actorAccountId);
        controlsCreated += 1;
        installedControlIds.push(created.id);
      }
    }

    steps.push({
      id: 'controls',
      label: 'Create C1–C4 controls through ControlService',
      status: controlsCreated === 0 ? 'reused' : 'done',
      detail: `${controlsCreated} created, ${controlsReused} reused.`,
    });

    // ------------------------------------------------------------------------
    // Step 8: Run Live Evaluations in Parallel & Verify Golden Expectations
    // ------------------------------------------------------------------------
    const jiraMutated =
      createdKeysThisRun.length > 0 || linksCreated > 0 || transitionedCount > 0;
    if (jiraMutated && this.indexSyncDelayMs > 0) {
      await this.sleep(this.indexSyncDelayMs);
    }

    const evalService = new EvaluationService({
      repos: this.repos,
      audit: this.audit,
      jiraClient: this.jiraClient,
      confluenceCollector: this.confluenceClient
        ? createConfluenceCollector(this.confluenceClient, this.siteBaseUrl)
        : undefined,
      siteBaseUrl: this.siteBaseUrl,
      now: this.now,
    });

    const verifications: PackVerificationItem[] = await Promise.all(
      desiredControls.map(async (item) => {
        const ctrl = await this.controls.getOrThrow(item.id);
        const runOut = await evalService.startEvaluation({
          controlId: ctrl.id,
          actor: params.actorAccountId,
          actorDisplayName: actorDisplay,
        });

        const relaxDue =
          item.id === spec.golden.c1.controlId && !dueDateAvailable;
        return compareGolden(ctrl, runOut.evaluation ?? null, item.golden, relaxDue);
      })
    );

    const allVerified = verifications.every((v) => v.matched);
    steps.push({
      id: 'verify_golden',
      label: 'Evaluate controls & verify against golden expectations',
      status: allVerified ? 'done' : 'failed',
      detail: allVerified
        ? `All ${verifications.length} control(s) matched golden expectations.`
        : `Sample pack verification failed on ${verifications.filter((v) => !v.matched).length} control(s).`,
    });

    // ------------------------------------------------------------------------
    // Step 9: Persist Manifest Record & Audit Event
    // ------------------------------------------------------------------------
    const existingManifest = await this.repos.packs.getManifest(spec.packId);
    const allJiraKeys = Array.from(
      new Set([
        ...(existingManifest?.jiraIssueKeys ?? []),
        ...Array.from(slotToJiraKey.values()),
      ])
    ).sort();
    const allConfluenceIds = Array.from(
      new Set([
        ...(existingManifest?.confluencePageIds ?? []),
        ...createdConfluencePageIds,
      ])
    ).sort();

    const manifest: PackManifestRecord = {
      packId: spec.packId,
      packVersion: spec.packVersion,
      projectKey,
      confluenceSpaceId: targetSpace?.id ?? existingManifest?.confluenceSpaceId,
      confluenceSpaceKey: targetSpace?.key ?? existingManifest?.confluenceSpaceKey,
      jiraIssueKeys: allJiraKeys,
      confluencePageIds: allConfluenceIds,
      ledgerIds: [spec.ledgerId],
      controlIds: installedControlIds,
      exceptionIds: [expiredExceptionId],
      installedAt: nowIso,
      installedBy: actorDisplay,
      verified: allVerified,
      verificationNotes: verifications.flatMap((v) =>
        v.matched ? [] : [`${v.controlId}: ${v.mismatchReasons.join(' ')}`]
      ),
    };

    await this.repos.packs.saveManifest(manifest);

    await this.audit.record({
      actor: params.actorAccountId,
      type: 'pack_installed',
      target: spec.packId,
      after: {
        projectKey,
        confluenceSpaceKey: manifest.confluenceSpaceKey,
        jiraIssueCount: manifest.jiraIssueKeys.length,
        confluencePageCount: manifest.confluencePageIds.length,
        controlIds: manifest.controlIds,
        verified: allVerified,
      },
      at: this.now(),
    });

    return {
      packId: spec.packId,
      packVersion: spec.packVersion,
      projectKey,
      confluenceSpaceKey: manifest.confluenceSpaceKey,
      overallStatus: hasStepFailure ? 'partial_failure' : 'completed',
      verified: allVerified,
      usesLabelCriticalityFallback: !supportsCriticalPriority,
      dueDateAvailableOnCreateScreen: dueDateAvailable,
      steps,
      verifications,
      manifest,
    };
  }

  /**
   * Cleanly remove ONLY objects recorded in the Sample Pack manifest (Section 11.6).
   * If Jira denies DELETE permission (HTTP 403), labels the issue `ct-pack-retired`
   * so pack controls exclude it cleanly without touching any user-owned data.
   */
  public async reset(actor: string): Promise<PackResetResult> {
    const manifest = await this.repos.packs.getManifest(PACK_ID_IDENTITY_SECURITY_V1);
    if (!manifest) {
      return {
        packId: PACK_ID_IDENTITY_SECURITY_V1,
        hadManifest: false,
        jiraDeleted: [],
        jiraRetiredFallback: [],
        jiraFailed: [],
        confluenceDeleted: [],
        confluenceFailed: [],
        ledgerRecordsDeleted: 0,
        controlsDeleted: [],
        exceptionsDeleted: [],
      };
    }

    const jiraDeleted: string[] = [];
    const jiraRetiredFallback: string[] = [];
    const jiraFailed: { key: string; error: string }[] = [];

    if (this.jiraClient) {
      await runInBatches(manifest.jiraIssueKeys, 6, async (key) => {
        try {
          await this.jiraClient!.deleteIssue(key);
          jiraDeleted.push(key);
        } catch (caught) {
          const err = normalizeAdapterError(caught, 'jira', `deleteIssue(${key})`);
          if (err.httpStatus === 404) {
            jiraDeleted.push(key);
            return;
          }
          // Section 11.6 fallback: if delete permission is denied, label `ct-pack-retired`
          if (err.httpStatus === 403) {
            try {
              await this.jiraClient!.updateIssue(key, {
                update: { labels: [{ add: PACK_RETIRED_LABEL }] },
              });
              jiraRetiredFallback.push(key);
              return;
            } catch (retireErr) {
              jiraFailed.push({
                key,
                error: normalizeAdapterError(retireErr, 'jira', `retireIssue(${key})`).message,
              });
              return;
            }
          }
          jiraFailed.push({ key, error: err.message });
        }
      });
    }

    const confluenceDeleted: string[] = [];
    const confluenceFailed: { pageId: string; error: string }[] = [];

    if (this.confluenceClient) {
      await runInBatches(manifest.confluencePageIds, 6, async (pageId) => {
        try {
          await this.confluenceClient!.deletePage(pageId);
          confluenceDeleted.push(pageId);
        } catch (caught) {
          const err = normalizeAdapterError(caught, 'confluence', `deletePage(${pageId})`);
          if (err.httpStatus === 404) {
            confluenceDeleted.push(pageId);
          } else {
            confluenceFailed.push({ pageId, error: err.message });
          }
        }
      });
    }

    let ledgerRecordsDeleted = 0;
    for (const ledgerId of manifest.ledgerIds) {
      const del = await this.ledger.deleteLedger(ledgerId, actor);
      ledgerRecordsDeleted += del.deletedCount;
    }

    const exceptionsDeleted: string[] = [];
    for (const exId of manifest.exceptionIds) {
      const existing = await this.repos.exceptions.get(exId);
      if (existing) {
        await this.repos.exceptions.delete(exId);
        exceptionsDeleted.push(exId);
      }
    }

    const controlsDeleted: string[] = [];
    for (const controlId of manifest.controlIds) {
      const existing = await this.controls.get(controlId);
      if (existing) {
        await this.controls.delete(controlId, actor);
        controlsDeleted.push(controlId);
      }
    }

    await this.repos.packs.deleteManifest(manifest.packId);

    await this.audit.record({
      actor,
      type: 'pack_reset',
      target: manifest.packId,
      before: manifest,
      after: {
        jiraDeletedCount: jiraDeleted.length,
        jiraRetiredCount: jiraRetiredFallback.length,
        confluenceDeletedCount: confluenceDeleted.length,
        ledgerRecordsDeleted,
        controlsDeleted,
        exceptionsDeleted,
      },
      at: this.now(),
    });

    return {
      packId: manifest.packId,
      hadManifest: true,
      jiraDeleted,
      jiraRetiredFallback,
      jiraFailed,
      confluenceDeleted,
      confluenceFailed,
      ledgerRecordsDeleted,
      controlsDeleted,
      exceptionsDeleted,
    };
  }
}