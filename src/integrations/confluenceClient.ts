/**
 * ControlTrace v3 — Typed Confluence Cloud REST v2 Client (WP10A)
 *
 * Thin integration wrapper around Atlassian Confluence Cloud REST v2 APIs:
 * - Reads spaces, pages, and page labels (`GET /wiki/api/v2/spaces`,
 *   `GET /wiki/api/v2/spaces/{id}/pages`, `GET /wiki/api/v2/pages/{id}`,
 *   `GET /wiki/api/v2/pages/{id}/labels`) with cursor pagination.
 * - Creates, updates (version-incremented), and deletes Confluence Storage
 *   Format pages (`POST/PUT/DELETE /wiki/api/v2/pages`).
 * - Supports adding labels via `/wiki/rest/api/content/{id}/label` when needed
 *   (e.g., pack seeding in WP11).
 * - Uses an injectable `ConfluenceTransport` wired to `api.asUser().requestConfluence`
 *   in interactive resolvers so Confluence audit history attributes pages to the
 *   acting human, while keeping Node tests 100% offline-deterministic.
 * - Enforces strict path namespace guards, input validation, secret-redacted
 *   error classification (`classifyHttpError`), and bounded retries for reads only.
 */

import {
  AdapterError,
  classifyHttpError,
  normalizeAdapterError,
} from '../adapters/errors';

// ============================================================================
// 1. Strict Input Validators (Defense-in-Depth Layer 5)
// ============================================================================

const SPACE_KEY_RE = /^~?[a-zA-Z0-9_-]{1,255}$/;
const NUMERIC_ID_RE = /^\d+$/;
const LABEL_NAME_RE = /^[a-z0-9_-]{1,120}$/;

export function assertValidSpaceKey(spaceKey: string): string {
  const trimmed = spaceKey.trim();
  if (!SPACE_KEY_RE.test(trimmed)) {
    throw new AdapterError({
      system: 'confluence',
      kind: 'query_failed',
      message: `Invalid Confluence space key "${spaceKey}".`,
    });
  }
  return trimmed;
}

export function assertValidConfluenceId(id: string, label: string): string {
  const trimmed = id.trim();
  if (!NUMERIC_ID_RE.test(trimmed)) {
    throw new AdapterError({
      system: 'confluence',
      kind: 'query_failed',
      message: `Invalid Confluence ${label} identifier "${id}".`,
    });
  }
  return trimmed;
}

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

// ============================================================================
// 2. Transport Abstraction (Forge Runtime + Offline Test Injection)
// ============================================================================

export interface ConfluenceTransportRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Relative Confluence path starting with `/wiki/api/v2/` or `/wiki/rest/api/content/`. */
  path: string;
  body?: unknown;
}

export interface ConfluenceTransportResponse {
  ok: boolean;
  status: number;
  headers?: {
    get(name: string): string | null;
  };
  text(): Promise<string>;
}

export interface ConfluenceTransport {
  request(req: ConfluenceTransportRequest): Promise<ConfluenceTransportResponse>;
}

export interface ForgeConfluenceApiLike {
  asUser(): {
    requestConfluence(
      route: unknown,
      init?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      }
    ): Promise<ConfluenceTransportResponse>;
  };
  asApp?: () => {
    requestConfluence(
      route: unknown,
      init?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      }
    ): Promise<ConfluenceTransportResponse>;
  };
}

export type AssumeTrustedConfluenceRouteFn = (path: string) => unknown;

/**
 * Build a Forge-backed `ConfluenceTransport`.
 * Only accepts paths strictly prefixed with `/wiki/api/v2/` or
 * `/wiki/rest/api/content/` so untrusted input can never escape the API namespace.
 */
export function createForgeConfluenceTransport(params: {
  api: ForgeConfluenceApiLike;
  assumeTrustedRoute: AssumeTrustedConfluenceRouteFn;
  authMode?: 'asUser' | 'asApp';
}): ConfluenceTransport {
  const { api, assumeTrustedRoute, authMode = 'asUser' } = params;

  return {
    async request(
      req: ConfluenceTransportRequest
    ): Promise<ConfluenceTransportResponse> {
      const allowed =
        req.path.startsWith('/wiki/api/v2/') ||
        req.path.startsWith('/wiki/rest/api/content/');
      if (!allowed) {
        throw new AdapterError({
          system: 'confluence',
          kind: 'query_failed',
          message:
            'Blocked Confluence request outside /wiki/api/v2/ or /wiki/rest/api/content/ namespace.',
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

      return client.requestConfluence(assumeTrustedRoute(req.path), {
        method: req.method,
        headers,
        body: serializedBody,
      });
    },
  };
}

// ============================================================================
// 3. Raw Confluence Cloud REST v2 DTO Types
// ============================================================================

export interface ConfluenceSpaceDto {
  id: string;
  key: string;
  name: string;
  type?: string;
  status?: string;
  homepageId?: string;
  _links?: {
    webui?: string;
  };
}

export interface ConfluenceLabelDto {
  id?: string;
  name: string;
  prefix?: string;
}

export interface ConfluencePageVersionDto {
  number: number;
  createdAt?: string;
  authorId?: string;
  message?: string;
}

export interface ConfluencePageDto {
  id: string;
  status?: string;
  title: string;
  spaceId: string;
  parentId?: string | null;
  authorId?: string;
  ownerId?: string | null;
  createdAt?: string;
  version?: ConfluencePageVersionDto;
  body?: {
    storage?: {
      representation?: string;
      value?: string;
    };
  };
  _links?: {
    webui?: string;
    tinyui?: string;
  };
}

export interface ConfluenceCursorPage<T> {
  results: T[];
  nextCursor?: string;
  baseUrl?: string;
}

// ============================================================================
// 4. Cursor & JSON Helpers
// ============================================================================

function parseJsonSafe(rawText: string): unknown {
  if (!rawText || !rawText.trim()) return undefined;
  try {
    return JSON.parse(rawText);
  } catch {
    return rawText;
  }
}

/**
 * Extract the `cursor` query parameter from Confluence REST v2 `_links.next`.
 */
export function extractConfluenceNextCursor(nextLink?: string): string | undefined {
  if (!nextLink || !nextLink.trim()) return undefined;
  try {
    const parsed = new URL(nextLink, 'https://placeholder.atlassian.net');
    const cursor = parsed.searchParams.get('cursor');
    return cursor && cursor.trim().length > 0 ? cursor.trim() : undefined;
  } catch {
    const match = nextLink.match(/[?&]cursor=([^&]+)/);
    return match?.[1] ? decodeURIComponent(match[1]) : undefined;
  }
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================================
// 5. Typed ConfluenceClient Implementation
// ============================================================================

export interface ConfluenceClientOptions {
  transport: ConfluenceTransport;
  /** Optional Atlassian site base URL (e.g. `https://example.atlassian.net`). */
  siteBaseUrl?: string;
  /** Max retries for retryable read requests (default 2). */
  maxRetries?: number;
  /** Initial retry delay in ms (default 400). */
  baseRetryDelayMs?: number;
  /** Injectable sleep for deterministic unit tests. */
  sleep?: (ms: number) => Promise<void>;
}

export class ConfluenceClient {
  private readonly transport: ConfluenceTransport;
  private readonly siteBaseUrl?: string;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: ConfluenceClientOptions) {
    this.transport = options.transport;
    this.siteBaseUrl = options.siteBaseUrl?.replace(/\/+$/, '');
    this.maxRetries = clampInt(options.maxRetries, 2, 0, 5);
    this.baseRetryDelayMs = clampInt(options.baseRetryDelayMs, 400, 0, 5_000);
    this.sleep = options.sleep ?? defaultSleep;
  }

  /**
   * Build a clickable browser URL for a Confluence page using `siteBaseUrl`
   * and optional `_links.webui` returned by Confluence REST v2.
   */
  public buildPageUrl(params: {
    pageId: string;
    spaceKey?: string;
    webui?: string;
    responseBaseUrl?: string;
  }): string | undefined {
    const rawBase = (
      params.responseBaseUrl ??
      (this.siteBaseUrl ? `${this.siteBaseUrl}/wiki` : undefined)
    )?.replace(/\/+$/, '');

    if (!rawBase) return undefined;

    if (params.webui) {
      const cleanedWebui = params.webui.startsWith('/')
        ? params.webui
        : `/${params.webui}`;
      if (rawBase.endsWith('/wiki') && cleanedWebui.startsWith('/wiki/')) {
        return `${rawBase.slice(0, -5)}${cleanedWebui}`;
      }
      return `${rawBase}${cleanedWebui}`;
    }

    const wikiRoot = rawBase.endsWith('/wiki') ? rawBase : `${rawBase}/wiki`;
    if (params.spaceKey) {
      return `${wikiRoot}/spaces/${encodeURIComponent(params.spaceKey)}/pages/${encodeURIComponent(params.pageId)}`;
    }
    return `${wikiRoot}/pages/viewpage.action?pageId=${encodeURIComponent(params.pageId)}`;
  }

  private async send<T>(params: {
    method: ConfluenceTransportRequest['method'];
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
          system: 'confluence',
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
        const err = normalizeAdapterError(caught, 'confluence', operation);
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
      system: 'confluence',
      kind: 'source_unavailable',
      message: `${operation}: exhausted retry attempts.`,
    });
  }

  /**
   * List accessible Confluence spaces (optionally filtered by space keys).
   */
  public async listSpaces(params: {
    keys?: readonly string[];
    limit?: number;
    cursor?: string;
    status?: 'current' | 'archived';
  } = {}): Promise<ConfluenceCursorPage<ConfluenceSpaceDto>> {
    const limit = clampInt(params.limit, 50, 1, 250);
    const qs = new URLSearchParams({ limit: String(limit) });

    if (params.status) {
      qs.set('status', params.status);
    }
    if (params.cursor) {
      qs.set('cursor', params.cursor);
    }
    if (params.keys && params.keys.length > 0) {
      const validKeys = Array.from(
        new Set(params.keys.map((k) => assertValidSpaceKey(k)))
      );
      qs.set('keys', validKeys.join(','));
    }

    const data = await this.send<{
      results?: ConfluenceSpaceDto[];
      _links?: { next?: string; base?: string };
    }>({
      method: 'GET',
      path: `/wiki/api/v2/spaces?${qs.toString()}`,
      operation: 'Confluence listSpaces',
      retryable: true,
    });

    return {
      results: Array.isArray(data?.results) ? data.results : [],
      nextCursor: extractConfluenceNextCursor(data?._links?.next),
      baseUrl: data?._links?.base,
    };
  }

  /**
   * List pages inside a Confluence space by numeric `spaceId`.
   */
  public async listPagesInSpace(
    spaceId: string,
    params: {
      limit?: number;
      cursor?: string;
      status?: 'current' | 'draft' | 'archived';
      bodyFormat?: 'storage';
      sort?: 'id' | '-id' | 'modified-date' | '-modified-date' | 'title';
    } = {}
  ): Promise<ConfluenceCursorPage<ConfluencePageDto>> {
    const validSpaceId = assertValidConfluenceId(spaceId, 'spaceId');
    const limit = clampInt(params.limit, 50, 1, 250);
    const qs = new URLSearchParams({
      limit: String(limit),
      status: params.status ?? 'current',
    });

    if (params.cursor) qs.set('cursor', params.cursor);
    if (params.bodyFormat) qs.set('body-format', params.bodyFormat);
    if (params.sort) qs.set('sort', params.sort);

    const data = await this.send<{
      results?: ConfluencePageDto[];
      _links?: { next?: string; base?: string };
    }>({
      method: 'GET',
      path: `/wiki/api/v2/spaces/${encodeURIComponent(validSpaceId)}/pages?${qs.toString()}`,
      operation: `Confluence listPagesInSpace(${validSpaceId})`,
      retryable: true,
    });

    return {
      results: Array.isArray(data?.results) ? data.results : [],
      nextCursor: extractConfluenceNextCursor(data?._links?.next),
      baseUrl: data?._links?.base,
    };
  }

  /**
   * Fetch a single Confluence page by numeric ID, optionally including Storage XHTML body.
   */
  public async getPage(
    pageId: string,
    params: { bodyFormat?: 'storage' } = {}
  ): Promise<ConfluencePageDto> {
    const validId = assertValidConfluenceId(pageId, 'pageId');
    const qs = params.bodyFormat
      ? `?body-format=${encodeURIComponent(params.bodyFormat)}`
      : '';

    return this.send<ConfluencePageDto>({
      method: 'GET',
      path: `/wiki/api/v2/pages/${encodeURIComponent(validId)}${qs}`,
      operation: `Confluence getPage(${validId})`,
      retryable: true,
    });
  }

  /**
   * Fetch labels attached to a Confluence page.
   */
  public async getPageLabels(
    pageId: string,
    params: { limit?: number } = {}
  ): Promise<ConfluenceLabelDto[]> {
    const validId = assertValidConfluenceId(pageId, 'pageId');
    const limit = clampInt(params.limit, 50, 1, 250);
    const data = await this.send<{ results?: ConfluenceLabelDto[] }>({
      method: 'GET',
      path: `/wiki/api/v2/pages/${encodeURIComponent(validId)}/labels?limit=${limit}`,
      operation: `Confluence getPageLabels(${validId})`,
      retryable: true,
    });
    return Array.isArray(data?.results) ? data.results : [];
  }

  /**
   * Attach labels to a Confluence page (used for evidence pages and pack seeding).
   * Normalizes colons/dots to hyphens because Confluence Cloud labels only accept
   * lowercase alphanumeric characters, hyphens (-), and underscores (_).
   */
  public async addPageLabels(
    pageId: string,
    labels: readonly string[]
  ): Promise<void> {
    const validId = assertValidConfluenceId(pageId, 'pageId');
    const cleaned = Array.from(
      new Set(
        labels
          .map((l) =>
            l
              .trim()
              .toLowerCase()
              .replace(/[:.\s]+/g, '-')
              .replace(/[^a-z0-9_-]/g, '')
          )
          .filter((l) => LABEL_NAME_RE.test(l))
      )
    );
    if (cleaned.length === 0) return;

    await this.send<unknown>({
      method: 'POST',
      path: `/wiki/rest/api/content/${encodeURIComponent(validId)}/label`,
      body: cleaned.map((name) => ({ prefix: 'global', name })),
      operation: `Confluence addPageLabels(${validId})`,
      retryable: false,
    });
  }

  /**
   * Create a new Confluence page in Storage XHTML format (non-retryable to avoid duplicates).
   */
  public async createPage(params: {
    spaceId: string;
    title: string;
    storageHtml: string;
    parentId?: string;
    status?: 'current' | 'draft';
  }): Promise<ConfluencePageDto> {
    const validSpaceId = assertValidConfluenceId(params.spaceId, 'spaceId');
    const title = params.title.trim();
    if (!title) {
      throw new AdapterError({
        system: 'confluence',
        kind: 'query_failed',
        message: 'Confluence page title is required.',
      });
    }

    const body: Record<string, unknown> = {
      spaceId: validSpaceId,
      status: params.status ?? 'current',
      title,
      body: {
        representation: 'storage',
        value: params.storageHtml,
      },
    };
    if (params.parentId) {
      body.parentId = assertValidConfluenceId(params.parentId, 'parentId');
    }

    return this.send<ConfluencePageDto>({
      method: 'POST',
      path: '/wiki/api/v2/pages',
      body,
      operation: 'Confluence createPage',
      retryable: false,
    });
  }

  /**
   * Update an existing Confluence page with an incremented version number.
   */
  public async updatePage(params: {
    pageId: string;
    title: string;
    versionNumber: number;
    storageHtml: string;
    versionMessage?: string;
    status?: 'current' | 'draft';
  }): Promise<ConfluencePageDto> {
    const validId = assertValidConfluenceId(params.pageId, 'pageId');
    const title = params.title.trim();
    if (!title) {
      throw new AdapterError({
        system: 'confluence',
        kind: 'query_failed',
        message: 'Confluence page title is required for update.',
      });
    }
    if (!Number.isInteger(params.versionNumber) || params.versionNumber < 1) {
      throw new AdapterError({
        system: 'confluence',
        kind: 'query_failed',
        message: `Invalid Confluence versionNumber "${params.versionNumber}".`,
      });
    }

    return this.send<ConfluencePageDto>({
      method: 'PUT',
      path: `/wiki/api/v2/pages/${encodeURIComponent(validId)}`,
      body: {
        id: validId,
        status: params.status ?? 'current',
        title,
        body: {
          representation: 'storage',
          value: params.storageHtml,
        },
        version: {
          number: params.versionNumber,
          message: params.versionMessage ?? 'Updated by ControlTrace',
        },
      },
      operation: `Confluence updatePage(${validId})`,
      retryable: false,
    });
  }

  /**
   * Delete a Confluence page by ID (used strictly for manifest-tracked pack resets).
   */
  public async deletePage(pageId: string): Promise<void> {
    const validId = assertValidConfluenceId(pageId, 'pageId');
    await this.send<unknown>({
      method: 'DELETE',
      path: `/wiki/api/v2/pages/${encodeURIComponent(validId)}`,
      operation: `Confluence deletePage(${validId})`,
      retryable: false,
    });
  }
}