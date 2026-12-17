/**
 * ControlTrace v3 — Four-Outcome Logic, Hashing & Predicate Engine
 *
 * Pure TypeScript utilities for:
 * 1. Four-outcome group combination (ALL, ANY, AT_LEAST) where unknown never
 *    collapses into pass.
 * 2. Deterministic SHA-1 keys for findings, write idempotency, and record
 *    change detection (stable across rechecks and array reordering).
 * 3. Normalized field access, readability checks, path-prefix matching, and
 *    predicate evaluation used by scope filters and rule `when` guards.
 */

import { createHash } from 'node:crypto';
import type {
  Evidence,
  Outcome,
  Predicate,
  Rule,
  RuleGroup,
  RuleNode,
} from './types.ts';

export const MS_PER_DAY = 24 * 60 * 60 * 1000;

// ============================================================================
// 1. Rule Tree Type Guards
// ============================================================================

export function isRuleGroup(node: RuleNode): node is RuleGroup {
  return 'op' in node && Array.isArray(node.children);
}

export function isRule(node: RuleNode): node is Rule {
  return !isRuleGroup(node);
}

// ============================================================================
// 2. Four-Outcome Group Logic (Section 9.1)
// ============================================================================

/**
 * Combine child outcomes using four-outcome group semantics.
 *
 * Rules:
 * - `not_applicable` children are excluded before evaluating the group.
 * - If no applicable children remain, the group returns `not_applicable`.
 * - `ALL`: passes iff every applicable child passes; fails if any child fails;
 *   otherwise `unknown`.
 * - `ANY`: passes if any child passes; fails iff every applicable child fails;
 *   otherwise `unknown`.
 * - `AT_LEAST(n)`: passes if passes >= n; fails if passes + unknowns < n;
 *   otherwise `unknown`.
 */
export function combineGroupOutcomes(
  op: RuleGroup['op'],
  childOutcomes: readonly Outcome[],
  min?: number
): Outcome {
  const applicable = childOutcomes.filter((o) => o !== 'not_applicable');
  if (applicable.length === 0) {
    return 'not_applicable';
  }

  let passes = 0;
  let fails = 0;
  let unknowns = 0;

  for (const outcome of applicable) {
    if (outcome === 'pass') passes += 1;
    else if (outcome === 'fail') fails += 1;
    else if (outcome === 'unknown') unknowns += 1;
  }

  if (op === 'all') {
    if (fails > 0) return 'fail';
    if (unknowns > 0) return 'unknown';
    return 'pass';
  }

  if (op === 'any') {
    if (passes > 0) return 'pass';
    if (unknowns > 0) return 'unknown';
    return 'fail';
  }

  // op === 'at_least'
  const threshold = typeof min === 'number' && Number.isFinite(min) ? Math.floor(min) : 1;
  if (threshold <= 0) {
    return 'pass';
  }
  if (passes >= threshold) {
    return 'pass';
  }
  if (passes + unknowns < threshold) {
    return 'fail';
  }
  return 'unknown';
}

/**
 * Roll up multiple rule outcomes for a single record to its worst applicable state.
 * Severity precedence: fail > unknown > pass > not_applicable.
 */
export function worstOutcome(outcomes: readonly Outcome[]): Outcome {
  let hasPass = false;
  let hasUnknown = false;

  for (const outcome of outcomes) {
    if (outcome === 'fail') return 'fail';
    if (outcome === 'unknown') hasUnknown = true;
    if (outcome === 'pass') hasPass = true;
  }

  if (hasUnknown) return 'unknown';
  if (hasPass) return 'pass';
  return 'not_applicable';
}

// ============================================================================
// 3. Deterministic SHA-1 Hashing & Canonical Serialization
// ============================================================================

function sha1Hex(input: string): string {
  return createHash('sha1').update(input, 'utf8').digest('hex');
}

/**
 * Stable finding key across rechecks and evidence reordering:
 * `sha1(controlId | ruleId | recordId)`.
 */
export function computeFindingKey(
  controlId: string,
  ruleId: string,
  recordId: string
): string {
  return sha1Hex(`${controlId}|${ruleId}|${recordId}`);
}

/**
 * Stable write-action idempotency key:
 * `sha1(controlId | evaluationId | actionType | targetScope)`.
 */
export function computeIdempotencyKey(
  controlId: string,
  evaluationId: string,
  actionType: string,
  targetScope: string
): string {
  return sha1Hex(`${controlId}|${evaluationId}|${actionType}|${targetScope}`);
}

/**
 * Recursively canonicalize a value with sorted object keys so identical
 * structures always serialize to the exact same string.
 */
function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const val = (value as Record<string, unknown>)[key];
    if (val !== undefined) {
      sorted[key] = canonicalize(val);
    }
  }
  return sorted;
}

/**
 * Compute a deterministic content hash for an Evidence record.
 *
 * Excludes volatile capture metadata (`capturedAt`, `displayTags`) so a
 * recheck against unchanged source data preserves `false_positive` triage
 * decisions, while any real change to fields, approvals, links, or status
 * produces a new hash and automatically reopens the finding.
 */
export function computeRecordHash(evidence: Evidence): string {
  const { provenance, ...content } = evidence;
  const stableEnvelope = {
    mode: provenance.mode,
    system: provenance.system,
    sourceId: provenance.sourceId,
    content,
  };
  return sha1Hex(JSON.stringify(canonicalize(stableEnvelope)));
}

// ============================================================================
// 4. Date, String & Path Helpers
// ============================================================================

/**
 * Parse an ISO-8601 date or timestamp string into epoch milliseconds.
 * Date-only values (`YYYY-MM-DD`) are treated as end-of-day UTC (`23:59:59.999Z`)
 * when `endOfDayForDateOnly` is true (useful for Jira `duedate` comparisons).
 */
export function parseTimestampMs(
  value: string | undefined | null,
  endOfDayForDateOnly = false
): number | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const suffix = endOfDayForDateOnly ? 'T23:59:59.999Z' : 'T00:00:00.000Z';
    const ms = Date.parse(`${trimmed}${suffix}`);
    return Number.isNaN(ms) ? null : ms;
  }

  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Elapsed days from `startIso` to `endIso` (can be negative if end < start).
 * Returns null if either timestamp is missing or unparseable.
 */
export function elapsedDays(
  startIso: string | undefined | null,
  endIso: string | undefined | null
): number | null {
  const startMs = parseTimestampMs(startIso);
  const endMs = parseTimestampMs(endIso);
  if (startMs === null || endMs === null) return null;
  return (endMs - startMs) / MS_PER_DAY;
}

/**
 * Check whether any changed path starts with at least one configured prefix.
 */
export function findMatchedPath(
  changedPaths: readonly string[],
  pathPatterns: readonly string[]
): string | null {
  if (pathPatterns.length === 0) return null;
  const normalizedPatterns = pathPatterns
    .map((p) => p.trim().toLowerCase().replace(/^\/+/, ''))
    .filter(Boolean);

  for (const rawPath of changedPaths) {
    const normalizedPath = rawPath.trim().toLowerCase().replace(/^\/+/, '');
    for (const pattern of normalizedPatterns) {
      if (normalizedPath.startsWith(pattern)) {
        return rawPath;
      }
    }
  }
  return null;
}

// ============================================================================
// 5. Normalized Field Reader & Predicate Evaluation
// ============================================================================

/**
 * Check whether a field on an evidence record was readable during collection.
 * Returns `false` only when the adapter explicitly flagged the field unreadable.
 */
export function isFieldReadable(evidence: Evidence, field: string): boolean {
  if (evidence.kind === 'jira_issue') {
    const direct = evidence.fieldsReadable[field];
    if (direct === false) return false;
    const lower = evidence.fieldsReadable[field.toLowerCase()];
    if (lower === false) return false;
    return true;
  }
  if (evidence.kind === 'confluence_page' && evidence.fieldsReadable) {
    const direct = evidence.fieldsReadable[field];
    if (direct === false) return false;
    return true;
  }
  return true;
}

/**
 * Read a named field from any normalized Evidence variant.
 * Supports dot paths (e.g. `provenance.mode`), Jira normalized aliases
 * (`duedate` -> `dueDate`), Jira `fields[field]`, and Ledger `attributes[field]`.
 */
export function readEvidenceField(evidence: Evidence, field: string): unknown {
  const trimmed = field.trim();
  if (!trimmed) return undefined;

  if (trimmed.includes('.')) {
    const parts = trimmed.split('.');
    let current: unknown = evidence;
    for (const part of parts) {
      if (current === null || current === undefined || typeof current !== 'object') {
        return undefined;
      }
      current = (current as Record<string, unknown>)[part];
    }
    return current;
  }

  // Jira field aliases so rule configs work with either Jira API names or normalized names.
  if (evidence.kind === 'jira_issue') {
    const lower = trimmed.toLowerCase();
    if (lower === 'duedate') return evidence.dueDate ?? evidence.fields.duedate;
    if (lower === 'issuetype') return evidence.issueType;
    if (lower === 'projectkey' || lower === 'project') return evidence.projectKey;
    if (lower === 'statuscategory') return evidence.statusCategory;
    if (lower === 'created' || lower === 'createdat') return evidence.createdAt;
    if (lower === 'resolved' || lower === 'resolutiondate' || lower === 'resolvedat') {
      return evidence.resolvedAt;
    }
    if (lower === 'updated' || lower === 'updatedat') return evidence.updatedAt;
    if (trimmed in evidence) {
      return (evidence as unknown as Record<string, unknown>)[trimmed];
    }
    if (trimmed in evidence.fields) {
      return evidence.fields[trimmed];
    }
    if (lower in evidence.fields) {
      return evidence.fields[lower];
    }
    return undefined;
  }

  if (evidence.kind === 'confluence_page') {
    const lower = trimmed.toLowerCase();
    if (lower === 'ownerlabel') {
      if (evidence.ownerLabel) return evidence.ownerLabel;
      const found = evidence.labels.find((l) => {
        const lbl = l.toLowerCase();
        return lbl.startsWith('owner-') || lbl.startsWith('owner:');
      });
      return found ? found.slice(6).trim() || undefined : undefined;
    }
    if (lower === 'owner') {
      if (evidence.ownerLabel) return evidence.ownerLabel;
      const found = evidence.labels.find((l) => {
        const lbl = l.toLowerCase();
        return lbl.startsWith('owner-') || lbl.startsWith('owner:');
      });
      return found ? found.slice(6).trim() || undefined : evidence.ownerAccountId;
    }
    if (lower === 'lastupdatedat' || lower === 'updatedat') return evidence.lastUpdatedAt;
    if (trimmed in evidence) {
      return (evidence as unknown as Record<string, unknown>)[trimmed];
    }
    return undefined;
  }

  if (evidence.kind === 'ledger') {
    if (trimmed in evidence) {
      return (evidence as unknown as Record<string, unknown>)[trimmed];
    }
    return evidence.attributes[trimmed];
  }

  // ChangeEvidence
  if (trimmed in evidence) {
    return (evidence as unknown as Record<string, unknown>)[trimmed];
  }
  return undefined;
}

function normalizeScalar(value: unknown): unknown {
  return typeof value === 'string' ? value.trim().toLowerCase() : value;
}

function isPresent(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function compareOrdered(actual: unknown, target: unknown): number | null {
  if (typeof actual === 'number' && typeof target === 'number') {
    return actual - target;
  }
  if (typeof actual === 'string' && typeof target === 'string') {
    const aMs = parseTimestampMs(actual);
    const tMs = parseTimestampMs(target);
    if (aMs !== null && tMs !== null) {
      return aMs - tMs;
    }
    const aNum = Number(actual);
    const tNum = Number(target);
    if (!Number.isNaN(aNum) && !Number.isNaN(tNum)) {
      return aNum - tNum;
    }
  }
  return null;
}

/**
 * Evaluate a single Predicate against a normalized Evidence record.
 */
export function evaluatePredicate(evidence: Evidence, predicate: Predicate): boolean {
  const actual = readEvidenceField(evidence, predicate.field);

  switch (predicate.op) {
    case 'exists': {
      const wantExists = predicate.value === undefined ? true : Boolean(predicate.value);
      return isPresent(actual) === wantExists;
    }

    case 'eq': {
      if (Array.isArray(actual)) {
        const target = normalizeScalar(predicate.value);
        return actual.some((item) => normalizeScalar(item) === target);
      }
      return normalizeScalar(actual) === normalizeScalar(predicate.value);
    }

    case 'ne': {
      if (Array.isArray(actual)) {
        const target = normalizeScalar(predicate.value);
        return !actual.some((item) => normalizeScalar(item) === target);
      }
      return normalizeScalar(actual) !== normalizeScalar(predicate.value);
    }

    case 'in': {
      const list = Array.isArray(predicate.value) ? predicate.value : [predicate.value];
      const normalizedList = list.map(normalizeScalar);
      if (Array.isArray(actual)) {
        return actual.some((item) => normalizedList.includes(normalizeScalar(item)));
      }
      return normalizedList.includes(normalizeScalar(actual));
    }

    case 'contains': {
      const target = normalizeScalar(predicate.value);
      if (Array.isArray(actual)) {
        return actual.some((item) => normalizeScalar(item) === target);
      }
      if (typeof actual === 'string' && typeof target === 'string') {
        return actual.toLowerCase().includes(target);
      }
      return false;
    }

    case 'gt': {
      const diff = compareOrdered(actual, predicate.value);
      return diff !== null && diff > 0;
    }

    case 'lt': {
      const diff = compareOrdered(actual, predicate.value);
      return diff !== null && diff < 0;
    }

    default:
      return false;
  }
}

/**
 * Return true iff every predicate in the list holds (empty list returns true).
 */
export function evaluatePredicates(
  evidence: Evidence,
  predicates: readonly Predicate[] | undefined
): boolean {
  if (!predicates || predicates.length === 0) return true;
  return predicates.every((p) => evaluatePredicate(evidence, p));
}