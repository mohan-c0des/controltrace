/**
 * ControlTrace v3 — Shared Adapter Error Taxonomy & Redaction (WP04A)
 *
 * Used by Jira, Confluence, Ledger, and Bitbucket adapters to:
 * 1. Classify HTTP/network failures into deterministic `CollectionErrorKind` values
 *    so the domain evaluator fails closed (`blocked` vs `insufficient_evidence`).
 * 2. Redact authorization headers, bearer tokens, and credential-like strings
 *    before any error message is stored or returned to the UI (Layer 4 security).
 * 3. Extract readable error details from Atlassian Jira v3 and Confluence v2 payloads.
 */

import type {
  CollectionError,
  CollectionErrorKind,
  System,
} from '../domain/types.ts';

const MAX_ERROR_MESSAGE_LENGTH = 400;

// ============================================================================
// 1. Secret & Credential Redaction (Defense-in-Depth Layer 4)
// ============================================================================

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  // Authorization header values (Bearer, Basic, Token)
  [/(authorization\s*[:=]\s*)(bearer|basic|token)\s+[^\s,;'"`]+/gi, '$1$2 [REDACTED]'],
  [/\b(bearer|basic)\s+[a-zA-Z0-9._~+/=-]{12,}/gi, '$1 [REDACTED]'],
  // JWT-shaped tokens (header.payload.signature)
  [/\beyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}\b/g, '[REDACTED_JWT]'],
  // Key-value query or log secrets (token, api_key, secret, password, access_token)
  [
    /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret|token)\s*[:=]\s*["']?)[^\s&"',;]+/gi,
    '$1[REDACTED]',
  ],
];

/**
 * Redact token-like values and bound message length so errors never leak
 * credentials or raw HTML dumps into Forge storage, audit logs, or the UI.
 */
export function redactSecrets(input: string): string {
  let clean = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    clean = clean.replace(pattern, replacement);
  }
  clean = clean.replace(/\s+/g, ' ').trim();
  if (clean.length > MAX_ERROR_MESSAGE_LENGTH) {
    return `${clean.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...`;
  }
  return clean;
}

// ============================================================================
// 2. Atlassian Error Payload Extraction
// ============================================================================

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Extract a concise, human-readable message from Jira REST v3 or Confluence v2
 * JSON error payloads, redacting any sensitive strings.
 */
export function extractAtlassianErrorDetail(body: unknown): string | undefined {
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (!trimmed) return undefined;
    // Avoid surfacing raw HTML error pages from upstream proxies.
    if (trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<html')) {
      return 'Upstream service returned an HTML error page.';
    }
    return redactSecrets(trimmed);
  }

  if (!isRecord(body)) {
    return undefined;
  }

  const parts: string[] = [];

  // Jira REST v3: { errorMessages: string[], errors: Record<string, string> }
  if (Array.isArray(body.errorMessages)) {
    for (const msg of body.errorMessages) {
      if (typeof msg === 'string' && msg.trim()) {
        parts.push(msg.trim());
      }
    }
  }

  if (isRecord(body.errors)) {
    for (const [field, msg] of Object.entries(body.errors)) {
      if (typeof msg === 'string' && msg.trim()) {
        parts.push(`${field}: ${msg.trim()}`);
      }
    }
  }

  // Confluence REST v2: { errors: [{ status, code, title, detail }] }
  if (Array.isArray(body.errors)) {
    for (const entry of body.errors) {
      if (isRecord(entry)) {
        const title = typeof entry.title === 'string' ? entry.title.trim() : '';
        const detail = typeof entry.detail === 'string' ? entry.detail.trim() : '';
        const combined = [title, detail].filter(Boolean).join(' — ');
        if (combined) parts.push(combined);
      }
    }
  }

  // Generic Atlassian error: { message: string }
  if (typeof body.message === 'string' && body.message.trim()) {
    parts.push(body.message.trim());
  }

  if (parts.length === 0) {
    return undefined;
  }

  return redactSecrets(Array.from(new Set(parts)).join('; '));
}

// ============================================================================
// 3. Typed AdapterError & HTTP Classification
// ============================================================================

export interface AdapterErrorInit {
  system: System;
  kind: CollectionErrorKind;
  message: string;
  httpStatus?: number;
  retryAfterMs?: number;
  required?: boolean;
  cause?: unknown;
}

export class AdapterError extends Error {
  public readonly system: System;
  public readonly kind: CollectionErrorKind;
  public readonly httpStatus?: number;
  public readonly retryAfterMs?: number;
  public readonly required: boolean;

  constructor(init: AdapterErrorInit) {
    super(redactSecrets(init.message));
    this.name = 'AdapterError';
    this.system = init.system;
    this.kind = init.kind;
    this.httpStatus = init.httpStatus;
    this.retryAfterMs = init.retryAfterMs;
    this.required = init.required ?? true;
    if (init.cause !== undefined) {
      (this as { cause?: unknown }).cause = init.cause;
    }
  }

  public isRetryable(): boolean {
    return (
      this.kind === 'rate_limited' ||
      this.kind === 'timeout' ||
      (this.kind === 'source_unavailable' &&
        (this.httpStatus === undefined || this.httpStatus >= 500))
    );
  }

  public toCollectionError(): CollectionError {
    return {
      system: this.system,
      kind: this.kind,
      message: this.message,
      required: this.required,
    };
  }
}

/**
 * Parse an HTTP `Retry-After` header (either integer seconds or HTTP-date)
 * into a bounded millisecond delay.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  maxDelayMs = 15_000
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(maxDelayMs, Math.round(seconds * 1000));
  }

  const targetMs = Date.parse(trimmed);
  if (!Number.isNaN(targetMs)) {
    const delta = targetMs - Date.now();
    if (delta > 0) {
      return Math.min(maxDelayMs, delta);
    }
  }

  return undefined;
}

/**
 * Classify a non-2xx HTTP response from an Atlassian or external API into a
 * deterministic `AdapterError`.
 *
 * Classification rules (Sections 10 F15 & 15.2 WP04):
 * - 401 -> `authentication_failed` (blocks evaluation)
 * - 403 -> `permission_denied` (blocks evaluation)
 * - 400 / 422 -> `query_failed` (e.g., invalid JQL or invalid field reference)
 * - 404 -> `source_unavailable` (project, issue, or page missing or inaccessible)
 * - 408 / 504 -> `timeout`
 * - 429 -> `rate_limited`
 * - 5xx / other -> `source_unavailable`
 */
export function classifyHttpError(params: {
  system: System;
  status: number;
  body?: unknown;
  retryAfterHeader?: string | null;
  operation?: string;
  required?: boolean;
}): AdapterError {
  const { system, status, body, retryAfterHeader, operation, required = true } = params;
  const detail = extractAtlassianErrorDetail(body);
  const opPrefix = operation ? `${operation}: ` : '';

  let kind: CollectionErrorKind;
  let fallbackMessage: string;

  if (status === 401) {
    kind = 'authentication_failed';
    fallbackMessage = `Authentication failed for ${system} (HTTP 401).`;
  } else if (status === 403) {
    kind = 'permission_denied';
    fallbackMessage = `Missing required permission or access denied on ${system} (HTTP 403).`;
  } else if (status === 400 || status === 422) {
    kind = 'query_failed';
    fallbackMessage = `Invalid query or request parameters for ${system} (HTTP ${status}).`;
  } else if (status === 404) {
    kind = 'source_unavailable';
    fallbackMessage = `Requested ${system} resource was not found or is not visible to the current user (HTTP 404).`;
  } else if (status === 408 || status === 504) {
    kind = 'timeout';
    fallbackMessage = `${system} request timed out (HTTP ${status}).`;
  } else if (status === 429) {
    kind = 'rate_limited';
    fallbackMessage = `${system} rate limit reached (HTTP 429). Retry shortly.`;
  } else {
    kind = 'source_unavailable';
    fallbackMessage = `${system} service error (HTTP ${status}).`;
  }

  const message = detail ? `${opPrefix}${detail} (HTTP ${status})` : `${opPrefix}${fallbackMessage}`;

  return new AdapterError({
    system,
    kind,
    message,
    httpStatus: status,
    retryAfterMs: status === 429 ? parseRetryAfterMs(retryAfterHeader) : undefined,
    required,
  });
}

/**
 * Convert any thrown value into a redacted, deterministic `AdapterError`.
 */
export function normalizeAdapterError(
  err: unknown,
  system: System,
  operation?: string,
  required = true
): AdapterError {
  if (err instanceof AdapterError) {
    return err;
  }

  const opPrefix = operation ? `${operation}: ` : '';

  if (err instanceof Error) {
    const lowerName = err.name.toLowerCase();
    const lowerMsg = err.message.toLowerCase();

    if (
      lowerName.includes('abort') ||
      lowerName.includes('timeout') ||
      lowerMsg.includes('timed out') ||
      lowerMsg.includes('timeout')
    ) {
      return new AdapterError({
        system,
        kind: 'timeout',
        message: `${opPrefix}${err.message || 'Request timed out.'}`,
        required,
        cause: err,
      });
    }

    if (
      lowerMsg.includes('403') ||
      lowerMsg.includes('forbidden') ||
      lowerMsg.includes('missing scope') ||
      lowerMsg.includes('not permitted')
    ) {
      return new AdapterError({
        system,
        kind: 'permission_denied',
        message: `${opPrefix}${err.message}`,
        httpStatus: 403,
        required,
        cause: err,
      });
    }

    if (lowerMsg.includes('401') || lowerMsg.includes('unauthorized')) {
      return new AdapterError({
        system,
        kind: 'authentication_failed',
        message: `${opPrefix}${err.message}`,
        httpStatus: 401,
        required,
        cause: err,
      });
    }

    return new AdapterError({
      system,
      kind: 'source_unavailable',
      message: `${opPrefix}${err.message || 'Unexpected adapter failure.'}`,
      required,
      cause: err,
    });
  }

  return new AdapterError({
    system,
    kind: 'source_unavailable',
    message: `${opPrefix}${String(err)}`,
    required,
  });
}

/**
 * Convenience helper converting any caught error directly into a `CollectionError`.
 */
export function toCollectionError(
  err: unknown,
  system: System,
  operation?: string,
  required = true
): CollectionError {
  return normalizeAdapterError(err, system, operation, required).toCollectionError();
}