/**
 * ControlTrace v3 — Deterministic Population Selection & Scope Filtering
 *
 * Pure TypeScript module responsible for:
 * 1. Deduplicating normalized Evidence records by stable `id` (keeping the
 *    most recent `capturedAt` with a deterministic tie-breaker).
 * 2. Sorting records canonically so evaluation output is invariant under
 *    arbitrary input reordering.
 * 3. Selecting the in-scope population using target rule kinds, source-level
 *    scope constraints (Jira, Confluence, Ledger), `populationFilter`,
 *    `pathPatterns`, and the `maxRecords` cap.
 */

import {
  evaluatePredicates,
  findMatchedPath,
  isRuleGroup,
  parseTimestampMs,
} from './logic4.ts';
import type {
  ChangeEvidence,
  ConfluencePageEvidence,
  Control,
  ControlScope,
  Evidence,
  JiraIssueEvidence,
  LedgerEvidence,
  RuleNode,
} from './types.ts';

export interface PopulationSelection {
  /** All deduplicated input records sorted deterministically by `id`. */
  deduplicated: Evidence[];
  /** Number of duplicate records collapsed during deduplication. */
  duplicateCount: number;
  /** Evidence kinds referenced by at least one rule in the control's rule tree. */
  targetKinds: Evidence['kind'][];
  /** Count of records matching target kinds and source-level scope filters. */
  matchedCount: number;
  /** Final in-scope records to evaluate (after filters and `maxRecords` cap). */
  population: Evidence[];
  /** Records matching source scope but excluded by `populationFilter` or `pathPatterns`. */
  filteredOutCount: number;
  /** Records excluded because `control.scope.maxRecords` was exceeded. */
  omittedByCapCount: number;
  /** True when `maxRecords` truncated the in-scope population. */
  truncatedByCap: boolean;
  /** Lookup map of all Jira issues present in the deduplicated input (keyed uppercase). */
  jiraByKey: Record<string, JiraIssueEvidence>;
}

// ============================================================================
// 1. Target Kind Discovery
// ============================================================================

/**
 * Walk a recursive RuleNode tree and return the deduplicated list of Evidence
 * kinds targeted by its rules.
 */
export function collectTargetKinds(node: RuleNode): Evidence['kind'][] {
  const kinds = new Set<Evidence['kind']>();

  function visit(current: RuleNode): void {
    if (isRuleGroup(current)) {
      for (const child of current.children) {
        visit(child);
      }
      return;
    }
    kinds.add(current.appliesTo);
  }

  visit(node);
  return Array.from(kinds).sort();
}

// ============================================================================
// 2. Deterministic Deduplication & Canonical Ordering
// ============================================================================

function normalizeLower(value: string): string {
  return value.trim().toLowerCase();
}

function compareEvidenceTieBreak(a: Evidence, b: Evidence): number {
  const aMs = parseTimestampMs(a.provenance.capturedAt) ?? -1;
  const bMs = parseTimestampMs(b.provenance.capturedAt) ?? -1;
  if (aMs !== bMs) {
    return aMs - bMs;
  }

  const aEditMs = parseTimestampMs(a.provenance.lastEditedAt) ?? -1;
  const bEditMs = parseTimestampMs(b.provenance.lastEditedAt) ?? -1;
  if (aEditMs !== bEditMs) {
    return aEditMs - bEditMs;
  }

  // Final deterministic tie-breaker independent of input array order.
  const aJson = JSON.stringify(a);
  const bJson = JSON.stringify(b);
  return aJson < bJson ? -1 : aJson > bJson ? 1 : 0;
}

/**
 * Deduplicate records by `id` (retaining the latest captured record with a
 * deterministic tie-breaker) and sort ascending by `id`.
 */
export function deduplicateAndSortEvidence(records: readonly Evidence[]): {
  deduplicated: Evidence[];
  duplicateCount: number;
} {
  const byId = new Map<string, Evidence>();
  let duplicateCount = 0;

  for (const record of records) {
    const existing = byId.get(record.id);
    if (!existing) {
      byId.set(record.id, record);
      continue;
    }

    duplicateCount += 1;
    if (compareEvidenceTieBreak(record, existing) > 0) {
      byId.set(record.id, record);
    }
  }

  const deduplicated = Array.from(byId.values()).sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  );

  return { deduplicated, duplicateCount };
}

// ============================================================================
// 3. Source-Level Scope Matchers
// ============================================================================

function matchesJiraSourceScope(
  issue: JiraIssueEvidence,
  scope: ControlScope
): boolean {
  const jiraScope = scope.jira;
  if (!jiraScope) {
    return true;
  }

  if (jiraScope.projects.length > 0) {
    const allowedProjects = new Set(jiraScope.projects.map(normalizeLower));
    if (!allowedProjects.has(normalizeLower(issue.projectKey))) {
      return false;
    }
  }

  if (jiraScope.issueTypes && jiraScope.issueTypes.length > 0) {
    const allowedTypes = new Set(jiraScope.issueTypes.map(normalizeLower));
    if (!allowedTypes.has(normalizeLower(issue.issueType))) {
      return false;
    }
  }

  if (jiraScope.from || jiraScope.to) {
    const field = jiraScope.dateField ?? 'created';
    const rawDate =
      field === 'resolved'
        ? issue.resolvedAt
        : field === 'updated'
          ? issue.updatedAt
          : issue.createdAt;
    const recordMs = parseTimestampMs(rawDate);
    if (recordMs === null) {
      return false;
    }
    if (jiraScope.from) {
      const fromMs = parseTimestampMs(jiraScope.from, false);
      if (fromMs !== null && recordMs < fromMs) {
        return false;
      }
    }
    if (jiraScope.to) {
      const toMs = parseTimestampMs(jiraScope.to, true);
      if (toMs !== null && recordMs > toMs) {
        return false;
      }
    }
  }

  return true;
}

function matchesConfluenceSourceScope(
  page: ConfluencePageEvidence,
  scope: ControlScope
): boolean {
  const confScope = scope.confluence;
  if (!confScope) {
    return true;
  }

  if (confScope.spaceKeys.length > 0) {
    const allowedSpaces = new Set(confScope.spaceKeys.map(normalizeLower));
    if (!allowedSpaces.has(normalizeLower(page.spaceKey))) {
      return false;
    }
  }

  if (confScope.labels && confScope.labels.length > 0) {
    const pageLabels = new Set(page.labels.map(normalizeLower));
    const hasRequiredLabel = confScope.labels.some((lbl) =>
      pageLabels.has(normalizeLower(lbl))
    );
    if (!hasRequiredLabel) {
      return false;
    }
  }

  return true;
}

function matchesChangeSourceScope(
  change: ChangeEvidence,
  scope: ControlScope
): boolean {
  const ledgerScope = scope.ledger;
  if (!ledgerScope) {
    return true;
  }

  if (ledgerScope.repositories && ledgerScope.repositories.length > 0) {
    const allowedRepos = new Set(ledgerScope.repositories.map(normalizeLower));
    if (!allowedRepos.has(normalizeLower(change.repository))) {
      return false;
    }
  }

  return true;
}

function matchesLedgerSourceScope(
  record: LedgerEvidence,
  scope: ControlScope
): boolean {
  const ledgerScope = scope.ledger;
  if (!ledgerScope) {
    return true;
  }

  if (ledgerScope.recordTypes.length > 0) {
    const allowedTypes = new Set(ledgerScope.recordTypes.map(normalizeLower));
    if (!allowedTypes.has(normalizeLower(record.recordType))) {
      return false;
    }
  }

  if (ledgerScope.subjects && ledgerScope.subjects.length > 0) {
    const allowedSubjects = new Set(ledgerScope.subjects.map(normalizeLower));
    if (!allowedSubjects.has(normalizeLower(record.subject))) {
      return false;
    }
  }

  return true;
}

function matchesSourceScope(record: Evidence, scope: ControlScope): boolean {
  switch (record.kind) {
    case 'jira_issue':
      return matchesJiraSourceScope(record, scope);
    case 'confluence_page':
      return matchesConfluenceSourceScope(record, scope);
    case 'change':
      return matchesChangeSourceScope(record, scope);
    case 'ledger':
      return matchesLedgerSourceScope(record, scope);
  }
}

// ============================================================================
// 4. Population Selection Pipeline
// ============================================================================

/**
 * Select the deterministic in-scope population for a Control from normalized
 * Evidence records.
 *
 * Step 1: Deduplicate and sort all incoming records.
 * Step 2: Index Jira issues for cross-system rule lookups (R09, R14).
 * Step 3: Match records whose `kind` is targeted by the control's rules and
 *         that satisfy source-level scope filters (`matchedCount`).
 * Step 4: Apply `populationFilter` predicates and `pathPatterns` (for changes).
 * Step 5: Enforce `control.scope.maxRecords` cap with explicit truncation flags.
 */
export function selectPopulation(
  control: Control,
  rawEvidence: readonly Evidence[]
): PopulationSelection {
  const { deduplicated, duplicateCount } = deduplicateAndSortEvidence(rawEvidence);
  const targetKinds = collectTargetKinds(control.rules);
  const targetKindSet = new Set<Evidence['kind']>(targetKinds);

  const jiraByKey: Record<string, JiraIssueEvidence> = {};
  for (const record of deduplicated) {
    if (record.kind === 'jira_issue') {
      jiraByKey[record.key.toUpperCase()] = record;
    }
  }

  const matchedSourceRecords: Evidence[] = [];
  for (const record of deduplicated) {
    if (!targetKindSet.has(record.kind)) {
      continue;
    }
    if (matchesSourceScope(record, control.scope)) {
      matchedSourceRecords.push(record);
    }
  }

  const filteredRecords: Evidence[] = [];
  for (const record of matchedSourceRecords) {
    if (
      record.kind === 'change' &&
      control.scope.pathPatterns &&
      control.scope.pathPatterns.length > 0
    ) {
      const matchedPath = findMatchedPath(
        record.changedPaths,
        control.scope.pathPatterns
      );
      if (matchedPath === null) {
        continue;
      }
    }

    if (!evaluatePredicates(record, control.scope.populationFilter)) {
      continue;
    }

    filteredRecords.push(record);
  }

  const filteredOutCount = matchedSourceRecords.length - filteredRecords.length;
  const maxRecords =
    typeof control.scope.maxRecords === 'number' && control.scope.maxRecords > 0
      ? Math.floor(control.scope.maxRecords)
      : 200;

  const truncatedByCap = filteredRecords.length > maxRecords;
  const population = truncatedByCap
    ? filteredRecords.slice(0, maxRecords)
    : filteredRecords;
  const omittedByCapCount = filteredRecords.length - population.length;

  return {
    deduplicated,
    duplicateCount,
    targetKinds,
    matchedCount: matchedSourceRecords.length,
    population,
    filteredOutCount,
    omittedByCapCount,
    truncatedByCap,
    jiraByKey,
  };
}