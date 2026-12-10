/**
 * ControlTrace v3 — Typed Jira Cloud REST v3 Client (WP04B)
 *
 * Thin integration wrapper around Atlassian Jira REST v3 endpoints verified
 * during Gate 0 (Appendix C):
 * - Uses `POST /rest/api/3/search/jql` with `nextPageToken` pagination
 *   (never the retired `/rest/api/3/search` endpoint).
 * - Runs user-initiated reads and writes through an injectable `JiraTransport`
 *   (wired to `api.asUser().requestJira` in Forge resolvers so Jira audit logs
 *   attribute actions to the acting human).
 * - Enforces strict input validation (Layer 5), secret-redacted error taxonomy
 *   via `classifyHttpError` (Layers 4 & 8), and bounded retries with backoff
 *   for idempotent read requests only.
 */

import {
  AdapterError,
  classifyHttpError,
  normalizeAdapterError,
} from '../adapters/errors.ts';

// ============================================================================
// 1. Strict Input Validators (Defense-in-Depth Layer 5)
// ============================================================================

const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{1,15}$/;
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{1,15}-\d+$/;
const NUMERIC_ID_RE = /^\d+$/;

export function assertValidProjectKey(projectKey: string): string {
  const normalized = projectKey.trim().toUpperCase();
  if (!PROJECT_KEY_RE.test(normalized)) {
    throw new AdapterError({
      system: 'jira',
      kind: 'query_failed',
      message: `Invalid Jira project key "${projectKey}".`,
    });
  }
  return normalized;
}

export function assertValidIssueKey(issueKey: string): string {
  const normalized = issueKey.trim().toUpperCase();
  if (!ISSUE_KEY_RE.test(normalized)) {
    throw new AdapterError({
      system: 'jira',
      kind: 'query_failed',
      message: `Invalid Jira issue key "${issueKey}".`,
    });
  }
  return normalized;
}

export function assertValidNumericId(id: string, label: string): string {
  const trimmed = id.trim();
  if (!NUMERIC_ID_RE.test(trimmed)) {
    throw new AdapterError({
      system: 'jira',
      kind: 'query_failed',
      message: `Invalid Jira ${label} identifier "${id}".`,
    });
  }
  return trimmed;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

// ============================================================================
// 2. Transport Abstraction (Forge Runtime + Offline Test Injection)
// ============================================================================

export interface JiraTransportRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Relative Jira REST v3 path starting with `/rest/api/3/`. */
  path: string;
  body?: unknown;
}

export interface JiraTransportResponse {
  ok: boolean;
  status: number;
  headers?: {
    get(name: string): string | null;
  };
  text(): Promise<string>;
}

export interface JiraTransport {
  request(req: JiraTransportRequest): Promise<JiraTransportResponse>;
}

/**
 * Minimal structural shape of `@forge/api` needed to create a Forge-backed
 * transport without coupling pure Node tests to the Forge runtime loader.
 */
export interface ForgeJiraApiLike {
  asUser(): {
    requestJira(
      route: unknown,
      init?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      }
    ): Promise<JiraTransportResponse>;
  };
  asApp?: () => {
    requestJira(
      route: unknown,
      init?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      }
    ): Promise<JiraTransportResponse>;
  };
}

export type AssumeTrustedRouteFn = (path: string) => unknown;

/**
 * Build a Forge-backed `JiraTransport`.
 * Only accepts paths strictly prefixed with `/rest/api/3/` so user text can
 * never cause requests outside Jira REST v3.
 */
export function createForgeJiraTransport(params: {
  api: ForgeJiraApiLike;
  assumeTrustedRoute: AssumeTrustedRouteFn;
  authMode?: 'asUser' | 'asApp';
}): JiraTransport {
  const { api, assumeTrustedRoute, authMode = 'asUser' } = params;

  return {
    async request(req: JiraTransportRequest): Promise<JiraTransportResponse> {
      if (!req.path.startsWith('/rest/api/3/')) {
        throw new AdapterError({
          system: 'jira',
          kind: 'query_failed',
          message: 'Blocked Jira request outside /rest/api/3/ namespace.',
        });
      }

      const client =
        authMode === 'asApp' && typeof api.asApp === 'function'
          ? api.asApp()
          : api.asUser();

      const headers: Record<string, string> = {
        Accept: 'application/json',
      };
      let serializedBody: string | undefined;
      if (req.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        serializedBody = JSON.stringify(req.body);
      }

      return client.requestJira(assumeTrustedRoute(req.path), {
        method: req.method,
        headers,
        body: serializedBody,
      });
    },
  };
}

// ============================================================================
// 3. Raw Jira REST v3 DTO Types
// ============================================================================

export interface JiraUserDto {
  accountId: string;
  displayName?: string;
  emailAddress?: string;
  active?: boolean;
}

export interface JiraProjectDto {
  id: string;
  key: string;
  name: string;
  projectTypeKey?: string;
  style?: string;
}

export interface JiraProjectPageDto {
  values: JiraProjectDto[];
  startAt: number;
  maxResults: number;
  total: number;
  isLast: boolean;
}

export interface JiraFieldMetaDto {
  id: string;
  key?: string;
  name: string;
  custom: boolean;
  schema?: {
    type?: string;
    system?: string;
    custom?: string;
  };
}

export interface JiraIssueTypeMetaDto {
  id: string;
  name: string;
  subtask: boolean;
  description?: string;
}

export interface JiraCreateFieldMetaDto {
  fieldId: string;
  name: string;
  required: boolean;
  hasDefaultValue?: boolean;
  allowedValues?: { id?: string; name?: string; value?: string }[];
}

export interface JiraIssueLinkTypeDto {
  id: string;
  name: string;
  inward: string;
  outward: string;
}

export interface JiraPermissionEntryDto {
  id: string;
  key: string;
  name: string;
  havePermission: boolean;
}

export interface RawJiraIssueLinkDto {
  id?: string;
  type?: {
    id?: string;
    name?: string;
    inward?: string;
    outward?: string;
  };
  inwardIssue?: {
    id?: string;
    key?: string;
    fields?: {
      summary?: string;
      issuetype?: { name?: string };
      status?: { name?: string; statusCategory?: { key?: string } };
      created?: string;
    };
  };
  outwardIssue?: {
    id?: string;
    key?: string;
    fields?: {
      summary?: string;
      issuetype?: { name?: string };
      status?: { name?: string; statusCategory?: { key?: string } };
      created?: string;
    };
  };
}

export interface RawJiraIssueDto {
  id: string;
  key: string;
  self?: string;
  fields: Record<string, unknown>;
}

export interface JiraJqlSearchRequest {
  jql: string;
  fields: string[];
  maxResults?: number;
  nextPageToken?: string;
}

export interface JiraJqlSearchResponse {
  issues: RawJiraIssueDto[];
  nextPageToken?: string;
  isLast?: boolean;
}

export interface JiraCreatedIssueDto {
  id: string;
  key: string;
  self?: string;
}

export interface JiraTransitionDto {
  id: string;
  name: string;
  to?: {
    id?: string;
    name?: string;
    statusCategory?: {
      key?: string;
      name?: string;
    };
  };
}

// ============================================================================
// 4. Atlassian Document Format (ADF) Helper
// ============================================================================

/**
 * Convert plain text lines into minimal Jira Cloud REST v3 ADF JSON for issue
 * descriptions and comments.
 */
export function textToAdf(text: string): Record<string, unknown> {
  const lines = text.split(/\r?\n/);
  const content = lines.map((line) => ({
    type: 'paragraph',
    content: line.length > 0 ? [{ type: 'text', text: line }] : [],
  }));

  return {
    type: 'doc',
    version: 1,
    content: content.length > 0 ? content : [{ type: 'paragraph', content: [] }],
  };
}

// ============================================================================
// 5. Typed JiraClient Implementation
// ============================================================================

export interface JiraClientOptions {
  transport: JiraTransport;
  /** Optional site base URL (e.g. `https://example.atlassian.net`) for browser links. */
  siteBaseUrl?: string;
  /** Maximum retry attempts for retryable read failures (default 2). */
  maxRetries?: number;
  /** Initial backoff delay in milliseconds (default 400). */
  baseRetryDelayMs?: number;
  /** Injectable sleep function so unit tests run without real delays. */
  sleep?: (ms: number) => Promise<void>;
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function parseJsonSafe(rawText: string): unknown {
  if (!rawText || !rawText.trim()) return undefined;
  try {
    return JSON.parse(rawText);
  } catch {
    return rawText;
  }
}

export class JiraClient {
  private readonly transport: JiraTransport;
  private readonly siteBaseUrl?: string;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: JiraClientOptions) {
    this.transport = options.transport;
    this.siteBaseUrl = options.siteBaseUrl?.replace(/\/+$/, '');
    this.maxRetries = clampInt(options.maxRetries, 2, 0, 5);
    this.baseRetryDelayMs = clampInt(options.baseRetryDelayMs, 400, 0, 5_000);
    this.sleep = options.sleep ?? defaultSleep;
  }

  /**
   * Build a clickable Jira browse URL when a site base URL is known or derivable.
   */
  public buildIssueUrl(issueKey: string, rawSelfUrl?: string): string | undefined {
    if (this.siteBaseUrl) {
      return `${this.siteBaseUrl}/browse/${encodeURIComponent(issueKey)}`;
    }
    if (rawSelfUrl) {
      try {
        const parsed = new URL(rawSelfUrl);
        return `${parsed.origin}/browse/${encodeURIComponent(issueKey)}`;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  private async send<T>(params: {
    method: JiraTransportRequest['method'];
    path: string;
    body?: unknown;
    operation: string;
    retryable: boolean;
  }): Promise<T> {
    const { method, path, body, operation, retryable } = params;
    const maxAttempts = retryable ? this.maxRetries + 1 : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const res = await this.transport.request({ method, path, body });
        const rawText = await res.text();
        const parsed = parseJsonSafe(rawText);

        if (res.ok) {
          return parsed as T;
        }

        const retryAfterHeader = res.headers?.get('retry-after') ?? null;
        const err = classifyHttpError({
          system: 'jira',
          status: res.status,
          body: parsed,
          retryAfterHeader,
          operation,
        });

        if (retryable && err.isRetryable() && attempt < maxAttempts - 1) {
          const delayMs =
            err.retryAfterMs ?? this.baseRetryDelayMs * Math.pow(2, attempt);
          await this.sleep(delayMs);
          continue;
        }

        throw err;
      } catch (caught) {
        const err = normalizeAdapterError(caught, 'jira', operation);
        if (retryable && err.isRetryable() && attempt < maxAttempts - 1) {
          const delayMs =
            err.retryAfterMs ?? this.baseRetryDelayMs * Math.pow(2, attempt);
          await this.sleep(delayMs);
          continue;
        }
        throw err;
      }
    }

    throw new AdapterError({
      system: 'jira',
      kind: 'source_unavailable',
      message: `${operation}: exhausted retry attempts.`,
    });
  }

  /** Read the acting Jira user profile (used for permission notes & audit actor). */
  public async getMyself(): Promise<JiraUserDto> {
    return this.send<JiraUserDto>({
      method: 'GET',
      path: '/rest/api/3/myself',
      operation: 'Jira getMyself',
      retryable: true,
    });
  }

  /** List accessible Jira projects (paged). */
  public async listProjects(params: {
    startAt?: number;
    maxResults?: number;
    query?: string;
  } = {}): Promise<JiraProjectPageDto> {
    const startAt = clampInt(params.startAt, 0, 0, 10_000);
    const maxResults = clampInt(params.maxResults, 50, 1, 100);
    const qs = new URLSearchParams({
      startAt: String(startAt),
      maxResults: String(maxResults),
    });
    if (params.query && params.query.trim()) {
      qs.set('query', params.query.trim());
    }

    const data = await this.send<Partial<JiraProjectPageDto>>({
      method: 'GET',
      path: `/rest/api/3/project/search?${qs.toString()}`,
      operation: 'Jira listProjects',
      retryable: true,
    });

    const values = Array.isArray(data?.values) ? data.values : [];
    return {
      values,
      startAt: typeof data?.startAt === 'number' ? data.startAt : startAt,
      maxResults: typeof data?.maxResults === 'number' ? data.maxResults : maxResults,
      total: typeof data?.total === 'number' ? data.total : values.length,
      isLast: typeof data?.isLast === 'boolean' ? data.isLast : true,
    };
  }

  /** List all system and custom fields visible on the site. */
  public async listFields(): Promise<JiraFieldMetaDto[]> {
    const data = await this.send<JiraFieldMetaDto[]>({
      method: 'GET',
      path: '/rest/api/3/field',
      operation: 'Jira listFields',
      retryable: true,
    });
    return Array.isArray(data) ? data : [];
  }

  /** List issue types available on the create screen for a project. */
  public async listIssueTypesForProject(
    projectKey: string
  ): Promise<JiraIssueTypeMetaDto[]> {
    const validKey = assertValidProjectKey(projectKey);
    const data = await this.send<{
      issueTypes?: JiraIssueTypeMetaDto[];
      values?: JiraIssueTypeMetaDto[];
    }>({
      method: 'GET',
      path: `/rest/api/3/issue/createmeta/${encodeURIComponent(validKey)}/issuetypes`,
      operation: `Jira listIssueTypesForProject(${validKey})`,
      retryable: true,
    });

    const list = data?.issueTypes ?? data?.values;
    return Array.isArray(list) ? list : [];
  }

  /** List fields available on the create screen for a specific project and issue type. */
  public async listCreateFieldsForIssueType(
    projectKey: string,
    issueTypeId: string
  ): Promise<JiraCreateFieldMetaDto[]> {
    const validKey = assertValidProjectKey(projectKey);
    const validTypeId = assertValidNumericId(issueTypeId, 'issueTypeId');
    const data = await this.send<{
      fields?: JiraCreateFieldMetaDto[];
      values?: JiraCreateFieldMetaDto[];
    }>({
      method: 'GET',
      path: `/rest/api/3/issue/createmeta/${encodeURIComponent(validKey)}/issuetypes/${encodeURIComponent(validTypeId)}`,
      operation: `Jira listCreateFieldsForIssueType(${validKey}/${validTypeId})`,
      retryable: true,
    });

    const list = data?.fields ?? data?.values;
    return Array.isArray(list) ? list : [];
  }

  /** List configured issue link types (e.g., Relates, Blocks). */
  public async listIssueLinkTypes(): Promise<JiraIssueLinkTypeDto[]> {
    const data = await this.send<{ issueLinkTypes?: JiraIssueLinkTypeDto[] }>({
      method: 'GET',
      path: '/rest/api/3/issueLinkType',
      operation: 'Jira listIssueLinkTypes',
      retryable: true,
    });
    return Array.isArray(data?.issueLinkTypes) ? data.issueLinkTypes : [];
  }

  /** Check acting user permissions on a project before offering write actions. */
  public async getMyPermissions(params: {
    projectKey?: string;
    permissions: string[];
  }): Promise<Record<string, boolean>> {
    const cleanedPerms = params.permissions
      .map((p) => p.trim().toUpperCase())
      .filter((p) => /^[A-Z_]+$/.test(p));

    if (cleanedPerms.length === 0) {
      return {};
    }

    const qs = new URLSearchParams({
      permissions: cleanedPerms.join(','),
    });
    if (params.projectKey) {
      qs.set('projectKey', assertValidProjectKey(params.projectKey));
    }

    const data = await this.send<{
      permissions?: Record<string, JiraPermissionEntryDto>;
    }>({
      method: 'GET',
      path: `/rest/api/3/mypermissions?${qs.toString()}`,
      operation: 'Jira getMyPermissions',
      retryable: true,
    });

    const result: Record<string, boolean> = {};
    for (const perm of cleanedPerms) {
      result[perm] = Boolean(data?.permissions?.[perm]?.havePermission);
    }
    return result;
  }

  /**
   * Execute a bounded Jira JQL search page via `POST /rest/api/3/search/jql`
   * using `nextPageToken` pagination.
   */
  public async searchJql(
    params: JiraJqlSearchRequest
  ): Promise<JiraJqlSearchResponse> {
    const maxResults = clampInt(params.maxResults, 50, 1, 100);
    const body: Record<string, unknown> = {
      jql: params.jql,
      maxResults,
      fields: params.fields,
    };
    if (params.nextPageToken) {
      body.nextPageToken = params.nextPageToken;
    }

    const data = await this.send<Partial<JiraJqlSearchResponse>>({
      method: 'POST',
      path: '/rest/api/3/search/jql',
      body,
      operation: 'Jira searchJql',
      retryable: true,
    });

    return {
      issues: Array.isArray(data?.issues) ? data.issues : [],
      nextPageToken:
        typeof data?.nextPageToken === 'string' && data.nextPageToken.length > 0
          ? data.nextPageToken
          : undefined,
      isLast:
        typeof data?.isLast === 'boolean'
          ? data.isLast
          : !data?.nextPageToken,
    };
  }

  /** Fetch a single Jira issue by key with explicit minimal fields. */
  public async getIssue(
    issueKey: string,
    fields?: string[]
  ): Promise<RawJiraIssueDto> {
    const validKey = assertValidIssueKey(issueKey);
    const qs =
      fields && fields.length > 0
        ? `?fields=${encodeURIComponent(fields.join(','))}`
        : '';

    return this.send<RawJiraIssueDto>({
      method: 'GET',
      path: `/rest/api/3/issue/${encodeURIComponent(validKey)}${qs}`,
      operation: `Jira getIssue(${validKey})`,
      retryable: true,
    });
  }

  /** Create a Jira issue (non-retryable to avoid duplicates; idempotency handled by service layer). */
  public async createIssue(
    fields: Record<string, unknown>
  ): Promise<JiraCreatedIssueDto> {
    return this.send<JiraCreatedIssueDto>({
      method: 'POST',
      path: '/rest/api/3/issue',
      body: { fields },
      operation: 'Jira createIssue',
      retryable: false,
    });
  }

  /** Update fields or labels on an existing Jira issue. */
  public async updateIssue(
    issueKey: string,
    payload: {
      fields?: Record<string, unknown>;
      update?: Record<string, unknown>;
    }
  ): Promise<void> {
    const validKey = assertValidIssueKey(issueKey);
    await this.send<unknown>({
      method: 'PUT',
      path: `/rest/api/3/issue/${encodeURIComponent(validKey)}`,
      body: payload,
      operation: `Jira updateIssue(${validKey})`,
      retryable: false,
    });
  }

  /** Delete a Jira issue (used only for manifest-tracked cleanup when permitted). */
  public async deleteIssue(issueKey: string): Promise<void> {
    const validKey = assertValidIssueKey(issueKey);
    await this.send<unknown>({
      method: 'DELETE',
      path: `/rest/api/3/issue/${encodeURIComponent(validKey)}`,
      operation: `Jira deleteIssue(${validKey})`,
      retryable: false,
    });
  }

  /** Link two Jira issues using a configured link type name. */
  public async createIssueLink(params: {
    typeName: string;
    inwardIssueKey: string;
    outwardIssueKey: string;
  }): Promise<void> {
    const inward = assertValidIssueKey(params.inwardIssueKey);
    const outward = assertValidIssueKey(params.outwardIssueKey);
    const typeName = params.typeName.trim();
    if (!typeName) {
      throw new AdapterError({
        system: 'jira',
        kind: 'query_failed',
        message: 'Jira issue link type name is required.',
      });
    }

    await this.send<unknown>({
      method: 'POST',
      path: '/rest/api/3/issueLink',
      body: {
        type: { name: typeName },
        inwardIssue: { key: inward },
        outwardIssue: { key: outward },
      },
      operation: `Jira createIssueLink(${inward} -> ${outward})`,
      retryable: false,
    });
  }

  /** Add a plain-text comment (formatted as Jira v3 ADF) to an issue. */
  public async addComment(
    issueKey: string,
    text: string
  ): Promise<{ id: string }> {
    const validKey = assertValidIssueKey(issueKey);
    return this.send<{ id: string }>({
      method: 'POST',
      path: `/rest/api/3/issue/${encodeURIComponent(validKey)}/comment`,
      body: { body: textToAdf(text) },
      operation: `Jira addComment(${validKey})`,
      retryable: false,
    });
  }

  /** List available workflow transitions for an issue (never hardcode transition IDs). */
  public async getTransitions(issueKey: string): Promise<JiraTransitionDto[]> {
    const validKey = assertValidIssueKey(issueKey);
    const data = await this.send<{ transitions?: JiraTransitionDto[] }>({
      method: 'GET',
      path: `/rest/api/3/issue/${encodeURIComponent(validKey)}/transitions`,
      operation: `Jira getTransitions(${validKey})`,
      retryable: true,
    });
    return Array.isArray(data?.transitions) ? data.transitions : [];
  }

  /** Execute a workflow transition on an issue by transition ID. */
  public async transitionIssue(
    issueKey: string,
    transitionId: string
  ): Promise<void> {
    const validKey = assertValidIssueKey(issueKey);
    const validTransition = assertValidNumericId(transitionId, 'transitionId');
    await this.send<unknown>({
      method: 'POST',
      path: `/rest/api/3/issue/${encodeURIComponent(validKey)}/transitions`,
      body: { transition: { id: validTransition } },
      operation: `Jira transitionIssue(${validKey})`,
      retryable: false,
    });
  }
}