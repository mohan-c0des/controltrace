/**
 * ControlTrace v3 — Bitbucket Cloud REST API v2.0 Client (WP15C-1 / F22)
 *
 * Thin, injectable integration wrapper around Bitbucket Cloud v2.0 endpoints:
 * - Strictly allowlists `https://api.bitbucket.org` (Defense-in-Depth Layer 5:
 *   never fetches arbitrary URLs).
 * - Never logs or returns authorization tokens or headers (Layer 4).
 * - Zero top-level Forge imports so Node contract tests run deterministically
 *   with a mock `BitbucketTransport`, while Forge runtime binds `@forge/api`
 *   `fetch` lazily via `createForgeBitbucketTransport`.
 */

import { AdapterError, normalizeAdapterError, redactSecrets } from '../adapters/errors';

// ============================================================================
// 1. Constants & Strict Validation Patterns
// ============================================================================

export const BITBUCKET_API_BASE = 'https://api.bitbucket.org/2.0';
const BITBUCKET_ALLOWED_HOST = 'api.bitbucket.org';
const SLUG_PATTERN = /^[a-zA-Z0-9._-]{1,100}$/;

export function assertValidBitbucketSlug(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!SLUG_PATTERN.test(trimmed)) {
    throw new AdapterError({
      system: 'bitbucket',
      kind: 'query_failed',
      message: `Invalid Bitbucket ${label} "${redactSecrets(trimmed)}".`,
    });
  }
  return trimmed;
}

export function assertAllowedBitbucketUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AdapterError({
      system: 'bitbucket',
      kind: 'query_failed',
      message: 'Malformed Bitbucket API URL.',
    });
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== BITBUCKET_ALLOWED_HOST) {
    throw new AdapterError({
      system: 'bitbucket',
      kind: 'query_failed',
      message: `Blocked outbound request to disallowed host "${parsed.hostname}". Only ${BITBUCKET_ALLOWED_HOST} is permitted.`,
    });
  }
  return parsed.toString();
}

// ============================================================================
// 2. Bitbucket Cloud REST v2.0 DTOs
// ============================================================================

export interface BitbucketLinkRef {
  href?: string;
}

export interface BitbucketAccountDto {
  display_name?: string;
  nickname?: string;
  username?: string;
  account_id?: string;
  uuid?: string;
}

export interface BitbucketParticipantDto {
  user?: BitbucketAccountDto;
  role?: 'PARTICIPANT' | 'REVIEWER' | string;
  approved?: boolean;
  state?: 'approved' | 'changes_requested' | null;
  participated_on?: string;
}

export interface BitbucketRepositoryDto {
  uuid?: string;
  slug: string;
  name: string;
  full_name?: string;
  is_private?: boolean;
  updated_on?: string;
  links?: {
    html?: BitbucketLinkRef;
  };
}

export interface BitbucketPullRequestDto {
  id: number;
  title: string;
  description?: string;
  state: 'OPEN' | 'MERGED' | 'DECLINED' | 'SUPERSEDED' | string;
  created_on?: string;
  updated_on?: string;
  closed_on?: string;
  author?: BitbucketAccountDto;
  source?: {
    branch?: { name?: string };
    commit?: { hash?: string };
  };
  destination?: {
    branch?: { name?: string };
  };
  merge_commit?: {
    hash?: string;
    date?: string;
  } | null;
  participants?: BitbucketParticipantDto[];
  reviewers?: BitbucketAccountDto[];
  links?: {
    html?: BitbucketLinkRef;
    diffstat?: BitbucketLinkRef;
    statuses?: BitbucketLinkRef;
  };
}

export interface BitbucketDiffstatEntryDto {
  status?: string;
  new?: { path?: string } | null;
  old?: { path?: string } | null;
}

export interface BitbucketCommitStatusDto {
  key?: string;
  name?: string;
  state: 'SUCCESSFUL' | 'FAILED' | 'INPROGRESS' | 'STOPPED' | string;
  created_on?: string;
  updated_on?: string;
  url?: string;
}

export interface BitbucketPagedResponse<T> {
  values: T[];
  page?: number;
  pagelen?: number;
  size?: number;
  next?: string;
}

// ============================================================================
// 3. Transport Abstraction (Forge Fetch + Deterministic Test Mock)
// ============================================================================

export interface BitbucketHttpResponse {
  status: number;
  headers?: Record<string, string>;
  bodyText: string;
}

export interface BitbucketTransport {
  request(params: {
    url: string;
    method: 'GET';
    headers: Record<string, string>;
  }): Promise<BitbucketHttpResponse>;
}

export type ForgeFetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
  }
) => Promise<{
  status: number;
  headers?: {
    get?(name: string): string | null;
    forEach?(cb: (value: string, key: string) => void): void;
  };
  text(): Promise<string>;
}>;

/**
 * Create a production `BitbucketTransport` backed by Forge `@forge/api` `fetch`.
 */
export function createForgeBitbucketTransport(
  forgeFetch: ForgeFetchLike
): BitbucketTransport {
  return {
    async request({ url, method, headers }) {
      const safeUrl = assertAllowedBitbucketUrl(url);
      const res = await forgeFetch(safeUrl, {
        method,
        headers,
      });

      const outHeaders: Record<string, string> = {};
      if (res.headers && typeof res.headers.forEach === 'function') {
        res.headers.forEach((value, key) => {
          outHeaders[key.toLowerCase()] = value;
        });
      } else if (res.headers && typeof res.headers.get === 'function') {
        const retryAfter = res.headers.get('retry-after');
        if (retryAfter) outHeaders['retry-after'] = retryAfter;
      }

      const bodyText = await res.text();
      return {
        status: res.status,
        headers: outHeaders,
        bodyText,
      };
    },
  };
}

// ============================================================================
// 4. BitbucketClient Implementation
// ============================================================================

export interface BitbucketClientOptions {
  transport: BitbucketTransport;
  /** Optional Bitbucket Workspace / Repository Access Token (Bearer auth). */
  accessToken?: string;
}

export class BitbucketClient {
  private readonly transport: BitbucketTransport;
  private readonly accessToken?: string;

  constructor(options: BitbucketClientOptions) {
    this.transport = options.transport;
    const trimmed = options.accessToken?.trim();
    this.accessToken = trimmed && trimmed.length > 0 ? trimmed : undefined;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }
    return headers;
  }

  private async getJson<T>(url: string, operation: string): Promise<T> {
    const safeUrl = assertAllowedBitbucketUrl(url);
    let response: BitbucketHttpResponse;
    try {
      response = await this.transport.request({
        url: safeUrl,
        method: 'GET',
        headers: this.buildHeaders(),
      });
    } catch (caught) {
      throw normalizeAdapterError(caught, 'bitbucket', operation);
    }

    if (response.status >= 200 && response.status < 300) {
      if (!response.bodyText.trim()) {
        return {} as T;
      }
      try {
        return JSON.parse(response.bodyText) as T;
      } catch {
        throw new AdapterError({
          system: 'bitbucket',
          kind: 'query_failed',
          httpStatus: response.status,
          message: `Bitbucket returned malformed JSON during ${operation}.`,
        });
      }
    }

    const retryAfterHeader = response.headers?.['retry-after'];
    const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : Number.NaN;
    const retryAfterMs =
      Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.round(retryAfterSec * 1000)
        : undefined;

    let remoteMessage = '';
    try {
      const parsed = JSON.parse(response.bodyText) as {
        error?: { message?: string };
        message?: string;
      };
      remoteMessage = parsed.error?.message || parsed.message || '';
    } catch {
      remoteMessage = response.bodyText.slice(0, 200);
    }

    const cleanDetail = redactSecrets(remoteMessage).trim();
    const detailSuffix = cleanDetail ? `: ${cleanDetail}` : '';

    if (response.status === 401) {
      throw new AdapterError({
        system: 'bitbucket',
        kind: 'authentication_failed',
        httpStatus: 401,
        message: `Bitbucket authentication failed (${operation})${detailSuffix}`,
      });
    }
    if (response.status === 403) {
      throw new AdapterError({
        system: 'bitbucket',
        kind: 'permission_denied',
        httpStatus: 403,
        message: `Bitbucket permission denied (${operation})${detailSuffix}`,
      });
    }
    if (response.status === 429) {
      throw new AdapterError({
        system: 'bitbucket',
        kind: 'rate_limited',
        httpStatus: 429,
        retryAfterMs,
        message: `Bitbucket rate limit reached (${operation})${detailSuffix}`,
      });
    }
    if (response.status === 404) {
      throw new AdapterError({
        system: 'bitbucket',
        kind: 'source_unavailable',
        httpStatus: 404,
        message: `Bitbucket resource not found (${operation})${detailSuffix}`,
      });
    }

    throw new AdapterError({
      system: 'bitbucket',
      kind: response.status >= 500 ? 'source_unavailable' : 'query_failed',
      httpStatus: response.status,
      message: `Bitbucket HTTP ${response.status} during ${operation}${detailSuffix}`,
    });
  }

  /**
   * List repositories in a Bitbucket Cloud workspace.
   */
  public async listRepositories(
    workspace: string,
    opts: { pageLen?: number; nextUrl?: string } = {}
  ): Promise<BitbucketPagedResponse<BitbucketRepositoryDto>> {
    const ws = assertValidBitbucketSlug(workspace, 'workspace');
    const pageLen = Math.max(1, Math.min(100, Math.floor(opts.pageLen ?? 50)));
    const url =
      opts.nextUrl ||
      `${BITBUCKET_API_BASE}/repositories/${encodeURIComponent(ws)}?pagelen=${pageLen}`;
    const res = await this.getJson<BitbucketPagedResponse<BitbucketRepositoryDto>>(
      url,
      `listRepositories(${ws})`
    );
    return {
      values: Array.isArray(res.values) ? res.values : [],
      page: res.page,
      pagelen: res.pagelen,
      size: res.size,
      next: res.next,
    };
  }

  /**
   * List pull requests for a repository (defaults to MERGED + OPEN).
   */
  public async listPullRequests(
    workspace: string,
    repoSlug: string,
    opts: {
      states?: readonly ('MERGED' | 'OPEN' | 'DECLINED' | 'SUPERSEDED')[];
      pageLen?: number;
      nextUrl?: string;
    } = {}
  ): Promise<BitbucketPagedResponse<BitbucketPullRequestDto>> {
    const ws = assertValidBitbucketSlug(workspace, 'workspace');
    const repo = assertValidBitbucketSlug(repoSlug, 'repository');
    const pageLen = Math.max(1, Math.min(50, Math.floor(opts.pageLen ?? 25)));
    const states = opts.states?.length ? opts.states : ['MERGED', 'OPEN'];
    const stateQuery = states
      .map((s) => `state=${encodeURIComponent(s)}`)
      .join('&');
    const url =
      opts.nextUrl ||
      `${BITBUCKET_API_BASE}/repositories/${encodeURIComponent(ws)}/${encodeURIComponent(
        repo
      )}/pullrequests?${stateQuery}&pagelen=${pageLen}`;
    const res = await this.getJson<BitbucketPagedResponse<BitbucketPullRequestDto>>(
      url,
      `listPullRequests(${ws}/${repo})`
    );
    return {
      values: Array.isArray(res.values) ? res.values : [],
      page: res.page,
      pagelen: res.pagelen,
      size: res.size,
      next: res.next,
    };
  }

  /**
   * Fetch full pull request details (includes `participants` with approval state).
   */
  public async getPullRequest(
    workspace: string,
    repoSlug: string,
    pullRequestId: number
  ): Promise<BitbucketPullRequestDto> {
    const ws = assertValidBitbucketSlug(workspace, 'workspace');
    const repo = assertValidBitbucketSlug(repoSlug, 'repository');
    const prNum = Math.floor(pullRequestId);
    const url = `${BITBUCKET_API_BASE}/repositories/${encodeURIComponent(
      ws
    )}/${encodeURIComponent(repo)}/pullrequests/${prNum}`;
    return this.getJson<BitbucketPullRequestDto>(
      url,
      `getPullRequest(${ws}/${repo}#${prNum})`
    );
  }

  /**
   * Fetch changed file paths for a pull request via Bitbucket's diffstat endpoint.
   */
  public async getPullRequestDiffstat(
    workspace: string,
    repoSlug: string,
    pullRequestId: number,
    pageLen = 100
  ): Promise<BitbucketDiffstatEntryDto[]> {
    const ws = assertValidBitbucketSlug(workspace, 'workspace');
    const repo = assertValidBitbucketSlug(repoSlug, 'repository');
    const prNum = Math.floor(pullRequestId);
    const url = `${BITBUCKET_API_BASE}/repositories/${encodeURIComponent(
      ws
    )}/${encodeURIComponent(repo)}/pullrequests/${prNum}/diffstat?pagelen=${Math.max(
      1,
      Math.min(100, Math.floor(pageLen))
    )}`;
    const res = await this.getJson<BitbucketPagedResponse<BitbucketDiffstatEntryDto>>(
      url,
      `getPullRequestDiffstat(${ws}/${repo}#${prNum})`
    );
    return Array.isArray(res.values) ? res.values : [];
  }

  /**
   * Fetch automated CI/build statuses associated with a pull request.
   */
  public async getPullRequestStatuses(
    workspace: string,
    repoSlug: string,
    pullRequestId: number,
    pageLen = 50
  ): Promise<BitbucketCommitStatusDto[]> {
    const ws = assertValidBitbucketSlug(workspace, 'workspace');
    const repo = assertValidBitbucketSlug(repoSlug, 'repository');
    const prNum = Math.floor(pullRequestId);
    const url = `${BITBUCKET_API_BASE}/repositories/${encodeURIComponent(
      ws
    )}/${encodeURIComponent(repo)}/pullrequests/${prNum}/statuses?pagelen=${Math.max(
      1,
      Math.min(100, Math.floor(pageLen))
    )}`;
    const res = await this.getJson<BitbucketPagedResponse<BitbucketCommitStatusDto>>(
      url,
      `getPullRequestStatuses(${ws}/${repo}#${prNum})`
    );
    return Array.isArray(res.values) ? res.values : [];
  }
}