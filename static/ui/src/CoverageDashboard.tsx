/**
 * ControlTrace v3 — Operational Coverage Dashboard (WP14A / F17)
 *
 * Implements Section 10 (F17): a compact operational summary on the Overview
 * tab where every single count is interactive and drills down into the matching
 * controls or exceptions — no unclickable vanity numbers.
 *
 * Cards:
 * - Total Configured Controls (clears active filter)
 * - Ready for Review (`ready_for_review`)
 * - Degraded / At Risk (`degraded` | `at_risk`)
 * - Insufficient / Blocked (`insufficient_evidence` | `blocked`)
 * - Stale Evaluations (`staleMarker !== null`)
 * - Controls With Open Findings (`activeFindingCount > 0`)
 * - Expiring / Expired Exceptions (expands cross-control exception drill-down)
 */

import React, { useMemo, useState } from 'react';

// ============================================================================
// 1. Structural Prop Contracts (Compatible with App.tsx View Models)
// ============================================================================

export type CoverageFilterKey =
  | 'all'
  | 'ready'
  | 'attention'
  | 'incomplete'
  | 'stale'
  | 'with_findings'
  | 'unevaluated';

export type CoverageModeFilter = 'all' | 'live' | 'imported' | 'manual';

export interface CoverageControlItem {
  control: {
    id: string;
    name: string;
    statement: string;
    owner?: string;
    severity: 'low' | 'medium' | 'high' | 'critical';
    version: number;
  };
  latestEvaluation: {
    id: string;
    evaluatedAt: string;
    state:
      | 'ready_for_review'
      | 'at_risk'
      | 'degraded'
      | 'blocked'
      | 'insufficient_evidence';
    confidence: 'high' | 'moderate' | 'low' | 'unknown';
    priority: 'low' | 'medium' | 'high' | 'critical';
    scopeSummary: {
      sources: { system: string; mode: string; count: number; capturedAt: string }[];
      truncated: boolean;
    };
  } | null;
  activeFindingCount: number;
  staleMarker: {
    controlId: string;
    reason: string;
    triggeredByIssueKey?: string;
    markedAt: string;
  } | null;
}

export interface CoverageExceptionItem {
  id: string;
  controlId: string;
  scope: {
    repository?: string;
    recordIds?: string[];
  };
  reason: string;
  requester?: string;
  approver?: string;
  owner?: string;
  createdAt: string;
  expiresAt: string;
  compensatingControl?: string;
  status:
    | 'requested'
    | 'approved'
    | 'active'
    | 'expiring_soon'
    | 'expired'
    | 'rejected'
    | 'closed';
}

export interface CoverageDashboardProps {
  controls: CoverageControlItem[];
  exceptions: CoverageExceptionItem[];
  loadingExceptions?: boolean;
  activeFilter: CoverageFilterKey;
  modeFilter: CoverageModeFilter;
  searchQuery: string;
  onFilterChange: (next: CoverageFilterKey) => void;
  onModeFilterChange: (next: CoverageModeFilter) => void;
  onSearchQueryChange: (next: string) => void;
  onOpenControl: (controlId: string) => void;
  onRefreshExceptions?: () => void;
}

// ============================================================================
// 2. Filtering & Formatting Helpers
// ============================================================================

const EXCEPTION_STATUS_LABEL: Record<CoverageExceptionItem['status'], string> = {
  requested: 'Requested',
  approved: 'Approved',
  active: 'Active',
  expiring_soon: 'Expiring soon',
  expired: 'Expired',
  rejected: 'Rejected',
  closed: 'Closed',
};

/**
 * Pure filter helper exported so App.tsx filters the exact same records that
 * CoverageDashboard counts (guarantees 1:1 card-to-table parity).
 */
export function filterCoverageControls<T extends CoverageControlItem>(
  controls: readonly T[],
  filter: CoverageFilterKey,
  modeFilter: CoverageModeFilter,
  searchQuery: string
): T[] {
  const q = searchQuery.trim().toLowerCase();

  return controls.filter((item) => {
    const state = item.latestEvaluation?.state;

    if (filter === 'ready' && state !== 'ready_for_review') return false;
    if (filter === 'attention' && state !== 'degraded' && state !== 'at_risk') {
      return false;
    }
    if (
      filter === 'incomplete' &&
      state !== 'insufficient_evidence' &&
      state !== 'blocked'
    ) {
      return false;
    }
    if (filter === 'stale' && !item.staleMarker) return false;
    if (filter === 'with_findings' && item.activeFindingCount <= 0) return false;
    if (filter === 'unevaluated' && item.latestEvaluation !== null) return false;

    if (modeFilter !== 'all') {
      const sources = item.latestEvaluation?.scopeSummary.sources ?? [];
      if (!sources.some((s) => s.mode === modeFilter)) {
        return false;
      }
    }

    if (q.length > 0) {
      const hay = [
        item.control.id,
        item.control.name,
        item.control.statement,
        item.control.owner ?? '',
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }

    return true;
  });
}

function getFilterLabel(filter: CoverageFilterKey): string {
  switch (filter) {
    case 'all':
      return 'All controls';
    case 'ready':
      return 'Ready for review';
    case 'attention':
      return 'Degraded or At risk';
    case 'incomplete':
      return 'Insufficient evidence or Blocked';
    case 'stale':
      return 'Stale evaluations (need Recheck)';
    case 'with_findings':
      return 'Controls with actionable findings';
    case 'unevaluated':
      return 'Not yet evaluated';
  }
}

// ============================================================================
// 3. CoverageDashboard Component
// ============================================================================

export function CoverageDashboard({
  controls,
  exceptions,
  loadingExceptions = false,
  activeFilter,
  modeFilter,
  searchQuery,
  onFilterChange,
  onModeFilterChange,
  onSearchQueryChange,
  onOpenControl,
  onRefreshExceptions,
}: CoverageDashboardProps): React.ReactElement {
  const [showExceptionsDrawer, setShowExceptionsDrawer] = useState(false);
  const [exceptionFilter, setExceptionFilter] = useState<'attention' | 'all'>('attention');

  const controlNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of controls) {
      map.set(c.control.id, c.control.name);
    }
    return map;
  }, [controls]);

  const metrics = useMemo(() => {
    let ready = 0;
    let attention = 0;
    let incomplete = 0;
    let stale = 0;
    let withFindings = 0;
    let totalOpenFindings = 0;
    let unevaluated = 0;
    let truncatedCount = 0;

    for (const item of controls) {
      if (item.staleMarker) stale += 1;
      if (item.activeFindingCount > 0) {
        withFindings += 1;
        totalOpenFindings += item.activeFindingCount;
      }
      const ev = item.latestEvaluation;
      if (!ev) {
        unevaluated += 1;
        continue;
      }
      if (ev.scopeSummary.truncated) truncatedCount += 1;
      if (ev.state === 'ready_for_review') ready += 1;
      else if (ev.state === 'degraded' || ev.state === 'at_risk') attention += 1;
      else if (ev.state === 'blocked' || ev.state === 'insufficient_evidence') {
        incomplete += 1;
      }
    }

    let expiringExceptions = 0;
    let expiredExceptions = 0;
    let pendingExceptions = 0;

    for (const ex of exceptions) {
      if (ex.status === 'expiring_soon') expiringExceptions += 1;
      else if (ex.status === 'expired') expiredExceptions += 1;
      else if (ex.status === 'requested') pendingExceptions += 1;
    }

    return {
      total: controls.length,
      ready,
      attention,
      incomplete,
      stale,
      withFindings,
      totalOpenFindings,
      unevaluated,
      truncatedCount,
      expiringExceptions,
      expiredExceptions,
      pendingExceptions,
      attentionExceptions: expiringExceptions + expiredExceptions + pendingExceptions,
    };
  }, [controls, exceptions]);

  const displayedExceptions = useMemo(() => {
    const list =
      exceptionFilter === 'attention'
        ? exceptions.filter(
            (ex) =>
              ex.status === 'expiring_soon' ||
              ex.status === 'expired' ||
              ex.status === 'requested'
          )
        : exceptions;

    return [...list].sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
  }, [exceptionFilter, exceptions]);

  const toggleFilter = (key: CoverageFilterKey) => {
    if (key !== 'all' && activeFilter === key) {
      onFilterChange('all');
    } else {
      onFilterChange(key);
    }
  };

  const hasActiveFilters =
    activeFilter !== 'all' || modeFilter !== 'all' || searchQuery.trim().length > 0;

  return (
    <div className="ct-cov-wrap">
      <style>{COVERAGE_STYLES}</style>

      {/* Interactive Coverage Cards — Every Number Drills Down */}
      <div className="ct-cov-grid" role="group" aria-label="Control coverage summary filters">
        <button
          type="button"
          className={`ct-cov-card ${activeFilter === 'all' ? 'ct-cov-card-active' : ''}`}
          aria-pressed={activeFilter === 'all'}
          onClick={() => onFilterChange('all')}
        >
          <span className="ct-cov-label">All Controls</span>
          <span className="ct-cov-value">{metrics.total}</span>
          <span className="ct-cov-sub">
            {metrics.unevaluated > 0
              ? `${metrics.unevaluated} not yet evaluated`
              : 'Click to show all'}
          </span>
        </button>

        <button
          type="button"
          className={`ct-cov-card ${activeFilter === 'ready' ? 'ct-cov-card-active' : ''}`}
          aria-pressed={activeFilter === 'ready'}
          onClick={() => toggleFilter('ready')}
        >
          <span className="ct-cov-label">Ready for Review</span>
          <span className="ct-cov-value ct-cov-pass">{metrics.ready}</span>
          <span className="ct-cov-sub">Complete &amp; passing checks</span>
        </button>

        <button
          type="button"
          className={`ct-cov-card ${activeFilter === 'attention' ? 'ct-cov-card-active' : ''}`}
          aria-pressed={activeFilter === 'attention'}
          onClick={() => toggleFilter('attention')}
        >
          <span className="ct-cov-label">Degraded / At Risk</span>
          <span className="ct-cov-value ct-cov-fail">{metrics.attention}</span>
          <span className="ct-cov-sub">Active failing rules</span>
        </button>

        <button
          type="button"
          className={`ct-cov-card ${activeFilter === 'incomplete' ? 'ct-cov-card-active' : ''}`}
          aria-pressed={activeFilter === 'incomplete'}
          onClick={() => toggleFilter('incomplete')}
        >
          <span className="ct-cov-label">Insufficient / Blocked</span>
          <span className="ct-cov-value ct-cov-purple">{metrics.incomplete}</span>
          <span className="ct-cov-sub">
            {metrics.truncatedCount > 0
              ? `${metrics.truncatedCount} truncated scope(s)`
              : 'Missing or blocked evidence'}
          </span>
        </button>

        <button
          type="button"
          className={`ct-cov-card ${activeFilter === 'stale' ? 'ct-cov-card-active' : ''}`}
          aria-pressed={activeFilter === 'stale'}
          onClick={() => toggleFilter('stale')}
        >
          <span className="ct-cov-label">Stale Evaluations</span>
          <span className={`ct-cov-value ${metrics.stale > 0 ? 'ct-cov-warn' : ''}`}>
            {metrics.stale}
          </span>
          <span className="ct-cov-sub">Evidence changed since run</span>
        </button>

        <button
          type="button"
          className={`ct-cov-card ${
            activeFilter === 'with_findings' ? 'ct-cov-card-active' : ''
          }`}
          aria-pressed={activeFilter === 'with_findings'}
          onClick={() => toggleFilter('with_findings')}
        >
          <span className="ct-cov-label">Open Findings</span>
          <span className="ct-cov-value">{metrics.totalOpenFindings}</span>
          <span className="ct-cov-sub">
            Across {metrics.withFindings} control{metrics.withFindings === 1 ? '' : 's'}
          </span>
        </button>

        <button
          type="button"
          className={`ct-cov-card ${showExceptionsDrawer ? 'ct-cov-card-active' : ''}`}
          aria-expanded={showExceptionsDrawer}
          onClick={() => setShowExceptionsDrawer((prev) => !prev)}
        >
          <span className="ct-cov-label">Exceptions Watch</span>
          <span
            className={`ct-cov-value ${
              metrics.expiredExceptions > 0
                ? 'ct-cov-fail'
                : metrics.expiringExceptions > 0
                  ? 'ct-cov-warn'
                  : ''
            }`}
          >
            {metrics.attentionExceptions}
          </span>
          <span className="ct-cov-sub">
            {metrics.expiringExceptions} expiring · {metrics.expiredExceptions} expired ·{' '}
            {exceptions.length} total
          </span>
        </button>
      </div>

      {/* Filter & Search Toolbar */}
      <div className="ct-cov-toolbar">
        <div className="ct-cov-toolbar-left">
          <input
            type="search"
            className="ct-cov-search"
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
            placeholder="Filter controls by name, statement, or owner..."
            aria-label="Filter controls"
          />

          <div className="ct-cov-mode-group" role="group" aria-label="Evidence mode filter">
            {(['all', 'live', 'imported', 'manual'] as CoverageModeFilter[]).map((mode) => (
              <button
                key={mode}
                type="button"
                className={`ct-cov-chip ${modeFilter === mode ? 'ct-cov-chip-active' : ''}`}
                aria-pressed={modeFilter === mode}
                onClick={() => onModeFilterChange(mode)}
              >
                {mode === 'all'
                  ? 'All Modes'
                  : mode === 'live'
                    ? '● Live'
                    : mode === 'imported'
                      ? '◆ Imported'
                      : '✎ Manual'}
              </button>
            ))}
          </div>
        </div>

        <div className="ct-cov-toolbar-right">
          {hasActiveFilters && (
            <>
              <span className="ct-cov-active-hint">
                Showing: <strong>{getFilterLabel(activeFilter)}</strong>
                {modeFilter !== 'all' ? ` · ${modeFilter}` : ''}
              </span>
              <button
                type="button"
                className="ct-cov-link"
                onClick={() => {
                  onFilterChange('all');
                  onModeFilterChange('all');
                  onSearchQueryChange('');
                }}
              >
                Clear filters
              </button>
            </>
          )}
        </div>
      </div>

      {/* Cross-Control Exceptions Watchlist Drill-Down (F13 / F17) */}
      {showExceptionsDrawer && (
        <div className="ct-cov-exc-panel">
          <div className="ct-cov-exc-head">
            <div>
              <h3 className="ct-cov-exc-title">
                Tenant Exceptions Watchlist ({displayedExceptions.length} shown of{' '}
                {exceptions.length})
              </h3>
              <p className="ct-cov-exc-sub">
                Expiring exceptions warn 14 days before expiry; expired exceptions stop covering
                failures on the next Recheck.
              </p>
            </div>
            <div className="ct-cov-exc-actions">
              <button
                type="button"
                className={`ct-cov-chip ${
                  exceptionFilter === 'attention' ? 'ct-cov-chip-active' : ''
                }`}
                onClick={() => setExceptionFilter('attention')}
              >
                Needs Attention ({metrics.attentionExceptions})
              </button>
              <button
                type="button"
                className={`ct-cov-chip ${exceptionFilter === 'all' ? 'ct-cov-chip-active' : ''}`}
                onClick={() => setExceptionFilter('all')}
              >
                All Exceptions ({exceptions.length})
              </button>
              {onRefreshExceptions && (
                <button
                  type="button"
                  className="ct-cov-chip"
                  disabled={loadingExceptions}
                  onClick={onRefreshExceptions}
                >
                  {loadingExceptions ? 'Refreshing...' : 'Refresh'}
                </button>
              )}
              <button
                type="button"
                className="ct-cov-link"
                onClick={() => setShowExceptionsDrawer(false)}
              >
                Hide
              </button>
            </div>
          </div>

          {displayedExceptions.length === 0 ? (
            <p className="ct-cov-exc-empty">
              {exceptionFilter === 'attention'
                ? 'No pending, expiring, or expired exceptions right now.'
                : 'No exceptions have been requested across this site yet.'}
            </p>
          ) : (
            <div className="ct-cov-table-wrap">
              <table className="ct-cov-table">
                <thead>
                  <tr>
                    <th>Exception</th>
                    <th>Control</th>
                    <th>Status</th>
                    <th>Owner / Approver</th>
                    <th>Expires</th>
                    <th>Drill-Down</th>
                  </tr>
                </thead>
                <tbody>
                  {displayedExceptions.map((ex) => (
                    <tr key={ex.id}>
                      <td>
                        <div className="ct-cov-bold">{ex.id}</div>
                        <div className="ct-cov-muted">{ex.reason}</div>
                      </td>
                      <td>{controlNameMap.get(ex.controlId) ?? ex.controlId}</td>
                      <td>
                        <span className={`ct-cov-pill ct-cov-exc-${ex.status}`}>
                          {EXCEPTION_STATUS_LABEL[ex.status]}
                        </span>
                      </td>
                      <td>
                        <div>Owner: {ex.owner ?? '—'}</div>
                        <div className="ct-cov-muted">Approver: {ex.approver ?? 'Pending'}</div>
                      </td>
                      <td className="ct-cov-bold">{ex.expiresAt}</td>
                      <td>
                        <button
                          type="button"
                          className="ct-cov-link"
                          onClick={() => onOpenControl(ex.controlId)}
                        >
                          Open Control →
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 4. Scoped Styles
// ============================================================================

const COVERAGE_STYLES = `
  .ct-cov-wrap {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .ct-cov-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 10px;
  }
  .ct-cov-card {
    text-align: left;
    background: #FFFFFF;
    border: 1px solid #DCDFE4;
    border-radius: 8px;
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 3px;
    cursor: pointer;
    transition: border-color 0.15s ease, box-shadow 0.15s ease, background-color 0.15s ease;
    font-family: inherit;
  }
  .ct-cov-card:hover {
    border-color: #0C66E4;
    background: #FAFBFC;
  }
  .ct-cov-card:focus-visible {
    outline: 2px solid #0C66E4;
    outline-offset: 2px;
  }
  .ct-cov-card-active {
    border-color: #0C66E4;
    background: #E9F2FF;
    box-shadow: 0 0 0 1px #0C66E4;
  }
  .ct-cov-label {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #626F86;
  }
  .ct-cov-value {
    font-size: 22px;
    font-weight: 700;
    color: #172B4D;
    line-height: 1.2;
  }
  .ct-cov-sub {
    font-size: 11px;
    color: #626F86;
  }
  .ct-cov-pass { color: #216E4E; }
  .ct-cov-fail { color: #AE2E24; }
  .ct-cov-warn { color: #974F0C; }
  .ct-cov-purple { color: #5E4DB2; }

  .ct-cov-toolbar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    background: #FFFFFF;
    border: 1px solid #DCDFE4;
    border-radius: 8px;
    padding: 10px 14px;
  }
  .ct-cov-toolbar-left {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    flex: 1 1 320px;
  }
  .ct-cov-toolbar-right {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .ct-cov-search {
    flex: 1 1 220px;
    min-width: 180px;
    padding: 7px 10px;
    border: 1px solid #C1C7D0;
    border-radius: 6px;
    font-size: 13px;
    font-family: inherit;
    color: #172B4D;
    background: #FFFFFF;
  }
  .ct-cov-mode-group {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .ct-cov-chip {
    border: 1px solid #DCDFE4;
    background: #F7F8F9;
    color: #44546F;
    border-radius: 999px;
    padding: 4px 10px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    font-family: inherit;
  }
  .ct-cov-chip:hover {
    background: #EBECF0;
  }
  .ct-cov-chip-active {
    background: #0C66E4;
    border-color: #0C66E4;
    color: #FFFFFF;
  }
  .ct-cov-active-hint {
    font-size: 12px;
    color: #44546F;
  }
  .ct-cov-link {
    background: none;
    border: none;
    padding: 0;
    color: #0C66E4;
    font-size: 12px;
    font-weight: 600;
    text-decoration: underline;
    cursor: pointer;
    font-family: inherit;
  }

  .ct-cov-exc-panel {
    background: #FFFFFF;
    border: 1px solid #85B8FF;
    border-radius: 8px;
    padding: 14px 16px;
  }
  .ct-cov-exc-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 10px;
    margin-bottom: 10px;
  }
  .ct-cov-exc-title {
    margin: 0;
    font-size: 14px;
    color: #172B4D;
  }
  .ct-cov-exc-sub {
    margin: 3px 0 0;
    font-size: 12px;
    color: #626F86;
  }
  .ct-cov-exc-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .ct-cov-exc-empty {
    margin: 8px 0 0;
    font-size: 12px;
    color: #626F86;
  }
  .ct-cov-table-wrap { overflow-x: auto; }
  .ct-cov-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
  }
  .ct-cov-table th {
    text-align: left;
    padding: 7px 9px;
    border-bottom: 2px solid #DFE1E6;
    font-size: 10px;
    text-transform: uppercase;
    color: #626F86;
  }
  .ct-cov-table td {
    padding: 8px 9px;
    border-bottom: 1px solid #EBECF0;
    vertical-align: top;
  }
  .ct-cov-bold { font-weight: 600; color: #172B4D; }
  .ct-cov-muted { color: #626F86; font-size: 11px; }
  .ct-cov-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    white-space: nowrap;
  }
  .ct-cov-exc-active, .ct-cov-exc-approved { background: #DCFFF1; color: #216E4E; }
  .ct-cov-exc-requested { background: #E9F2FF; color: #0055CC; }
  .ct-cov-exc-expiring_soon { background: #FFF7D6; color: #7F5F01; }
  .ct-cov-exc-expired, .ct-cov-exc-rejected { background: #FFECEB; color: #AE2E24; }
  .ct-cov-exc-closed { background: #F1F2F4; color: #44546F; }
`;

export default CoverageDashboard;