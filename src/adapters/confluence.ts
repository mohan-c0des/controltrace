/**
 * ControlTrace v3 — Live Confluence Evidence Adapter & Report Publisher (WP10A)
 *
 * Responsibilities (Sections 7.1, 8.2, 10 F09 & C3):
 * 1. Normalize Confluence REST v2 pages + labels into `ConfluencePageEvidence`
 *    with `provenance.mode = 'live'`, extracted `ownerLabel` (`owner:<name>`),
 *    safe length-bounded plain-text excerpts, and explicit `fieldsReadable`
 *    tracking (unreadable labels yield `unknown`, never `fail`).
 * 2. Collect bounded Confluence pages across configured spaces (`collectConfluenceEvidence`)
 *    and expose a ready-to-wire `ConfluenceCollectorFn` for `EvaluationService`
 *    so `C3` Policy Freshness & Ownership controls evaluate live Confluence pages.
 * 3. Discover accessible Confluence spaces & pages for the Control Builder
 *    policy picker and evidence publisher (`discoverConfluenceMetadata`).
 * 4. Render XSS-safe Confluence Storage Format XHTML evidence reports
 *    (`renderEvidenceReportStorageHtml`), supporting both first-time creation
 *    and dated Recheck History updates on the bound Confluence page (`F09`).
 * 5. Provide a `ConfluenceEvidencePublisherFn` factory so both standalone UI
 *    publishing and WP08 Two-Step Repair Plans (`confirm_repair_plan`) execute
 *    idempotent Confluence page creation/updates cleanly.
 */

import type {
  CollectionError,
  ConfluencePageEvidence,
  ConfluenceScope,
  Control,
  EvaluationDiff,
  EvaluationResult,
  ExceptionRecord,
  SourceCollectionStats,
  TriageDecision,
} from '../domain/types';
import {
  ConfluenceClient,
  type ConfluencePageDto,
  type ConfluenceSpaceDto,
} from '../integrations/confluenceClient';
import type {
  ConfluenceEvidencePageLink,
  ControlTraceRepositories,
} from '../storage/repo';
import type { ConfluenceCollectionOutput } from '../services/evaluation';
import type { ConfluenceEvidencePublisherFn } from '../services/remediation';
import type { IdempotencyService } from '../services/core';
import { READINESS_DISCLAIMER } from '../tools/contract';
import { normalizeAdapterError } from './errors';

// ============================================================================
// 1. Safe Text & XHTML Escaping Helpers (Prompt-Injection & XSS Defense)
// ============================================================================

const MAX_EXCERPT_CHARS = 300;
const RECHECK_HISTORY_MARKER = '<!-- controltrace-recheck-history -->';

/**
 * Strictly escape text for Confluence Storage Format XHTML so untrusted text
 * from Jira issues, PR titles, or user notes can never inject markup or break
 * Confluence's XML parser.
 */
export function escapeConfluenceXhtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Strip Confluence Storage Format XHTML tags into a bounded plain-text excerpt.
 */
export function stripStorageHtmlToExcerpt(
  storageHtml: string | undefined,
  maxChars = MAX_EXCERPT_CHARS
): string | undefined {
  if (!storageHtml || !storageHtml.trim()) return undefined;
  const plain = storageHtml
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();

  if (!plain) return undefined;
  if (plain.length <= maxChars) return plain;
  return `${plain.slice(0, maxChars - 3)}...`;
}

function norm(value: string | undefined | null): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

// ============================================================================
// 2. Raw Confluence v2 DTO -> Normalized ConfluencePageEvidence
// ============================================================================

export interface NormalizeConfluencePageOptions {
  spaceKey: string;
  capturedAt: string;
  labels?: readonly string[];
  labelsReadable?: boolean;
  sourceUrl?: string;
}

/**
 * Normalize a Confluence REST v2 page + label list into ControlTrace's
 * canonical `ConfluencePageEvidence`.
 */
export function normalizeConfluencePage(
  raw: ConfluencePageDto,
  options: NormalizeConfluencePageOptions
): ConfluencePageEvidence {
  const pageId = String(raw.id).trim();
  const labels = Array.from(
    new Set(
      (options.labels ?? [])
        .map((l) => l.trim())
        .filter(Boolean)
    )
  );

  // Confluence Cloud labels forbid colons, so support both `owner-<team>` (Cloud native)
  // and `owner:<team>` (legacy/imported).
  const ownerTag = labels.find((l) => {
    const lower = l.toLowerCase();
    return lower.startsWith('owner-') || lower.startsWith('owner:');
  });
  const ownerLabel = ownerTag
    ? ownerTag.slice(6).trim() || undefined
    : undefined;
  const ownerAccountId =
    (typeof raw.ownerId === 'string' && raw.ownerId.trim()) ||
    (typeof raw.version?.authorId === 'string' && raw.version.authorId.trim()) ||
    (typeof raw.authorId === 'string' && raw.authorId.trim()) ||
    undefined;

  const lastUpdatedAt =
    raw.version?.createdAt?.trim() ||
    raw.createdAt?.trim() ||
    '';

  const versionNumber =
    typeof raw.version?.number === 'number' && Number.isFinite(raw.version.number)
      ? raw.version.number
      : 1;

  const labelsReadable = options.labelsReadable ?? true;
  const fieldsReadable: Record<string, boolean> = {
    labels: labelsReadable,
    owner: labelsReadable || Boolean(ownerAccountId),
    ownerLabel: labelsReadable,
    lastUpdatedAt: Boolean(lastUpdatedAt),
  };

  return {
    id: `confluence:${pageId}`,
    kind: 'confluence_page',
    provenance: {
      mode: 'live',
      system: 'confluence',
      sourceId: pageId,
      sourceUrl: options.sourceUrl,
      capturedAt: options.capturedAt,
    },
    pageId,
    title: raw.title?.trim() || `Page ${pageId}`,
    spaceKey: options.spaceKey,
    labels,
    ownerAccountId,
    ownerLabel,
    lastUpdatedAt,
    versionNumber,
    excerpt: stripStorageHtmlToExcerpt(raw.body?.storage?.value),
    fieldsReadable,
  };
}

// ============================================================================
// 3. Bounded Multi-Space Confluence Evidence Collection (C3 Policy Controls)
// ============================================================================

export interface CollectConfluenceEvidenceParams {
  scope: ConfluenceScope;
  maxRecords?: number;
  pageSize?: number;
  maxPagesPerSpace?: number;
  capturedAt?: string;
  siteBaseUrl?: string;
}

export interface CollectConfluenceEvidenceResult {
  evidence: ConfluencePageEvidence[];
  stats: SourceCollectionStats;
  errors: CollectionError[];
  truncated: boolean;
}

/**
 * Collect live Confluence pages across all spaces listed in `scope.spaceKeys`.
 *
 * Guarantees:
 * - Resolves space keys to numeric `spaceId`s via Confluence REST v2.
 * - Fetches page labels per page; if a page's labels fail with a non-blocking
 *   error, marks `fieldsReadable.labels = false` so `owner_required` returns
 *   `unknown` instead of silently failing.
 * - Fails closed on blocking errors (401/403) without returning partial data.
 * - Reports `truncated: true` honestly whenever `maxRecords` or page caps stop
 *   cursor pagination early.
 */
export async function collectConfluenceEvidence(
  client: ConfluenceClient,
  params: CollectConfluenceEvidenceParams
): Promise<CollectConfluenceEvidenceResult> {
  const capturedAt = params.capturedAt ?? new Date().toISOString();
  const maxRecords = Math.max(1, Math.floor(params.maxRecords ?? 200));
  const pageSize = Math.max(1, Math.min(100, Math.floor(params.pageSize ?? 50)));
  const maxPagesPerSpace = Math.max(1, Math.floor(params.maxPagesPerSpace ?? 10));

  const requestedKeys = Array.from(
    new Set((params.scope.spaceKeys ?? []).map((k) => k.trim()).filter(Boolean))
  );

  if (requestedKeys.length === 0) {
    return {
      evidence: [],
      stats: {
        system: 'confluence',
        mode: 'live',
        matched: 0,
        collected: 0,
        pagesRead: 0,
        truncated: false,
        capturedAt,
      },
      errors: [
        {
          system: 'confluence',
          kind: 'query_failed',
          message: 'Confluence scope requires at least one space key.',
          required: true,
        },
      ],
      truncated: false,
    };
  }

  let spaces: ConfluenceSpaceDto[] = [];
  let responseBaseUrl: string | undefined;

  try {
    const spaceRes = await client.listSpaces({
      keys: requestedKeys,
      limit: Math.max(25, requestedKeys.length),
      status: 'current',
    });
    spaces = spaceRes.results;
    responseBaseUrl = spaceRes.baseUrl;
  } catch (caught) {
    const err = normalizeAdapterError(caught, 'confluence', 'collectConfluenceEvidence');
    return {
      evidence: [],
      stats: {
        system: 'confluence',
        mode: 'live',
        matched: 0,
        collected: 0,
        pagesRead: 0,
        truncated: false,
        capturedAt,
      },
      errors: [err.toCollectionError()],
      truncated: false,
    };
  }

  const foundKeySet = new Set(spaces.map((s) => norm(s.key)));
  const missingSpaceKeys = requestedKeys.filter((k) => !foundKeySet.has(norm(k)));

  const collected: ConfluencePageEvidence[] = [];
  const errors: CollectionError[] = [];
  let pagesRead = 0;
  let truncated = false;

  if (missingSpaceKeys.length > 0 && spaces.length === 0) {
    return {
      evidence: [],
      stats: {
        system: 'confluence',
        mode: 'live',
        matched: 0,
        collected: 0,
        pagesRead: 0,
        truncated: false,
        capturedAt,
      },
      errors: [
        {
          system: 'confluence',
          kind: 'source_unavailable',
          message: `Confluence space(s) not found or not accessible: ${missingSpaceKeys.join(', ')}.`,
          required: true,
        },
      ],
      truncated: false,
    };
  }

  for (const space of spaces) {
    if (collected.length >= maxRecords) {
      truncated = true;
      break;
    }

    let cursor: string | undefined;
    let spacePagesRead = 0;

    while (spacePagesRead < maxPagesPerSpace) {
      const remaining = maxRecords - collected.length;
      if (remaining <= 0) {
        truncated = true;
        break;
      }

      let pageBatch;
      try {
        pageBatch = await client.listPagesInSpace(space.id, {
          limit: Math.min(pageSize, remaining + 1),
          cursor,
          status: 'current',
          sort: '-modified-date',
        });
      } catch (caught) {
        const err = normalizeAdapterError(
          caught,
          'confluence',
          `listPagesInSpace(${space.key})`
        );
        if (
          err.kind === 'permission_denied' ||
          err.kind === 'authentication_failed'
        ) {
          return {
            evidence: [],
            stats: {
              system: 'confluence',
              mode: 'live',
              matched: 0,
              collected: 0,
              pagesRead,
              truncated: false,
              capturedAt,
            },
            errors: [err.toCollectionError()],
            truncated: false,
          };
        }
        errors.push(err.toCollectionError());
        break;
      }

      pagesRead += 1;
      spacePagesRead += 1;

      const batchResults = pageBatch.results;
      const hitCapInBatch = collected.length + batchResults.length > maxRecords;
      const toProcess = hitCapInBatch
        ? batchResults.slice(0, maxRecords - collected.length)
        : batchResults;

      for (const rawPage of toProcess) {
        let labelNames: string[] = [];
        let labelsReadable = true;
        try {
          const labelDtos = await client.getPageLabels(rawPage.id, { limit: 50 });
          labelNames = labelDtos.map((l) => l.name);
        } catch (caught) {
          const labelErr = normalizeAdapterError(
            caught,
            'confluence',
            `getPageLabels(${rawPage.id})`
          );
          if (
            labelErr.kind === 'permission_denied' ||
            labelErr.kind === 'authentication_failed'
          ) {
            labelsReadable = false;
          } else {
            labelsReadable = false;
          }
        }

        const sourceUrl = client.buildPageUrl({
          pageId: rawPage.id,
          spaceKey: space.key,
          webui: rawPage._links?.webui,
          responseBaseUrl: pageBatch.baseUrl ?? responseBaseUrl,
        });

        collected.push(
          normalizeConfluencePage(rawPage, {
            spaceKey: space.key,
            capturedAt,
            labels: labelNames,
            labelsReadable,
            sourceUrl,
          })
        );
      }

      if (hitCapInBatch) {
        truncated = true;
        break;
      }

      if (!pageBatch.nextCursor) {
        break;
      }

      cursor = pageBatch.nextCursor;
      if (collected.length >= maxRecords || spacePagesRead >= maxPagesPerSpace) {
        truncated = true;
        break;
      }
    }
  }

  const matched = truncated ? collected.length + 1 : collected.length;

  return {
    evidence: collected,
    stats: {
      system: 'confluence',
      mode: 'live',
      matched,
      collected: collected.length,
      pagesRead,
      truncated,
      capturedAt,
    },
    errors,
    truncated,
  };
}

/**
 * Create a `ConfluenceCollectorFn` compatible with `EvaluationService` so any
 * control targeting `confluence_page` rules (e.g., C3 policy ownership &
 * freshness) evaluates live Confluence pages transparently.
 */
export function createConfluenceCollector(
  client: ConfluenceClient,
  siteBaseUrl?: string
): (control: Control, capturedAt: string) => Promise<ConfluenceCollectionOutput> {
  return async (
    control: Control,
    capturedAt: string
  ): Promise<ConfluenceCollectionOutput> => {
    if (!control.scope.confluence) {
      return {
        evidence: [],
        stats: {
          system: 'confluence',
          mode: 'live',
          matched: 0,
          collected: 0,
          pagesRead: 0,
          truncated: false,
          capturedAt,
        },
        errors: [
          {
            system: 'confluence',
            kind: 'query_failed',
            message: 'Control targets Confluence pages but has no scope.confluence configured.',
            required: true,
          },
        ],
        truncated: false,
      };
    }

    const res = await collectConfluenceEvidence(client, {
      scope: control.scope.confluence,
      maxRecords: control.scope.maxRecords,
      capturedAt,
      siteBaseUrl,
    });

    return {
      evidence: res.evidence,
      stats: res.stats,
      errors: res.errors,
      truncated: res.truncated,
    };
  };
}

// ============================================================================
// 4. Confluence Space & Page Discovery (For Control Builder & Publisher UI)
// ============================================================================

export interface ConfluencePageSummary {
  id: string;
  title: string;
  spaceId: string;
  spaceKey: string;
  versionNumber: number;
  lastUpdatedAt?: string;
  url?: string;
}

export interface ConfluenceMetadataBundle {
  spaces: ConfluenceSpaceDto[];
  pages: ConfluencePageSummary[];
}

/**
 * Discover accessible Confluence spaces and (optionally) recent pages in a
 * selected space so users can pick policy sources or evidence target spaces.
 */
export async function discoverConfluenceMetadata(
  client: ConfluenceClient,
  spaceKey?: string
): Promise<ConfluenceMetadataBundle> {
  const spacePage = await client.listSpaces({ limit: 50, status: 'current' });
  const spaces = spacePage.results;

  let pages: ConfluencePageSummary[] = [];
  if (spaceKey && spaceKey.trim()) {
    const matchedSpace = spaces.find((s) => norm(s.key) === norm(spaceKey));
    if (matchedSpace) {
      const pageList = await client.listPagesInSpace(matchedSpace.id, {
        limit: 50,
        status: 'current',
        sort: '-modified-date',
      });
      pages = pageList.results.map((p) => ({
        id: p.id,
        title: p.title,
        spaceId: p.spaceId,
        spaceKey: matchedSpace.key,
        versionNumber: p.version?.number ?? 1,
        lastUpdatedAt: p.version?.createdAt ?? p.createdAt,
        url: client.buildPageUrl({
          pageId: p.id,
          spaceKey: matchedSpace.key,
          webui: p._links?.webui,
          responseBaseUrl: pageList.baseUrl ?? spacePage.baseUrl,
        }),
      }));
    }
  }

  return { spaces, pages };
}

// ============================================================================
// 5. Confluence Storage Format XHTML Evidence Report Renderer (F09)
// ============================================================================

export interface RenderEvidenceReportParams {
  control: Control;
  evaluation: EvaluationResult;
  authorizedBy: string;
  publishedAt: string;
  diff?: EvaluationDiff | null;
  exceptions?: readonly ExceptionRecord[];
  triage?: Record<string, TriageDecision>;
  remediationNote?: string;
}

function formatStateLabel(state: EvaluationResult['state']): string {
  switch (state) {
    case 'ready_for_review':
      return 'Ready for review';
    case 'at_risk':
      return 'At risk';
    case 'degraded':
      return 'Degraded';
    case 'blocked':
      return 'Blocked';
    case 'insufficient_evidence':
      return 'Insufficient evidence';
  }
}

function renderRecheckEntryHtml(params: RenderEvidenceReportParams): string {
  const { evaluation, authorizedBy, publishedAt, diff, remediationNote } = params;
  const diffHtml = diff
    ? `<p><strong>Recheck Diff:</strong> ${escapeConfluenceXhtml(formatStateLabel(diff.stateFrom))} &rarr; ${escapeConfluenceXhtml(formatStateLabel(diff.stateTo))} (Resolved: ${diff.resolved.length}, Introduced: ${diff.introduced.length}, Unchanged: ${diff.unchanged})</p>`
    : '';
  const noteHtml = remediationNote?.trim()
    ? `<p><strong>Operator Note:</strong> ${escapeConfluenceXhtml(remediationNote.trim())}</p>`
    : '';

  return [
    `<h3>Evaluation Run: ${escapeConfluenceXhtml(evaluation.id)} (${escapeConfluenceXhtml(publishedAt)})</h3>`,
    `<p><strong>State:</strong> ${escapeConfluenceXhtml(formatStateLabel(evaluation.state))} | <strong>Confidence:</strong> ${escapeConfluenceXhtml(evaluation.confidence)} | <strong>Priority:</strong> ${escapeConfluenceXhtml(evaluation.priority)} | <strong>Published By:</strong> ${escapeConfluenceXhtml(authorizedBy)}</p>`,
    `<p><strong>Counts:</strong> Passed ${evaluation.counts.passed}, Failed ${evaluation.counts.failed}, Unknown ${evaluation.counts.unknown}, N/A ${evaluation.counts.notApplicable} (Evaluated ${evaluation.scopeSummary.evaluated} of ${evaluation.scopeSummary.matched} matched${evaluation.scopeSummary.truncated ? ' — TRUNCATED' : ''})</p>`,
    diffHtml,
    noteHtml,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Render a complete, audit-ready Confluence Storage Format XHTML evidence report.
 * Every user/evidence string is strictly XML-escaped.
 */
export function renderEvidenceReportStorageHtml(
  params: RenderEvidenceReportParams
): string {
  const { control, evaluation, authorizedBy, publishedAt, exceptions = [], triage = {} } = params;

  const confidenceReasonsHtml = evaluation.confidenceReasons
    .map((r) => `<li>${escapeConfluenceXhtml(r)}</li>`)
    .join('');

  const sourcesRowsHtml =
    evaluation.scopeSummary.sources.length > 0
      ? evaluation.scopeSummary.sources
          .map(
            (s) =>
              `<tr><td>${escapeConfluenceXhtml(s.system)}</td><td>${escapeConfluenceXhtml(s.mode)}</td><td>${s.count}</td><td>${escapeConfluenceXhtml(s.capturedAt)}</td></tr>`
          )
          .join('')
      : '<tr><td colspan="4">No source telemetry recorded.</td></tr>';

  const findingsRowsHtml =
    evaluation.findings.length > 0
      ? evaluation.findings
          .slice(0, 100)
          .map((f) => {
            const citations = f.refs
              .map((ref) =>
                ref.url
                  ? `<a href="${escapeConfluenceXhtml(ref.url)}">${escapeConfluenceXhtml(ref.sourceId)}</a>`
                  : escapeConfluenceXhtml(ref.sourceId)
              )
              .join(', ');
            const tri = triage[f.key];
            const triageNote = tri
              ? ` (${escapeConfluenceXhtml(tri.decision)}${tri.expiresAt ? ` exp ${escapeConfluenceXhtml(tri.expiresAt)}` : ''})`
              : '';
            return `<tr><td>${escapeConfluenceXhtml(f.severity.toUpperCase())}</td><td>${escapeConfluenceXhtml(f.title)}</td><td>${escapeConfluenceXhtml(f.explanation)}</td><td>${escapeConfluenceXhtml(f.status)}${triageNote}</td><td>${citations || '&mdash;'}</td></tr>`;
          })
          .join('')
      : '<tr><td colspan="5">No failing or unknown checks in this evaluation.</td></tr>';

  const exceptionsRowsHtml =
    exceptions.length > 0
      ? exceptions
          .map(
            (ex) =>
              `<tr><td>${escapeConfluenceXhtml(ex.id)}</td><td>${escapeConfluenceXhtml(ex.status)}</td><td>${escapeConfluenceXhtml(ex.owner ?? '')}</td><td>${escapeConfluenceXhtml(ex.approver ?? 'Pending')}</td><td>${escapeConfluenceXhtml(ex.expiresAt)}</td><td>${escapeConfluenceXhtml(ex.reason)}</td></tr>`
          )
          .join('')
      : '<tr><td colspan="6">No exceptions recorded for this control.</td></tr>';

  const policyHtml = control.policy
    ? `<p><strong>Linked Policy Source:</strong> <a href="${escapeConfluenceXhtml(control.policy.url)}">${escapeConfluenceXhtml(control.policy.title ?? control.policy.pageId)}</a>${control.policy.section ? ` (${escapeConfluenceXhtml(control.policy.section)})` : ''}</p>`
    : '';

  const permHtml = evaluation.scopeSummary.permissionNote
    ? `<p><em>${escapeConfluenceXhtml(evaluation.scopeSummary.permissionNote)}</em></p>`
    : '';

  return [
    `<p><strong>Readiness Notice:</strong> ${escapeConfluenceXhtml(READINESS_DISCLAIMER)}</p>`,
    `<h2>Control Summary</h2>`,
    `<table><tbody>`,
    `<tr><th>Control</th><td>${escapeConfluenceXhtml(control.name)} (<code>${escapeConfluenceXhtml(control.id)}</code> v${control.version})</td></tr>`,
    `<tr><th>Statement</th><td>${escapeConfluenceXhtml(control.statement)}</td></tr>`,
    `<tr><th>Owner</th><td>${escapeConfluenceXhtml(control.owner ?? 'Unassigned')}</td></tr>`,
    `<tr><th>Latest Evaluation</th><td><code>${escapeConfluenceXhtml(evaluation.id)}</code> at ${escapeConfluenceXhtml(evaluation.evaluatedAt)} (published ${escapeConfluenceXhtml(publishedAt)} by ${escapeConfluenceXhtml(authorizedBy)})</td></tr>`,
    `<tr><th>Assurance State</th><td><strong>${escapeConfluenceXhtml(formatStateLabel(evaluation.state))}</strong></td></tr>`,
    `<tr><th>Evidence Confidence</th><td><strong>${escapeConfluenceXhtml(evaluation.confidence)}</strong></td></tr>`,
    `<tr><th>Priority Band</th><td><strong>${escapeConfluenceXhtml(evaluation.priority)}</strong></td></tr>`,
    `<tr><th>Counts</th><td>Passed: ${evaluation.counts.passed} | Failed: ${evaluation.counts.failed} | Unknown: ${evaluation.counts.unknown} | N/A: ${evaluation.counts.notApplicable}</td></tr>`,
    `</tbody></table>`,
    policyHtml,
    permHtml,
    `<h3>Confidence Reasoning</h3>`,
    `<ul>${confidenceReasonsHtml}</ul>`,
    `<h2>Evidence Sources &amp; Provenance</h2>`,
    `<table><thead><tr><th>System</th><th>Mode</th><th>Records</th><th>Captured At</th></tr></thead><tbody>${sourcesRowsHtml}</tbody></table>`,
    `<h2>Findings (${evaluation.findings.length})</h2>`,
    `<table><thead><tr><th>Severity</th><th>Finding</th><th>Explanation</th><th>Status</th><th>Citations</th></tr></thead><tbody>${findingsRowsHtml}</tbody></table>`,
    `<h2>Control Exceptions (${exceptions.length})</h2>`,
    `<table><thead><tr><th>ID</th><th>Status</th><th>Owner</th><th>Approver</th><th>Expires</th><th>Reason</th></tr></thead><tbody>${exceptionsRowsHtml}</tbody></table>`,
    `<h2>Recheck &amp; Publication History</h2>`,
    RECHECK_HISTORY_MARKER,
    renderRecheckEntryHtml(params),
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Refresh the top summary sections of a bound Confluence evidence page while
 * preserving earlier dated Recheck History entries underneath the history marker.
 */
export function buildUpdatedEvidenceReportHtml(
  existingStorageHtml: string | undefined,
  params: RenderEvidenceReportParams
): string {
  const freshFull = renderEvidenceReportStorageHtml(params);
  if (!existingStorageHtml || !existingStorageHtml.includes(RECHECK_HISTORY_MARKER)) {
    return freshFull;
  }

  const markerIdx = existingStorageHtml.indexOf(RECHECK_HISTORY_MARKER);
  const previousHistory = existingStorageHtml
    .slice(markerIdx + RECHECK_HISTORY_MARKER.length)
    .trim();

  if (!previousHistory) {
    return freshFull;
  }

  return `${freshFull}\n<hr />\n${previousHistory}`;
}

// ============================================================================
// 6. Idempotent Evidence Page Publisher (Standalone & WP08 Repair Plan Hook)
// ============================================================================

export interface PublishControlEvidenceParams {
  controlId: string;
  evaluationId?: string;
  spaceKey?: string;
  actor: string;
  note?: string;
}

export interface PublishedConfluencePageResult {
  action: 'created' | 'updated' | 'reused';
  link: ConfluenceEvidencePageLink;
}

export class ConfluenceEvidenceService {
  private readonly repos: ControlTraceRepositories;
  private readonly idempotency: IdempotencyService;
  private readonly client: ConfluenceClient;
  private readonly now: () => string;

  constructor(params: {
    repos: ControlTraceRepositories;
    idempotency: IdempotencyService;
    client: ConfluenceClient;
    now?: () => string;
  }) {
    this.repos = params.repos;
    this.idempotency = params.idempotency;
    this.client = params.client;
    this.now = params.now ?? (() => new Date().toISOString());
  }

  private async resolveTargetSpace(
    preferredSpaceKey?: string
  ): Promise<ConfluenceSpaceDto> {
    if (preferredSpaceKey && preferredSpaceKey.trim()) {
      const byKey = await this.client.listSpaces({
        keys: [preferredSpaceKey.trim()],
        limit: 5,
        status: 'current',
      });
      if (byKey.results[0]) return byKey.results[0];
      throw new Error(
        `Confluence space "${preferredSpaceKey}" was not found or is not accessible.`
      );
    }

    const list = await this.client.listSpaces({ limit: 10, status: 'current' });
    const first = list.results[0];
    if (!first) {
      throw new Error(
        'No accessible Confluence space found to publish the evidence report.'
      );
    }
    return first;
  }

  /**
   * Publish or update the dated Confluence evidence page for a control's
   * evaluation. Strictly idempotent per `(controlId, evaluationId, spaceKey)`
   * and preserves prior Recheck History entries when updating a bound page.
   */
  public async publishForControl(
    params: PublishControlEvidenceParams
  ): Promise<PublishedConfluencePageResult> {
    const control = await this.repos.controls.get(params.controlId);
    if (!control) {
      throw new Error(`Control "${params.controlId}" not found.`);
    }

    const evaluation = params.evaluationId
      ? await this.repos.evaluations.getById(control.id, params.evaluationId)
      : await this.repos.evaluations.getLatest(control.id);
    if (!evaluation) {
      throw new Error(
        `No evaluation found for control "${control.id}". Run an evaluation before publishing to Confluence.`
      );
    }

    const [existingLink, prevEval, exceptions, triage] = await Promise.all([
      this.repos.actions.getEvidencePageLink(control.id),
      this.repos.evaluations.getPrevious(control.id, evaluation.id),
      this.repos.exceptions.list(control.id),
      this.repos.triage.listMap(control.id),
    ]);

    const diff: EvaluationDiff | null = prevEval
      ? (await import('../domain/evaluator')).diffEvaluations(prevEval, evaluation)
      : null;

    const targetSpaceKey =
      params.spaceKey?.trim() ||
      existingLink?.spaceKey ||
      control.scope.confluence?.spaceKeys[0];

    // Keep idempotency key stable per (controlId, evaluationId, spaceKey) so
    // repeated publish clicks for the same evaluation return 'reused' with zero
    // extra Confluence writes, while new evaluations update the bound page.
    const actionType = 'confluence_page' as const;
    const targetScope = `space:${targetSpaceKey ?? 'default'}`;

    let latestLink: ConfluenceEvidencePageLink | null = existingLink;
    let actionKind: 'created' | 'updated' = existingLink ? 'updated' : 'created';

    const outcome = await this.idempotency.execute(
      {
        controlId: control.id,
        evaluationId: evaluation.id,
        actionType,
        targetScope,
        actor: params.actor,
        system: 'confluence',
      },
      async () => {
        const publishedAt = this.now();
        const renderParams: RenderEvidenceReportParams = {
          control,
          evaluation,
          authorizedBy: params.actor,
          publishedAt,
          diff,
          exceptions,
          triage,
          remediationNote: params.note,
        };

        // If a bound page already exists, fetch its latest version & body and update it.
        if (existingLink) {
          try {
            const currentPage = await this.client.getPage(existingLink.pageId, {
              bodyFormat: 'storage',
            });
            const nextVersion = (currentPage.version?.number ?? existingLink.versionNumber) + 1;
            const title = `ControlTrace Evidence — ${control.name}`;
            const updatedHtml = buildUpdatedEvidenceReportHtml(
              currentPage.body?.storage?.value,
              renderParams
            );

            const updated = await this.client.updatePage({
              pageId: existingLink.pageId,
              title,
              versionNumber: nextVersion,
              storageHtml: updatedHtml,
              versionMessage: `ControlTrace evaluation ${evaluation.id} (${evaluation.state})`,
            });

            const url =
              this.client.buildPageUrl({
                pageId: updated.id,
                spaceKey: existingLink.spaceKey,
                webui: updated._links?.webui,
              }) ?? existingLink.url;

            latestLink = {
              ...existingLink,
              title: updated.title || title,
              url,
              versionNumber: updated.version?.number ?? nextVersion,
              updatedAt: publishedAt,
            };
            actionKind = 'updated';
            await this.repos.actions.saveEvidencePageLink(latestLink);

            return { targetId: updated.id, targetUrl: url };
          } catch (caught) {
            const err = normalizeAdapterError(caught, 'confluence', 'updateEvidencePage');
            // Only fall back to creating a fresh page if the old page was deleted (HTTP 404).
            if (err.httpStatus !== 404) {
              throw err;
            }
          }
        }

        // First-time creation (or recreated after 404)
        const space = await this.resolveTargetSpace(targetSpaceKey);
        const title = `ControlTrace Evidence — ${control.name}`;
        const storageHtml = renderEvidenceReportStorageHtml(renderParams);

        const created = await this.client.createPage({
          spaceId: space.id,
          title,
          storageHtml,
          status: 'current',
        });

        // Tag with discoverable ControlTrace labels (best-effort; never fails page creation)
        try {
          await this.client.addPageLabels(created.id, [
            'controltrace-evidence',
            `control-${control.id.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`,
          ]);
        } catch {
          // Non-fatal if site restricts label API separately.
        }

        const url =
          this.client.buildPageUrl({
            pageId: created.id,
            spaceKey: space.key,
            webui: created._links?.webui,
          }) ?? '';

        latestLink = {
          controlId: control.id,
          pageId: created.id,
          spaceId: space.id,
          spaceKey: space.key,
          title: created.title || title,
          url,
          versionNumber: created.version?.number ?? 1,
          createdAt: publishedAt,
          updatedAt: publishedAt,
        };
        actionKind = 'created';
        await this.repos.actions.saveEvidencePageLink(latestLink);

        return { targetId: created.id, targetUrl: url };
      }
    );

    if (outcome.record.status === 'failed') {
      throw new Error(outcome.record.error || 'Confluence evidence publish failed.');
    }

    const finalLink =
      latestLink ?? (await this.repos.actions.getEvidencePageLink(control.id));
    if (!finalLink) {
      throw new Error('Confluence page link was not persisted after publish.');
    }

    return {
      action: outcome.reused ? 'reused' : actionKind,
      link: finalLink,
    };
  }

  /**
   * Expose a `ConfluenceEvidencePublisherFn` hook compatible with WP08's
   * `RemediationService` so `confirm_repair_plan` publishes Confluence pages
   * seamlessly when included in a Two-Step Repair Plan.
   */
  public asRepairPlanPublisher(): ConfluenceEvidencePublisherFn {
    return async ({ control, evaluation, action, draft, authorizedBy }) => {
      const spaceKey = action.targetSpaceKey ?? draft.targetSpaceKey;
      const res = await this.publishForControl({
        controlId: control.id,
        evaluationId: evaluation.id,
        spaceKey,
        actor: authorizedBy,
      });
      return {
        targetId: res.link.pageId,
        targetUrl: res.link.url || undefined,
      };
    };
  }
}