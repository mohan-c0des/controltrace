/**
 * ControlTrace v3 — Read-Only Jira Issue Panel (UI Batch 6 / F16)
 *
 * Rendered inside Jira's `jira:issuePanel` module (`controltrace-issue-panel`)
 * when an engineer opens an issue. Preserves 100% of `getIssuePanelFindings`
 * read-only behavior, stale warnings, triage/exception visibility, and
 * non-certification disclaimer while upgrading to:
 * - Matching dark-slate compact header with shield mark & top loading bar
 * - Animated shimmer skeleton on initial load & button spinner on Refresh
 * - Left-accented control cards with compact `OutcomeMeter` pass/fail bars
 * - Compact Findings / Rule Checks inner tabs inside expanded cards
 */

import React, { useCallback, useEffect, useState } from 'react';
import { invoke, router } from '@forge/bridge';
import {
  Icon,
  OutcomeMeter,
  Spinner,
  TopLoadingBar,
  UI_PRIMITIVES_STYLES,
} from './UiPrimitives';

// ============================================================================
// 1. View-Model Types (Mirrors `getIssuePanelFindings` in src/resolvers/index.ts)
// ============================================================================

type ControlState =
  | 'ready_for_review'
  | 'at_risk'
  | 'degraded'
  | 'blocked'
  | 'insufficient_evidence';

type Confidence = 'high' | 'moderate' | 'low' | 'unknown';
type Severity = 'low' | 'medium' | 'high' | 'critical';
type Outcome = 'pass' | 'fail' | 'unknown' | 'not_applicable';

type ResolverResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; issues?: string[] } };

interface SourceLink {
  label: string;
  url?: string;
  system: string;
  sourceId: string;
}

interface CheckResult {
  ruleId: string;
  ruleType: string;
  recordId: string;
  status: Outcome;
  severity: Severity;
  reason: string;
  excepted?: boolean;
  exceptionId?: string;
  refs: SourceLink[];
}

interface Finding {
  key: string;
  ruleId: string;
  ruleType: string;
  recordId: string;
  severity: Severity;
  title: string;
  explanation: string;
  status: string;
  refs: SourceLink[];
  humanReviewRequired: boolean;
  uncertaintyNote?: string;
  excepted?: boolean;
  reopenedReason?: string;
}

interface TriageDecision {
  findingKey: string;
  decision: string;
  reason?: string;
  expiresAt?: string;
  owner?: string;
  decidedBy: string;
  decidedAt: string;
}

interface StaleMarkerRecord {
  controlId: string;
  reason: string;
  triggeredByIssueKey?: string;
  markedAt: string;
}

interface IssuePanelControlItem {
  controlId: string;
  controlName: string;
  controlStatement: string;
  severity: Severity;
  evaluationId: string | null;
  evaluatedAt: string | null;
  state: ControlState | null;
  confidence: Confidence | null;
  confidenceReasons: string[];
  staleMarker: StaleMarkerRecord | null;
  matchKind: 'direct_evidence' | 'linked_change';
  recordIds: string[];
  checks: CheckResult[];
  findings: Finding[];
  triage: Record<string, TriageDecision>;
  passedCount: number;
  failedCount: number;
  unknownCount: number;
}

interface IssuePanelFindingsData {
  issueKey: string;
  projectKey: string;
  siteBaseUrl?: string;
  controls: IssuePanelControlItem[];
  totalFindings: number;
  actionableFindings: number;
  evaluatedControlCount: number;
  disclaimer: string;
}

export interface IssuePanelProps {
  /** Optional Jira issue key extracted from Forge `view.getContext()`. */
  issueKey?: string;
  /** Optional Jira project key extracted from Forge `view.getContext()`. */
  projectKey?: string;
}

// ============================================================================
// 2. Display Labels & Helpers
// ============================================================================

const STATE_LABELS: Record<ControlState, string> = {
  ready_for_review: 'Ready for review',
  at_risk: 'At risk',
  degraded: 'Degraded',
  blocked: 'Blocked',
  insufficient_evidence: 'Insufficient evidence',
};

const CONFIDENCE_LABELS: Record<Confidence, string> = {
  high: 'High confidence',
  moderate: 'Moderate confidence',
  low: 'Low confidence',
  unknown: 'Unknown confidence',
};

const OUTCOME_LABELS: Record<Outcome, string> = {
  pass: 'Pass',
  fail: 'Fail',
  unknown: 'Unknown',
  not_applicable: 'N/A',
};

function formatTimestamp(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function openExternalUrl(url?: string): Promise<void> {
  if (!url) return;
  try {
    await router.open(url);
  } catch {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

// ============================================================================
// 3. IssuePanel Component
// ============================================================================

export function IssuePanel({
  issueKey,
  projectKey,
}: IssuePanelProps): React.ReactElement {
  const [data, setData] = useState<IssuePanelFindingsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedControls, setExpandedControls] = useState<Record<string, boolean>>({});
  const [cardSubTab, setCardSubTab] = useState<Record<string, 'findings' | 'checks'>>({});

  const loadFindings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const payload = issueKey ? { issueKey } : {};
      const res = (await invoke(
        'getIssuePanelFindings',
        payload
      )) as ResolverResponse<IssuePanelFindingsData>;

      if (!res || typeof res !== 'object' || !('ok' in res)) {
        setError('Unexpected response from ControlTrace backend.');
        setData(null);
      } else if (!res.ok) {
        setError(res.error.message || 'Could not load ControlTrace findings.');
        setData(null);
      } else {
        setData(res.data);
        const initialExpand: Record<string, boolean> = {};
        const initialTabs: Record<string, 'findings' | 'checks'> = {};
        for (const ctrl of res.data.controls) {
          if (ctrl.failedCount > 0 || ctrl.unknownCount > 0) {
            initialExpand[ctrl.controlId] = true;
          }
          initialTabs[ctrl.controlId] = ctrl.findings.length > 0 ? 'findings' : 'checks';
        }
        setExpandedControls(initialExpand);
        setCardSubTab(initialTabs);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [issueKey]);

  useEffect(() => {
    void loadFindings();
  }, [loadFindings]);

  const toggleExpand = (controlId: string) => {
    setExpandedControls((prev) => ({
      ...prev,
      [controlId]: !prev[controlId],
    }));
  };

  const resolvedProjectKey = data?.projectKey || projectKey;
  const projectHomeUrl =
    data?.siteBaseUrl && resolvedProjectKey
      ? `${data.siteBaseUrl.replace(/\/+$/, '')}/jira/software/projects/${encodeURIComponent(
          resolvedProjectKey
        )}/boards`
      : undefined;

  return (
    <div className="ct-ip-root">
      <style>{UI_PRIMITIVES_STYLES}</style>
      <style>{ISSUE_PANEL_STYLES}</style>

      <TopLoadingBar active={loading} label="Loading ControlTrace findings" />

      {/* Compact Dark-Slate Header */}
      <div className="ct-ip-header">
        <div className="ct-ip-title-group">
          <span className="ct-ip-logo" aria-hidden="true">
            <Icon name="shield" size={14} />
          </span>
          <div>
            <div className="ct-ip-title">
              ControlTrace Assurance{data?.issueKey ? ` · ${data.issueKey}` : ''}
            </div>
            <div className="ct-ip-subtitle">
              Read-only deterministic evidence findings for this Jira issue
            </div>
          </div>
        </div>

        <button
          type="button"
          className="ct-ip-refresh-btn"
          disabled={loading}
          onClick={() => void loadFindings()}
        >
          {loading ? <Spinner size="xs" light /> : <Icon name="refresh" size={12} />}
          <span>{loading ? 'Refreshing...' : 'Refresh'}</span>
        </button>
      </div>

      {/* Shimmer Loading Skeleton */}
      {loading && !data && (
        <div className="ct-ip-skel-wrap" aria-busy="true" aria-label="Loading issue findings">
          <div className="ct-skel" style={{ height: 28, width: '70%' }} />
          <div className="ct-skel" style={{ height: 74, borderRadius: 10 }} />
          <div className="ct-skel" style={{ height: 74, borderRadius: 10 }} />
        </div>
      )}

      {/* Error State (Fail-Closed) */}
      {!loading && error && (
        <div className="ct-ip-banner ct-ip-banner-error" role="alert">
          <Icon name="alert" size={14} />
          <span>
            <strong>Unable to load ControlTrace findings:</strong> {error}
          </span>
        </div>
      )}

      {/* Loaded State */}
      {!loading && !error && data && (
        <>
          {/* Summary KPI Strip */}
          <div className="ct-ip-summary">
            <span className="ct-ip-pill ct-ip-pill-neutral">
              Touching {data.controls.length} of {data.evaluatedControlCount} control
              {data.evaluatedControlCount === 1 ? '' : 's'}
            </span>
            <span
              className={`ct-ip-pill ${
                data.actionableFindings > 0 ? 'ct-ip-pill-fail' : 'ct-ip-pill-pass'
              }`}
            >
              {data.actionableFindings} actionable finding
              {data.actionableFindings === 1 ? '' : 's'}
            </span>
            {data.totalFindings > data.actionableFindings && (
              <span className="ct-ip-pill ct-ip-pill-neutral">
                {data.totalFindings - data.actionableFindings} triaged / excepted
              </span>
            )}
          </div>

          {/* Empty State: Issue not in any evaluated control */}
          {data.controls.length === 0 ? (
            <div className="ct-ip-box">
              <div className="ct-ip-bold">No ControlTrace findings for {data.issueKey}</div>
              <p className="ct-ip-small ct-ip-muted ct-ip-mt-4">
                This issue was not in the evaluated population (or linked to an evaluated change)
                across {data.evaluatedControlCount} evaluated control
                {data.evaluatedControlCount === 1 ? '' : 's'}. Open{' '}
                <strong>ControlTrace</strong> from the project navigation sidebar to inspect scopes
                or run a new evaluation.
              </p>
            </div>
          ) : (
            <div className="ct-ip-control-list">
              {data.controls.map((ctrl) => {
                const isExpanded = Boolean(expandedControls[ctrl.controlId]);
                const activeSubTab =
                  cardSubTab[ctrl.controlId] ??
                  (ctrl.findings.length > 0 ? 'findings' : 'checks');
                const confidenceTooltip =
                  ctrl.confidenceReasons.length > 0
                    ? ctrl.confidenceReasons.join(' • ')
                    : 'Deterministic confidence score';
                const accent = ctrl.state ? `ct-ip-accent-${ctrl.state}` : 'ct-ip-accent-idle';

                return (
                  <div key={ctrl.controlId} className={`ct-ip-card ${accent}`}>
                    {/* Control Header Row */}
                    <div className="ct-ip-card-top">
                      <div className="ct-ip-card-main">
                        <div className="ct-ip-control-name">{ctrl.controlName}</div>
                        <div className="ct-ip-badge-row">
                          {ctrl.state && (
                            <span className={`ct-ip-pill ct-ip-state-${ctrl.state}`}>
                              {STATE_LABELS[ctrl.state]}
                            </span>
                          )}
                          {ctrl.confidence && (
                            <span
                              className={`ct-ip-pill ct-ip-conf-${ctrl.confidence}`}
                              title={confidenceTooltip}
                            >
                              {CONFIDENCE_LABELS[ctrl.confidence]}
                            </span>
                          )}
                          <span className="ct-ip-pill ct-ip-pill-neutral">
                            {ctrl.matchKind === 'direct_evidence'
                              ? 'Direct Jira'
                              : 'Linked Change'}
                          </span>
                        </div>

                        <div className="ct-ip-meter-row">
                          <OutcomeMeter
                            passed={ctrl.passedCount}
                            failed={ctrl.failedCount}
                            unknown={ctrl.unknownCount}
                            compact
                          />
                          <span className="ct-ip-small ct-ip-muted">
                            {ctrl.passedCount} pass · {ctrl.failedCount} fail ·{' '}
                            {ctrl.unknownCount} unk
                          </span>
                        </div>
                      </div>

                      <button
                        type="button"
                        className="ct-ip-btn"
                        aria-expanded={isExpanded}
                        onClick={() => toggleExpand(ctrl.controlId)}
                      >
                        <span
                          className={`ct-ip-chev ${isExpanded ? 'ct-ip-chev-open' : ''}`}
                        >
                          <Icon name="chevronRight" size={12} />
                        </span>
                        <span>{isExpanded ? 'Hide' : 'Inspect'}</span>
                      </button>
                    </div>

                    {/* Stale-Evidence Banner (F18) */}
                    {ctrl.staleMarker && (
                      <div className="ct-ip-banner ct-ip-banner-warn ct-ip-mt-8">
                        <Icon name="clock" size={13} />
                        <span>
                          <strong>Evidence changed since last evaluation.</strong>{' '}
                          {ctrl.staleMarker.reason} Open ControlTrace and click{' '}
                          <strong>Recheck</strong>.
                        </span>
                      </div>
                    )}

                    {/* Expanded Per-Rule Checks & Findings with Compact Inner Tabs */}
                    {isExpanded && (
                      <div className="ct-ip-details">
                        <div className="ct-ip-small ct-ip-muted">
                          {ctrl.controlStatement} · Evaluated {formatTimestamp(ctrl.evaluatedAt)}
                        </div>

                        <div className="ct-ip-subtabs" role="tablist">
                          <button
                            type="button"
                            role="tab"
                            aria-selected={activeSubTab === 'findings'}
                            className={`ct-ip-subtab ${
                              activeSubTab === 'findings' ? 'ct-ip-subtab-active' : ''
                            }`}
                            onClick={() =>
                              setCardSubTab((prev) => ({
                                ...prev,
                                [ctrl.controlId]: 'findings',
                              }))
                            }
                          >
                            Findings ({ctrl.findings.length})
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={activeSubTab === 'checks'}
                            className={`ct-ip-subtab ${
                              activeSubTab === 'checks' ? 'ct-ip-subtab-active' : ''
                            }`}
                            onClick={() =>
                              setCardSubTab((prev) => ({
                                ...prev,
                                [ctrl.controlId]: 'checks',
                              }))
                            }
                          >
                            Rule Checks ({ctrl.checks.length})
                          </button>
                        </div>

                        {activeSubTab === 'findings' && (
                          <div className="ct-ip-items">
                            {ctrl.findings.length === 0 ? (
                              <div className="ct-ip-small ct-ip-muted">
                                No failing or unknown findings on this issue for this control.
                              </div>
                            ) : (
                              ctrl.findings.map((f) => {
                                const decision = ctrl.triage[f.key];
                                return (
                                  <div key={f.key} className="ct-ip-finding">
                                    <div className="ct-ip-badge-row" style={{ marginTop: 0 }}>
                                      <span className={`ct-ip-pill ct-ip-sev-${f.severity}`}>
                                        {f.severity}
                                      </span>
                                      <span className="ct-ip-pill ct-ip-pill-neutral">
                                        {f.status}
                                      </span>
                                      {f.excepted && (
                                        <span className="ct-ip-pill ct-ip-pill-pass">
                                          Excepted
                                        </span>
                                      )}
                                      <strong className="ct-ip-small">{f.title}</strong>
                                    </div>
                                    <div className="ct-ip-small ct-ip-muted ct-ip-mt-4">
                                      {f.explanation}
                                    </div>
                                    {f.uncertaintyNote && (
                                      <div className="ct-ip-small ct-ip-text-warn ct-ip-mt-4">
                                        Uncertainty: {f.uncertaintyNote}
                                      </div>
                                    )}
                                    {f.reopenedReason && (
                                      <div className="ct-ip-small ct-ip-text-fail ct-ip-mt-4">
                                        Auto-reopened: {f.reopenedReason}
                                      </div>
                                    )}
                                    {decision && (
                                      <div className="ct-ip-small ct-ip-muted ct-ip-mt-4">
                                        Triage: <strong>{decision.decision}</strong>
                                        {decision.expiresAt ? ` (exp ${decision.expiresAt})` : ''}
                                        {decision.owner ? ` · Owner: ${decision.owner}` : ''}
                                      </div>
                                    )}
                                    {f.refs.length > 0 && (
                                      <div className="ct-ip-ref-row ct-ip-mt-4">
                                        {f.refs.map((ref, idx) =>
                                          ref.url ? (
                                            <button
                                              key={idx}
                                              type="button"
                                              className="ct-ip-link"
                                              onClick={() => void openExternalUrl(ref.url)}
                                            >
                                              {ref.sourceId} ↗
                                            </button>
                                          ) : (
                                            <span key={idx} className="ct-ip-small ct-ip-muted">
                                              {ref.sourceId}
                                            </span>
                                          )
                                        )}
                                      </div>
                                    )}
                                  </div>
                                );
                              })
                            )}
                          </div>
                        )}

                        {activeSubTab === 'checks' && (
                          <div className="ct-ip-check-list">
                            {ctrl.checks.length === 0 ? (
                              <div className="ct-ip-small ct-ip-muted">
                                No individual rule checks recorded for this issue.
                              </div>
                            ) : (
                              ctrl.checks.map((chk, idx) => (
                                <div
                                  key={`${chk.ruleId}-${chk.recordId}-${idx}`}
                                  className="ct-ip-check-row"
                                >
                                  <span
                                    className={`ct-ip-pill ${
                                      chk.excepted ? 'ct-ip-out-pass' : `ct-ip-out-${chk.status}`
                                    }`}
                                  >
                                    {chk.excepted ? 'Excepted' : OUTCOME_LABELS[chk.status]}
                                  </span>
                                  <div className="ct-ip-check-body">
                                    <span className="ct-ip-bold ct-ip-small">{chk.ruleType}</span>
                                    <span className="ct-ip-small ct-ip-muted">
                                      {' '}
                                      ({chk.recordId}) — {chk.reason}
                                    </span>
                                  </div>
                                </div>
                              ))
                            )}
                          </div>
                        )}

                        {/* Triage / Recheck Guidance Footer */}
                        <div className="ct-ip-triage-hint">
                          <span>
                            To triage, record exceptions, or run a live Recheck, open{' '}
                            <strong>ControlTrace</strong> in project{' '}
                            <strong>{resolvedProjectKey || 'this project'}</strong>.
                          </span>
                          {projectHomeUrl && (
                            <button
                              type="button"
                              className="ct-ip-link"
                              onClick={() => void openExternalUrl(projectHomeUrl)}
                            >
                              Open Project ↗
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Mandatory Non-Certification Disclaimer */}
          <div className="ct-ip-disclaimer">{data.disclaimer}</div>
        </>
      )}
    </div>
  );
}

// ============================================================================
// 4. Scoped Compact Modern Styles for Jira Issue Panel Iframe
// ============================================================================

const ISSUE_PANEL_STYLES = `
  .ct-ip-root {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, "Helvetica Neue", sans-serif;
    color: #172B4D;
    background: #F4F6FA;
    padding: 8px 6px 12px;
    box-sizing: border-box;
    font-size: 13px;
  }
  .ct-ip-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border-radius: 10px;
    background: linear-gradient(135deg, #0D1B36 0%, #16325C 70%, #1D3E78 100%);
    color: #FFFFFF;
    margin-bottom: 10px;
  }
  .ct-ip-title-group {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
  }
  .ct-ip-logo {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    background: linear-gradient(135deg, #2684FF 0%, #5E4DB2 100%);
    color: #FFFFFF;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .ct-ip-title {
    font-size: 13.5px;
    font-weight: 700;
    line-height: 1.2;
    color: #FFFFFF;
  }
  .ct-ip-subtitle {
    font-size: 11px;
    color: rgba(255, 255, 255, 0.76);
  }
  .ct-ip-refresh-btn {
    border: 1px solid rgba(255, 255, 255, 0.25);
    background: rgba(255, 255, 255, 0.12);
    color: #FFFFFF;
    border-radius: 7px;
    padding: 5px 10px;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
    font-family: inherit;
  }
  .ct-ip-refresh-btn:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.22);
  }
  .ct-ip-refresh-btn:disabled { opacity: 0.6; cursor: not-allowed; }

  .ct-ip-skel-wrap {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 6px 2px;
  }
  .ct-ip-btn {
    border: 1px solid #D5DCE6;
    background: #FFFFFF;
    color: #172B4D;
    border-radius: 7px;
    padding: 4px 10px;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-family: inherit;
  }
  .ct-ip-btn:hover { background: #EEF5FF; border-color: #85B8FF; color: #0055CC; }
  .ct-ip-chev {
    display: inline-flex;
    transition: transform 0.15s ease;
  }
  .ct-ip-chev-open { transform: rotate(90deg); }

  .ct-ip-link {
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
  .ct-ip-summary {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 10px;
  }
  .ct-ip-box {
    background: #FFFFFF;
    border: 1px solid #E1E6EE;
    border-radius: 10px;
    padding: 12px 14px;
  }
  .ct-ip-control-list {
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .ct-ip-card {
    border: 1px solid #E1E6EE;
    border-left: 4px solid #B3BAC5;
    border-radius: 10px;
    padding: 11px 12px;
    background: #FFFFFF;
    box-shadow: 0 2px 6px rgba(9, 30, 66, 0.03);
  }
  .ct-ip-accent-ready_for_review { border-left-color: #1F845A; }
  .ct-ip-accent-degraded { border-left-color: #C9372C; }
  .ct-ip-accent-at_risk { border-left-color: #CF9F02; }
  .ct-ip-accent-insufficient_evidence { border-left-color: #D97706; }
  .ct-ip-accent-blocked { border-left-color: #6E5DC6; }

  .ct-ip-card-top {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 8px;
  }
  .ct-ip-card-main { min-width: 0; flex: 1; }
  .ct-ip-control-name {
    font-size: 13.5px;
    font-weight: 700;
    color: #091E42;
  }
  .ct-ip-badge-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    margin-top: 6px;
  }
  .ct-ip-meter-row {
    display: grid;
    grid-template-columns: minmax(90px, 160px) auto;
    align-items: center;
    gap: 8px;
    margin-top: 7px;
  }
  .ct-ip-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 700;
    white-space: nowrap;
  }
  .ct-ip-pill-neutral, .ct-ip-out-not_applicable { background: #F1F2F4; color: #44546F; }
  .ct-ip-pill-pass, .ct-ip-state-ready_for_review, .ct-ip-conf-high, .ct-ip-out-pass {
    background: #DCFFF1;
    color: #216E4E;
  }
  .ct-ip-state-at_risk, .ct-ip-conf-moderate, .ct-ip-sev-medium, .ct-ip-out-unknown {
    background: #FFF7D6;
    color: #7F5F01;
  }
  .ct-ip-pill-fail, .ct-ip-state-degraded, .ct-ip-sev-critical, .ct-ip-out-fail {
    background: #FFECEB;
    color: #AE2E24;
  }
  .ct-ip-state-blocked, .ct-ip-conf-unknown { background: #F3F0FF; color: #5E4DB2; }
  .ct-ip-state-insufficient_evidence, .ct-ip-conf-low { background: #FFF3EB; color: #A54800; }
  .ct-ip-sev-high { background: #FFE2BD; color: #974F0C; }
  .ct-ip-sev-low { background: #E9F2FF; color: #0055CC; }

  .ct-ip-banner {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    border-radius: 8px;
    padding: 8px 10px;
    font-size: 12px;
  }
  .ct-ip-banner-warn {
    background: #FFF7D6;
    border: 1px solid #F5CD47;
    color: #7F5F01;
  }
  .ct-ip-banner-error {
    background: #FFECEB;
    border: 1px solid #FD9891;
    color: #AE2E24;
  }
  .ct-ip-details {
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid #EEF1F6;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .ct-ip-subtabs {
    display: inline-flex;
    gap: 4px;
    padding: 3px;
    background: #EFF3F9;
    border-radius: 8px;
    align-self: flex-start;
  }
  .ct-ip-subtab {
    border: none;
    background: transparent;
    color: #44546F;
    border-radius: 6px;
    padding: 4px 10px;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    font-family: inherit;
  }
  .ct-ip-subtab-active {
    background: #FFFFFF;
    color: #0C66E4;
    box-shadow: 0 1px 4px rgba(9, 30, 66, 0.1);
  }

  .ct-ip-items, .ct-ip-check-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .ct-ip-finding {
    background: #FAFCFF;
    border: 1px solid #E5EAF2;
    border-radius: 8px;
    padding: 8px 10px;
  }
  .ct-ip-check-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    background: #FAFCFF;
    border: 1px solid #E5EAF2;
    border-radius: 8px;
    padding: 6px 9px;
  }
  .ct-ip-check-body {
    flex: 1;
    min-width: 0;
    line-height: 1.38;
  }
  .ct-ip-ref-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .ct-ip-triage-hint {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    background: #EEF5FF;
    border: 1px solid #CFE0FF;
    border-radius: 8px;
    padding: 7px 10px;
    font-size: 11.5px;
    color: #0055CC;
  }
  .ct-ip-disclaimer {
    margin-top: 10px;
    font-size: 11px;
    color: #626F86;
    border-top: 1px solid #E1E6EE;
    padding-top: 8px;
  }
  .ct-ip-small { font-size: 12px; }
  .ct-ip-bold { font-weight: 700; }
  .ct-ip-muted { color: #626F86; }
  .ct-ip-text-warn { color: #974F0C; }
  .ct-ip-text-fail { color: #AE2E24; }
  .ct-ip-mt-4 { margin-top: 4px; }
  .ct-ip-mt-8 { margin-top: 8px; }
`;

export default IssuePanel;