/**
 * ControlTrace v3 — Live Jira Cloud Evidence Adapter (WP04C)
 *
 * Responsibilities (Sections 7.1, 8.1, 10 F02 & WP04):
 * 1. Build bounded, validated JQL queries from a `JiraScope`.
 * 2. Fetch Jira issues page-by-page via `POST /rest/api/3/search/jql`
 *    (`nextPageToken`) for both synchronous small scopes and async queue jobs.
 * 3. Normalize raw Jira REST v3 issue payloads into `JiraIssueEvidence` with
 *    live provenance and explicit `fieldsReadable` flags (so missing/unreadable
 *    fields yield `unknown` in the evaluator, never `fail` or `pass`).
 * 4. Enforce data minimization (never fetch or retain descriptions, comments,
 *    or raw attachments) and report truncation or errors honestly.
 * 5. Provide candidate scope preview (`previewJiraScope`) and Jira metadata
 *    discovery (`discoverJiraMetadata`) for the Scope Setup and Control Builder.
 */

import { evaluatePredicates } from '../domain/logic4';
import type {
  CollectionError,
  JiraIssueEvidence,
  JiraIssueLink,
  JiraScope,
  Predicate,
  SourceCollectionStats,
} from '../domain/types';
import {
  JiraClient,
  assertValidIssueKey,
  assertValidProjectKey,
  type JiraFieldMetaDto,
  type JiraIssueLinkTypeDto,
  type JiraIssueTypeMetaDto,
  type JiraProjectDto,
  type RawJiraIssueDto,
  type RawJiraIssueLinkDto,
} from '../integrations/jiraClient';
import { AdapterError, normalizeAdapterError } from './errors';

// ============================================================================
// 1. Minimal Field Set & Input Helpers (Data Minimization — Layer 3)
// ============================================================================

/**
 * Minimal Jira REST v3 fields requested during evidence collection.
 * Deliberately excludes `description`, `comment`, and `attachment`.
 */
export const DEFAULT_JIRA_EVIDENCE_FIELDS: readonly string[] = [
  'summary',
  'project',
  'issuetype',
  'status',
  'priority',
  'labels',
  'components',
  'assignee',
  'reporter',
  'duedate',
  'created',
  'resolutiondate',
  'statuscategorychangedate',
  'updated',
  'issuelinks',
] as const;

const SAFE_FIELD_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;
const DISALLOWED_HEAVY_FIELDS = new Set(['description', 'comment', 'attachment', 'worklog']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapeJqlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function normalizeJiraFieldList(extraFields?: readonly string[]): string[] {
  const out = new Set<string>(DEFAULT_JIRA_EVIDENCE_FIELDS);
  if (extraFields) {
    for (const raw of extraFields) {
      const trimmed = raw.trim();
      if (
        trimmed &&
        SAFE_FIELD_NAME_RE.test(trimmed) &&
        !DISALLOWED_HEAVY_FIELDS.has(trimmed.toLowerCase())
      ) {
        out.add(trimmed);
      }
    }
  }
  return Array.from(out);
}

function formatJqlDateBound(rawDate: string, label: string): string {
  const trimmed = rawDate.trim();
  if (!SAFE_DATE_RE.test(trimmed)) {
    throw new AdapterError({
      system: 'jira',
      kind: 'query_failed',
      message: `Invalid Jira scope ${label} date "${rawDate}". Expected YYYY-MM-DD or ISO-8601.`,
    });
  }
  // Jira JQL accepts "YYYY-MM-DD" or "YYYY-MM-DD HH:mm" reliably across sites.
  const dateOnly = trimmed.slice(0, 10);
  return `"${dateOnly}"`;
}

// ============================================================================
// 2. Bounded JQL Scope Builder (F02)
// ============================================================================

/**
 * Split a user-provided JQL string into its filter expression and optional
 * trailing `ORDER BY ...` clause so scope clauses can be combined cleanly.
 */
function splitTrailingOrderBy(rawJql: string): { filter: string; orderBy?: string } {
  const trimmed = rawJql.trim();
  if (!trimmed) return { filter: '' };

  const match = trimmed.match(/^(.*?)\s+(order\s+by\s+.+)$/i);
  if (match) {
    return {
      filter: (match[1] ?? '').trim(),
      orderBy: (match[2] ?? '').trim(),
    };
  }
  return { filter: trimmed };
}

/**
 * Build a deterministic, validated Jira JQL query from a `JiraScope`.
 * Project keys are strictly validated; user-supplied JQL is passed only to
 * Jira's own `/rest/api/3/search/jql` parser.
 */
export function buildJqlFromJiraScope(scope: JiraScope): string {
  const clauses: string[] = [];

  if (scope.projects && scope.projects.length > 0) {
    const validProjects = Array.from(
      new Set(scope.projects.map((p) => assertValidProjectKey(p)))
    ).sort();
    clauses.push(`project in (${validProjects.map((k) => `"${k}"`).join(', ')})`);
  }

  if (scope.issueTypes && scope.issueTypes.length > 0) {
    const cleanedTypes = Array.from(
      new Set(scope.issueTypes.map((t) => t.trim()).filter(Boolean))
    );
    if (cleanedTypes.length > 0) {
      clauses.push(
        `issuetype in (${cleanedTypes.map((t) => `"${escapeJqlString(t)}"`).join(', ')})`
      );
    }
  }

  const dateField = scope.dateField ?? 'created';
  if (scope.from) {
    clauses.push(`${dateField} >= ${formatJqlDateBound(scope.from, 'from')}`);
  }
  if (scope.to) {
    clauses.push(`${dateField} <= ${formatJqlDateBound(scope.to, 'to')}`);
  }

  let orderBy = 'ORDER BY created DESC';
  if (scope.jql && scope.jql.trim()) {
    const split = splitTrailingOrderBy(scope.jql);
    if (split.filter) {
      clauses.push(`(${split.filter})`);
    }
    if (split.orderBy) {
      orderBy = split.orderBy;
    }
  }

  if (clauses.length === 0) {
    throw new AdapterError({
      system: 'jira',
      kind: 'query_failed',
      message: 'Jira scope requires at least one project or JQL filter to prevent unbounded queries.',
    });
  }

  return `${clauses.join(' AND ')} ${orderBy}`;
}

// ============================================================================
// 3. Raw Jira v3 DTO -> Normalized JiraIssueEvidence
// ============================================================================

function mapStatusCategory(rawKey: unknown): JiraIssueEvidence['statusCategory'] {
  if (typeof rawKey !== 'string') return 'todo';
  const lower = rawKey.trim().toLowerCase();
  if (lower === 'done') return 'done';
  if (lower === 'indeterminate') return 'inprogress';
  return 'todo';
}

function readUserIdentifier(rawUser: unknown): { label?: string; accountId?: string } {
  if (!isRecord(rawUser)) return {};
  const displayName =
    typeof rawUser.displayName === 'string' && rawUser.displayName.trim()
      ? rawUser.displayName.trim()
      : undefined;
  const accountId =
    typeof rawUser.accountId === 'string' && rawUser.accountId.trim()
      ? rawUser.accountId.trim()
      : undefined;
  return {
    label: displayName ?? accountId,
    accountId,
  };
}

function normalizeIssueLink(rawLink: RawJiraIssueLinkDto): JiraIssueLink | null {
  const linkType = rawLink.type?.name?.trim() || 'Relates';

  if (rawLink.outwardIssue?.key) {
    const f = rawLink.outwardIssue.fields;
    return {
      type: linkType,
      direction: 'out',
      key: rawLink.outwardIssue.key.toUpperCase(),
      issueType: f?.issuetype?.name,
      createdAt: f?.created,
      statusCategory: f?.status?.statusCategory?.key
        ? mapStatusCategory(f.status.statusCategory.key)
        : undefined,
    };
  }

  if (rawLink.inwardIssue?.key) {
    const f = rawLink.inwardIssue.fields;
    return {
      type: linkType,
      direction: 'in',
      key: rawLink.inwardIssue.key.toUpperCase(),
      issueType: f?.issuetype?.name,
      createdAt: f?.created,
      statusCategory: f?.status?.statusCategory?.key
        ? mapStatusCategory(f.status.statusCategory.key)
        : undefined,
    };
  }

  return null;
}

function toNormalizedFieldValue(
  rawValue: unknown
): string | number | boolean | string[] | null | undefined {
  if (rawValue === null || rawValue === undefined) return rawValue;
  if (typeof rawValue === 'string' || typeof rawValue === 'number' || typeof rawValue === 'boolean') {
    return rawValue;
  }
  if (Array.isArray(rawValue)) {
    const flat: string[] = [];
    for (const item of rawValue) {
      if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
        flat.push(String(item));
      } else if (isRecord(item)) {
        const candidate = item.name ?? item.value ?? item.displayName ?? item.accountId ?? item.id;
        if (typeof candidate === 'string' && candidate.trim()) {
          flat.push(candidate.trim());
        }
      }
    }
    return flat;
  }
  if (isRecord(rawValue)) {
    const candidate =
      rawValue.displayName ?? rawValue.name ?? rawValue.value ?? rawValue.accountId ?? rawValue.key;
    if (typeof candidate === 'string') return candidate;
  }
  return undefined;
}

export interface NormalizeJiraIssueOptions {
  capturedAt: string;
  requestedFields?: readonly string[];
  siteBaseUrl?: string;
}

/**
 * Normalize a raw Jira REST v3 issue object into ControlTrace's canonical
 * `JiraIssueEvidence` format with explicit `fieldsReadable` tracking.
 */
export function normalizeJiraIssue(
  raw: RawJiraIssueDto,
  options: NormalizeJiraIssueOptions
): JiraIssueEvidence {
  const key = raw.key.trim().toUpperCase();
  const rawFields = isRecord(raw.fields) ? raw.fields : {};
  const hasField = (name: string): boolean =>
    Object.prototype.hasOwnProperty.call(rawFields, name);

  const projectObj = isRecord(rawFields.project) ? rawFields.project : undefined;
  const projectKey =
    typeof projectObj?.key === 'string' && projectObj.key.trim()
      ? projectObj.key.trim().toUpperCase()
      : key.split('-')[0] ?? 'UNKNOWN';

  const issueTypeObj = isRecord(rawFields.issuetype) ? rawFields.issuetype : undefined;
  const issueType =
    typeof issueTypeObj?.name === 'string' && issueTypeObj.name.trim()
      ? issueTypeObj.name.trim()
      : 'Issue';

  const summary =
    typeof rawFields.summary === 'string' ? rawFields.summary.trim() : '';

  const statusObj = isRecord(rawFields.status) ? rawFields.status : undefined;
  const status = typeof statusObj?.name === 'string' ? statusObj.name.trim() : '';
  const statusCatObj = isRecord(statusObj?.statusCategory)
    ? statusObj.statusCategory
    : undefined;
  const statusCategory = mapStatusCategory(statusCatObj?.key);

  const priorityObj = isRecord(rawFields.priority) ? rawFields.priority : undefined;
  const priority =
    typeof priorityObj?.name === 'string' && priorityObj.name.trim()
      ? priorityObj.name.trim()
      : undefined;

  const labels = Array.isArray(rawFields.labels)
    ? rawFields.labels.filter((l): l is string => typeof l === 'string')
    : [];

  const components = Array.isArray(rawFields.components)
    ? rawFields.components
        .map((c) => (isRecord(c) && typeof c.name === 'string' ? c.name.trim() : ''))
        .filter(Boolean)
    : [];

  const assigneeInfo = readUserIdentifier(rawFields.assignee);
  const reporterInfo = readUserIdentifier(rawFields.reporter);

  const dueDate =
    typeof rawFields.duedate === 'string' && rawFields.duedate.trim()
      ? rawFields.duedate.trim()
      : undefined;
  const createdAt =
    typeof rawFields.created === 'string' && rawFields.created.trim()
      ? rawFields.created.trim()
      : undefined;
  // Team-managed Jira Cloud projects often leave `resolutiondate` null when moving
  // an issue to Done, but always record the exact `statuscategorychangedate`.
  const resolvedAt =
    (typeof rawFields.resolutiondate === 'string' && rawFields.resolutiondate.trim()
      ? rawFields.resolutiondate.trim()
      : undefined) ??
    (statusCategory === 'done' &&
    typeof rawFields.statuscategorychangedate === 'string' &&
    rawFields.statuscategorychangedate.trim()
      ? rawFields.statuscategorychangedate.trim()
      : undefined);
  const updatedAt =
    typeof rawFields.updated === 'string' && rawFields.updated.trim()
      ? rawFields.updated.trim()
      : undefined;

  const rawLinks = Array.isArray(rawFields.issuelinks)
    ? (rawFields.issuelinks as RawJiraIssueLinkDto[])
    : [];
  const links: JiraIssueLink[] = [];
  for (const rawLink of rawLinks) {
    const normalized = normalizeIssueLink(rawLink);
    if (normalized) links.push(normalized);
  }

  // Copy minimal normalized custom/system field values while excluding heavy text.
  const fields: JiraIssueEvidence['fields'] = {};
  for (const [fieldKey, rawVal] of Object.entries(rawFields)) {
    if (DISALLOWED_HEAVY_FIELDS.has(fieldKey.toLowerCase())) continue;
    const normalizedVal = toNormalizedFieldValue(rawVal);
    if (normalizedVal !== undefined) {
      fields[fieldKey] = normalizedVal;
    }
  }
  if (assigneeInfo.accountId) {
    fields.assigneeAccountId = assigneeInfo.accountId;
  }

  // Build explicit field-readability map: if a requested field was omitted by
  // Jira (not present on screen or hidden by field configuration), mark false
  // so domain rules return `unknown` rather than falsely failing.
  const fieldsReadable: Record<string, boolean> = {};
  const requested = options.requestedFields ?? DEFAULT_JIRA_EVIDENCE_FIELDS;
  for (const fieldName of requested) {
    const readable = hasField(fieldName);
    fieldsReadable[fieldName] = readable;

    const lower = fieldName.toLowerCase();
    if (lower === 'duedate') fieldsReadable.dueDate = readable;
    if (lower === 'issuelinks') fieldsReadable.links = readable;
    if (lower === 'resolutiondate') fieldsReadable.resolvedAt = readable;
    if (lower === 'created') fieldsReadable.createdAt = readable;
    if (lower === 'updated') fieldsReadable.updatedAt = readable;
  }

  let sourceUrl: string | undefined;
  if (options.siteBaseUrl) {
    sourceUrl = `${options.siteBaseUrl.replace(/\/+$/, '')}/browse/${encodeURIComponent(key)}`;
  } else if (raw.self) {
    try {
      const origin = new URL(raw.self).origin;
      sourceUrl = `${origin}/browse/${encodeURIComponent(key)}`;
    } catch {
      sourceUrl = undefined;
    }
  }

  return {
    id: `jira:${key}`,
    kind: 'jira_issue',
    provenance: {
      mode: 'live',
      system: 'jira',
      sourceId: key,
      sourceUrl,
      capturedAt: options.capturedAt,
    },
    key,
    projectKey,
    issueType,
    summary,
    status,
    statusCategory,
    priority,
    labels,
    components,
    assignee: assigneeInfo.label,
    reporter: reporterInfo.label,
    dueDate,
    createdAt,
    resolvedAt,
    updatedAt,
    links,
    fields,
    fieldsReadable,
  };
}

// ============================================================================
// 4. Single-Page & Bounded Multi-Page Jira Evidence Collection
// ============================================================================

export interface CollectJiraPageParams {
  jql: string;
  pageSize?: number;
  nextPageToken?: string;
  extraFields?: readonly string[];
  capturedAt?: string;
  siteBaseUrl?: string;
}

export interface CollectJiraPageResult {
  evidence: JiraIssueEvidence[];
  rawCount: number;
  nextPageToken?: string;
  isLast: boolean;
  capturedAt: string;
  error?: CollectionError;
}

/**
 * Fetch and normalize a single Jira search page.
 * Used both directly by synchronous evaluation and step-by-step by the WP06
 * async queue consumer for resumable large-scope evaluations.
 */
export async function collectJiraPage(
  client: JiraClient,
  params: CollectJiraPageParams
): Promise<CollectJiraPageResult> {
  const capturedAt = params.capturedAt ?? new Date().toISOString();
  const fields = normalizeJiraFieldList(params.extraFields);
  const maxResults = Math.max(1, Math.min(100, Math.floor(params.pageSize ?? 50)));

  try {
    const response = await client.searchJql({
      jql: params.jql,
      fields,
      maxResults,
      nextPageToken: params.nextPageToken,
    });

    const evidence = response.issues.map((raw) =>
      normalizeJiraIssue(raw, {
        capturedAt,
        requestedFields: fields,
        siteBaseUrl: params.siteBaseUrl,
      })
    );

    return {
      evidence,
      rawCount: response.issues.length,
      nextPageToken: response.nextPageToken,
      isLast: Boolean(response.isLast || !response.nextPageToken),
      capturedAt,
    };
  } catch (caught) {
    const adapterErr = normalizeAdapterError(caught, 'jira', 'collectJiraPage');
    return {
      evidence: [],
      rawCount: 0,
      isLast: true,
      capturedAt,
      error: adapterErr.toCollectionError(),
    };
  }
}

export interface CollectJiraEvidenceParams {
  scope: JiraScope;
  maxRecords?: number;
  pageSize?: number;
  maxPages?: number;
  extraFields?: readonly string[];
  capturedAt?: string;
  siteBaseUrl?: string;
}

export interface CollectJiraEvidenceResult {
  jql: string;
  evidence: JiraIssueEvidence[];
  stats: SourceCollectionStats;
  errors: CollectionError[];
  truncated: boolean;
}

/**
 * Run bounded multi-page Jira evidence collection for a `JiraScope`.
 *
 * Guarantees:
 * - Never returns partial results silently if any page fails.
 * - Reports `truncated: true` whenever `maxRecords` or `maxPages` stops
 *   pagination while additional pages remain (`nextPageToken` present).
 */
export async function collectJiraEvidence(
  client: JiraClient,
  params: CollectJiraEvidenceParams
): Promise<CollectJiraEvidenceResult> {
  const capturedAt = params.capturedAt ?? new Date().toISOString();
  const maxRecords = Math.max(1, Math.floor(params.maxRecords ?? 200));
  const pageSize = Math.max(1, Math.min(100, Math.floor(params.pageSize ?? 50)));
  const maxPages = Math.max(1, Math.floor(params.maxPages ?? 10));

  let jql: string;
  try {
    jql = buildJqlFromJiraScope(params.scope);
  } catch (caught) {
    const err = normalizeAdapterError(caught, 'jira', 'buildJqlFromJiraScope');
    return {
      jql: '',
      evidence: [],
      stats: {
        system: 'jira',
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

  const collected: JiraIssueEvidence[] = [];
  let pagesRead = 0;
  let nextPageToken: string | undefined;
  let truncated = false;

  while (pagesRead < maxPages) {
    const remaining = maxRecords - collected.length;
    if (remaining <= 0) {
      truncated = true;
      break;
    }

    // Request one extra item on the final bounded page when possible so we can
    // accurately distinguish "exact cap match" from "more records exist".
    const requestSize = Math.min(pageSize, Math.min(100, remaining + 1));

    const page = await collectJiraPage(client, {
      jql,
      pageSize: requestSize,
      nextPageToken,
      extraFields: params.extraFields,
      capturedAt,
      siteBaseUrl: params.siteBaseUrl,
    });

    if (page.error) {
      return {
        jql,
        evidence: [],
        stats: {
          system: 'jira',
          mode: 'live',
          matched: 0,
          collected: 0,
          pagesRead,
          truncated: false,
          capturedAt,
        },
        errors: [page.error],
        truncated: false,
      };
    }

    pagesRead += 1;

    if (collected.length + page.evidence.length > maxRecords) {
      const allowed = maxRecords - collected.length;
      collected.push(...page.evidence.slice(0, allowed));
      truncated = true;
      break;
    }

    collected.push(...page.evidence);

    if (page.isLast || !page.nextPageToken) {
      break;
    }

    nextPageToken = page.nextPageToken;
    if (collected.length >= maxRecords || pagesRead >= maxPages) {
      truncated = true;
      break;
    }
  }

  // When truncated, at least `collected.length + 1` records exist in Jira.
  const matched = truncated ? collected.length + 1 : collected.length;

  return {
    jql,
    evidence: collected,
    stats: {
      system: 'jira',
      mode: 'live',
      matched,
      collected: collected.length,
      pagesRead,
      truncated,
      capturedAt,
    },
    errors: [],
    truncated,
  };
}

// ============================================================================
// 5. Cross-System Key Resolution (For C2 Rules R09 & R14)
// ============================================================================

export interface ResolveJiraKeysResult {
  resolvedJiraIndex: Record<string, JiraIssueEvidence>;
  evidence: JiraIssueEvidence[];
  jiraLookupFailed: boolean;
  errors: CollectionError[];
}

/**
 * Batch-resolve specific Jira issue keys referenced by change evidence
 * (e.g., PR linked keys in C2). If Jira fails, sets `jiraLookupFailed: true`
 * so R09/R14 return `unknown` rather than falsely failing.
 */
export async function resolveJiraIssuesByKeys(
  client: JiraClient,
  keys: readonly string[],
  options: {
    extraFields?: readonly string[];
    capturedAt?: string;
    siteBaseUrl?: string;
  } = {}
): Promise<ResolveJiraKeysResult> {
  const capturedAt = options.capturedAt ?? new Date().toISOString();
  const validKeys: string[] = [];
  const seen = new Set<string>();

  for (const rawKey of keys) {
    try {
      const valid = assertValidIssueKey(rawKey);
      if (!seen.has(valid)) {
        seen.add(valid);
        validKeys.push(valid);
      }
    } catch {
      // Ignore syntactically invalid keys; R09 will report them as unresolved.
    }
  }

  if (validKeys.length === 0) {
    return {
      resolvedJiraIndex: {},
      evidence: [],
      jiraLookupFailed: false,
      errors: [],
    };
  }

  const batchSize = 50;
  const resolvedJiraIndex: Record<string, JiraIssueEvidence> = {};
  const allEvidence: JiraIssueEvidence[] = [];

  for (let i = 0; i < validKeys.length; i += batchSize) {
    const batch = validKeys.slice(i, i + batchSize);
    const jql = `key in (${batch.map((k) => `"${k}"`).join(', ')})`;

    const page = await collectJiraPage(client, {
      jql,
      pageSize: batch.length,
      extraFields: options.extraFields,
      capturedAt,
      siteBaseUrl: options.siteBaseUrl,
    });

    if (page.error) {
      return {
        resolvedJiraIndex: {},
        evidence: [],
        jiraLookupFailed: true,
        errors: [page.error],
      };
    }

    for (const issue of page.evidence) {
      resolvedJiraIndex[issue.key.toUpperCase()] = issue;
      allEvidence.push(issue);
    }
  }

  return {
    resolvedJiraIndex,
    evidence: allEvidence,
    jiraLookupFailed: false,
    errors: [],
  };
}

// ============================================================================
// 6. Candidate Scope Preview (F02) & Metadata Discovery
// ============================================================================

export interface JiraScopePreviewItem {
  key: string;
  issueType: string;
  summary: string;
  status: string;
  priority?: string;
  assignee?: string;
  dueDate?: string;
  url?: string;
  inPopulation: boolean;
}

export interface JiraScopePreviewResult {
  ok: boolean;
  jql: string;
  scannedCount: number;
  populationCount: number;
  /** True when the record cap was reached and more issues exist ("at least N"). */
  atLeast: boolean;
  truncated: boolean;
  previewIssues: JiraScopePreviewItem[];
  error?: CollectionError;
}

/**
 * Preview a candidate Jira scope before saving a control (F02).
 * Applies the exact same `evaluatePredicates` filter as the pure evaluator so
 * preview counts match evaluation counts 1-to-1.
 */
export async function previewJiraScope(
  client: JiraClient,
  params: {
    scope: JiraScope;
    populationFilter?: readonly Predicate[];
    maxRecords?: number;
    previewLimit?: number;
    extraFields?: readonly string[];
    siteBaseUrl?: string;
  }
): Promise<JiraScopePreviewResult> {
  const previewLimit = Math.max(1, Math.min(20, Math.floor(params.previewLimit ?? 5)));
  const collection = await collectJiraEvidence(client, {
    scope: params.scope,
    maxRecords: params.maxRecords ?? 200,
    extraFields: params.extraFields,
    siteBaseUrl: params.siteBaseUrl,
  });

  if (collection.errors.length > 0) {
    return {
      ok: false,
      jql: collection.jql,
      scannedCount: 0,
      populationCount: 0,
      atLeast: false,
      truncated: false,
      previewIssues: [],
      error: collection.errors[0],
    };
  }

  const inPopulation: JiraIssueEvidence[] = [];
  for (const issue of collection.evidence) {
    if (evaluatePredicates(issue, params.populationFilter)) {
      inPopulation.push(issue);
    }
  }

  const previewSource = inPopulation.length > 0 ? inPopulation : collection.evidence;
  const inPopIds = new Set(inPopulation.map((i) => i.id));

  const previewIssues: JiraScopePreviewItem[] = previewSource
    .slice(0, previewLimit)
    .map((issue) => ({
      key: issue.key,
      issueType: issue.issueType,
      summary: issue.summary,
      status: issue.status,
      priority: issue.priority,
      assignee: issue.assignee,
      dueDate: issue.dueDate,
      url: issue.provenance.sourceUrl,
      inPopulation: inPopIds.has(issue.id),
    }));

  return {
    ok: true,
    jql: collection.jql,
    scannedCount: collection.evidence.length,
    populationCount: inPopulation.length,
    atLeast: collection.truncated,
    truncated: collection.truncated,
    previewIssues,
  };
}

export interface JiraMetadataBundle {
  projects: JiraProjectDto[];
  fields: JiraFieldMetaDto[];
  linkTypes: JiraIssueLinkTypeDto[];
  issueTypes: JiraIssueTypeMetaDto[];
  permissions: Record<string, boolean>;
}

/**
 * Load Jira projects, fields, link types, issue types (when a project key is
 * given), and acting user permissions for the Scope Setup and Control Builder.
 */
export async function discoverJiraMetadata(
  client: JiraClient,
  projectKey?: string
): Promise<JiraMetadataBundle> {
  const [projectsPage, fields, linkTypes, issueTypes, permissions] = await Promise.all([
    client.listProjects({ maxResults: 100 }),
    client.listFields(),
    client.listIssueLinkTypes(),
    projectKey ? client.listIssueTypesForProject(projectKey) : Promise.resolve([]),
    client.getMyPermissions({
      projectKey,
      permissions: ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'LINK_ISSUES', 'EDIT_ISSUES'],
    }),
  ]);

  return {
    projects: projectsPage.values,
    fields,
    linkTypes,
    issueTypes,
    permissions,
  };
}