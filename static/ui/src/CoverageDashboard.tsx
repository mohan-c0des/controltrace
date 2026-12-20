/**
 * ControlTrace v3 — Operational Coverage Dashboard (UI Batch 3 / F17)
 *
 * Implements Section 10 (F17): an interactive operational summary on the
 * Overview workspace where every metric card drills down into the exact
 * matching controls or cross-control exceptions — zero unclickable vanity stats.
 *
 * Preserves 100% of existing props, types, and `filterCoverageControls` parity
 * while upgrading visual hierarchy, icons, and loading animations.
 */

import React, { useMemo, useState } from 'react';
import { Icon, SkeletonTable, Spinner, type IconName } from './UiPrimitives';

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

  const cards: {
    id: string;
    filterKey?: CoverageFilterKey;
    label: string;
    value: number;
    sub: string;
    icon: IconName;
    tone: 'blue' | 'pass' | 'fail' | 'purple' | 'warn' | 'slate';
    active: boolean;
    onClick: () => void;
    isExceptions?: boolean;
  }[] = [
    {
      id: 'all',
      filterKey: 'all',
      label: 'All Controls',
      value: metrics.total,
      sub:
        metrics.unevaluated > 0
          ? `${metrics.unevaluated} not yet evaluated`
          : 'Click to show all',
      icon: 'shield',
      tone: 'blue',
      active: activeFilter === 'all',
      onClick: () => onFilterChange('all'),
    },
    {
      id: 'ready',
      filterKey: 'ready',
      label: 'Ready for Review',
      value: metrics.ready,
      sub: 'Complete & passing checks',
      icon: 'check',
      tone: 'pass',
      active: activeFilter === 'ready',
      onClick: () => toggleFilter('ready'),
    },
    {
      id: 'attention',
      filterKey: 'attention',
      label: 'Degraded / At Risk',
      value: metrics.attention,
      sub: 'Active failing rules',
      icon: 'alert',
      tone: 'fail',
      active: activeFilter === 'attention',
      onClick: () => toggleFilter('attention'),
    },
    {
      id: 'incomplete',
      filterKey: 'incomplete',
      label: 'Insufficient / Blocked',
      value: metrics.incomplete,
      sub:
        metrics.truncatedCount > 0
          ? `${metrics.truncatedCount} truncated scope(s)`
          : 'Missing or blocked evidence',
      icon: 'lock',
      tone: 'purple',
      active: activeFilter === 'incomplete',
      onClick: () => toggleFilter('incomplete'),
    },
    {
      id: 'stale',
      filterKey: 'stale',
      label: 'Stale Evaluations',
      value: metrics.stale,
      sub: 'Evidence changed since run',
      icon: 'refresh',
      tone: metrics.stale > 0 ? 'warn' : 'slate',
      active: activeFilter === 'stale',
      onClick: () => toggleFilter('stale'),
    },
    {
      id: 'with_findings',
      filterKey: 'with_findings',
      label: 'Open Findings',
      value: metrics.totalOpenFindings,
      sub: `Across ${metrics.withFindings} control${metrics.withFindings === 1 ? '' : 's'}`,
      icon: 'listChecks',
      tone: metrics.totalOpenFindings > 0 ? 'fail' : 'slate',
      active: activeFilter === 'with_findings',
      onClick: () => toggleFilter('with_findings'),
    },
    {
      id: 'exceptions',
      label: 'Exceptions Watch',
      value: metrics.attentionExceptions,
      sub: `${metrics.expiringExceptions} expiring · ${metrics.expiredExceptions} expired · ${exceptions.length} total`,
      icon: 'clock',
      tone:
        metrics.expiredExceptions > 0
          ? 'fail'
          : metrics.expiringExceptions > 0
            ? 'warn'
            : 'slate',
      active: showExceptionsDrawer,
      onClick: () => setShowExceptionsDrawer((prev) => !prev),
      isExceptions: true,
    },
  ];

  return (
    <div className="ct-cov-wrap">
      <style>{COVERAGE_STYLES}</style>

      {/* Interactive Coverage Cards — Every Metric Drills Down */}
      <div className="ct-cov-grid" role="group" aria-label="Control coverage summary filters">
        {cards.map((card) => (
          <button
            key={card.id}
            type="button"
            className={`ct-cov-card ct-cov-tone-${card.tone} ${
              card.active ? 'ct-cov-card-active' : ''
            }`}
            aria-pressed={card.isExceptions ? undefined : card.active}
            aria-expanded={card.isExceptions ? card.active : undefined}
            onClick={card.onClick}
          >
            <div className="ct-cov-card-top">
              <span className="ct-cov-label">{card.label}</span>
              <span className={`ct-cov-icon ct-cov-ico-${card.tone}`}>
                <Icon name={card.icon} size={13} />
              </span>
            </div>
            <span className={`ct-cov-value ct-cov-val-${card.tone}`}>{card.value}</span>
            <span className="ct-cov-sub">{card.sub}</span>
          </button>
        ))}
      </div>

      {/* Filter & Search Toolbar */}
      <div className="ct-cov-toolbar">
        <div className="ct-cov-toolbar-left">
          <div className="ct-cov-search-wrap">
            <span className="ct-cov-search-ico" aria-hidden="true">
              <Icon name="sliders" size={14} />
            </span>
            <input
              type="search"
              className="ct-cov-search"
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              placeholder="Search controls by name, statement, or owner..."
              aria-label="Filter controls"
            />
          </div>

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
                <Icon name="clock" size={15} />
                <span>
                  Tenant Exceptions Watchlist ({displayedExceptions.length} shown of{' '}
                  {exceptions.length})
                </span>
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
                  {loadingExceptions ? (
                    <Spinner size="xs" />
                  ) : (
                    <Icon name="refresh" size={12} />
                  )}
                  <span>{loadingExceptions ? 'Refreshing...' : 'Refresh'}</span>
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

          {loadingExceptions && exceptions.length === 0 ? (
            <SkeletonTable rows={3} />
          ) : displayedExceptions.length === 0 ? (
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
// 4. Scoped Modern Styles
// ============================================================================

const COVERAGE_STYLES = `
  .ct-cov-wrap {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .ct-cov-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(156px, 1fr));
    gap: 11px;
  }
  .ct-cov-card {
    text-align: left;
    background: #FFFFFF;
    border: 1px solid #E1E6EE;
    border-top: 3px solid #D5DCE6;
    border-radius: 12px;
    padding: 13px 14px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    cursor: pointer;
    font-family: inherit;
    box-shadow: 0 2px 8px rgba(9, 30, 66, 0.03);
    transition: transform 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease, background 0.14s ease;
  }
  .ct-cov-card:hover {
    transform: translateY(-2px);
    border-color: #85B8FF;
    box-shadow: 0 6px 16px rgba(12, 102, 228, 0.09);
  }
  .ct-cov-card:focus-visible {
    outline: 2px solid #0C66E4;
    outline-offset: 2px;
  }
  .ct-cov-card-active {
    background: linear-gradient(180deg, #EEF5FF 0%, #FFFFFF 100%);
    border-color: #0C66E4;
    box-shadow: 0 0 0 1px #0C66E4, 0 6px 16px rgba(12, 102, 228, 0.12);
  }
  .ct-cov-tone-blue { border-top-color: #0C66E4; }
  .ct-cov-tone-pass { border-top-color: #1F845A; }
  .ct-cov-tone-fail { border-top-color: #C9372C; }
  .ct-cov-tone-purple { border-top-color: #6E5DC6; }
  .ct-cov-tone-warn { border-top-color: #D97706; }
  .ct-cov-tone-slate { border-top-color: #97A0AF; }

  .ct-cov-card-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 6px;
  }
  .ct-cov-icon {
    width: 24px;
    height: 24px;
    border-radius: 7px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .ct-cov-ico-blue { background: #E9F2FF; color: #0C66E4; }
  .ct-cov-ico-pass { background: #DCFFF1; color: #216E4E; }
  .ct-cov-ico-fail { background: #FFECEB; color: #AE2E24; }
  .ct-cov-ico-purple { background: #F3F0FF; color: #5E4DB2; }
  .ct-cov-ico-warn { background: #FFF7D6; color: #974F0C; }
  .ct-cov-ico-slate { background: #F1F2F4; color: #44546F; }

  .ct-cov-label {
    font-size: 10.5px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #5E6C84;
  }
  .ct-cov-value {
    font-size: 24px;
    font-weight: 800;
    color: #091E42;
    line-height: 1.15;
  }
  .ct-cov-val-pass { color: #1F845A; }
  .ct-cov-val-fail { color: #AE2E24; }
  .ct-cov-val-warn { color: #974F0C; }
  .ct-cov-val-purple { color: #5E4DB2; }
  .ct-cov-sub {
    font-size: 11px;
    color: #626F86;
    line-height: 1.3;
  }

  .ct-cov-toolbar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    background: #FFFFFF;
    border: 1px solid #E1E6EE;
    border-radius: 12px;
    padding: 10px 14px;
    box-shadow: 0 2px 8px rgba(9, 30, 66, 0.025);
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
  .ct-cov-search-wrap {
    position: relative;
    flex: 1 1 240px;
    min-width: 190px;
    display: flex;
    align-items: center;
  }
  .ct-cov-search-ico {
    position: absolute;
    left: 10px;
    color: #7A869A;
    pointer-events: none;
    display: inline-flex;
  }
  .ct-cov-search {
    width: 100%;
    padding: 7px 11px 7px 32px;
    border: 1px solid #C6D0DE;
    border-radius: 8px;
    font-size: 13px;
    font-family: inherit;
    color: #172B4D;
    background: #FAFCFF;
    transition: border-color 0.14s ease, box-shadow 0.14s ease, background 0.14s ease;
  }
  .ct-cov-search:focus {
    outline: none;
    background: #FFFFFF;
    border-color: #0C66E4;
    box-shadow: 0 0 0 3px rgba(12, 102, 228, 0.14);
  }
  .ct-cov-mode-group {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .ct-cov-chip {
    border: 1px solid #D5DCE6;
    background: #F7F9FC;
    color: #44546F;
    border-radius: 999px;
    padding: 5px 11px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    font-family: inherit;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
  }
  .ct-cov-chip:hover:not(:disabled) {
    background: #EBEEF4;
  }
  .ct-cov-chip:disabled {
    opacity: 0.6;
    cursor: not-allowed;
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
    background: linear-gradient(180deg, #FFFFFF 0%, #F9FBFF 100%);
    border: 1px solid #85B8FF;
    border-radius: 14px;
    padding: 16px 18px;
    box-shadow: 0 4px 16px rgba(12, 102, 228, 0.08);
  }
  .ct-cov-exc-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 10px;
    margin-bottom: 12px;
  }
  .ct-cov-exc-title {
    margin: 0;
    font-size: 14.5px;
    color: #091E42;
    display: inline-flex;
    align-items: center;
    gap: 7px;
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
    font-size: 12.5px;
  }
  .ct-cov-table th {
    text-align: left;
    padding: 8px 10px;
    border-bottom: 2px solid #E1E6EE;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #626F86;
  }
  .ct-cov-table td {
    padding: 9px 10px;
    border-bottom: 1px solid #EEF1F6;
    vertical-align: top;
  }
  .ct-cov-table tbody tr:hover td {
    background: #F4F8FF;
  }
  .ct-cov-bold { font-weight: 600; color: #172B4D; }
  .ct-cov-muted { color: #626F86; font-size: 11px; }
  .ct-cov-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 9px;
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