/**
 * ControlTrace v3 — Read-Only Jira Issue Panel (WP13C1 / F16)
 *
 * Rendered inside Jira's `jira:issuePanel` module (`controltrace-issue-panel`)
 * when an engineer opens an issue. Calls `getIssuePanelFindings` to display:
 * - Every evaluated ControlTrace control touching this issue (directly as Jira
 *   evidence or via cross-system `ChangeEvidence.linkedJiraKeys`).
 * - Separate deterministic Control State and Evidence Confidence badges.
 * - Stale-evidence warning when the issue changed after the last evaluation.
 * - Per-rule check breakdown (Pass / Fail / Unknown / N/A / Excepted) and
 *   active findings with triage status, uncertainty notes, and source citations.
 * - Mandatory non-certification readiness disclaimer.
 *
 * Strictly read-only per Section 10 (F16): engineers inspect findings right
 * inside Jira and navigate to the ControlTrace project page to triage/recheck.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { invoke, router } from '@forge/bridge';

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
        // Auto-expand any control that has failing or unknown checks on this issue.
        const initialExpand: Record<string, boolean> = {};
        for (const ctrl of res.data.controls) {
          if (ctrl.failedCount > 0 || ctrl.unknownCount > 0) {
            initialExpand[ctrl.controlId] = true;
          }
        }
        setExpandedControls(initialExpand);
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
      <style>{ISSUE_PANEL_STYLES}</style>

      {/* Compact Header */}
      <div className="ct-ip-header">
        <div className="ct-ip-title-group">
          <span className="ct-ip-logo" aria-hidden="true">
            CT
          </span>
          <div>
            <div className="ct-ip-title">
              ControlTrace Assurance{data?.issueKey ? ` · ${data.issueKey}` : ''}
            </div>
            <div className="ct-ip-subtitle">
              Read-only evidence findings for this Jira issue
            </div>
          </div>
        </div>

        <div className="ct-ip-actions">
          <button
            type="button"
            className="ct-ip-btn"
            disabled={loading}
            onClick={() => void loadFindings()}
          >
            {loading ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </div>

      {/* Loading State */}
      {loading && !data && (
        <div className="ct-ip-box ct-ip-muted">
          Checking evaluated security controls for {issueKey || 'this issue'}...
        </div>
      )}

      {/* Error State (Fail-Closed) */}
      {!loading && error && (
        <div className="ct-ip-banner ct-ip-banner-error" role="alert">
          <strong>Unable to load ControlTrace findings:</strong> {error}
        </div>
      )}

      {/* Loaded State */}
      {!loading && !error && data && (
        <>
          {/* Summary Strip */}
          <div className="ct-ip-summary">
            <span className="ct-ip-pill ct-ip-pill-neutral">
              Touching {data.controls.length} of {data.evaluatedControlCount} evaluated control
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
                const confidenceTooltip =
                  ctrl.confidenceReasons.length > 0
                    ? ctrl.confidenceReasons.join(' • ')
                    : 'Deterministic confidence score';

                return (
                  <div key={ctrl.controlId} className="ct-ip-card">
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
                              ? 'Direct Jira Evidence'
                              : 'Linked Change Evidence'}
                          </span>
                          <span className="ct-ip-small ct-ip-muted">
                            {ctrl.passedCount} pass · {ctrl.failedCount} fail ·{' '}
                            {ctrl.unknownCount} unknown
                          </span>
                        </div>
                      </div>

                      <button
                        type="button"
                        className="ct-ip-btn"
                        aria-expanded={isExpanded}
                        onClick={() => toggleExpand(ctrl.controlId)}
                      >
                        {isExpanded ? 'Hide Details' : 'Inspect Rules'}
                      </button>
                    </div>

                    {/* Stale-Evidence Banner (F18) */}
                    {ctrl.staleMarker && (
                      <div className="ct-ip-banner ct-ip-banner-warn ct-ip-mt-8">
                        <strong>Evidence changed since last evaluation.</strong>{' '}
                        {ctrl.staleMarker.reason} Open ControlTrace in the project sidebar and click{' '}
                        <strong>Recheck</strong>.
                      </div>
                    )}

                    {/* Expanded Per-Rule Checks & Findings */}
                    {isExpanded && (
                      <div className="ct-ip-details">
                        <div className="ct-ip-small ct-ip-muted">
                          {ctrl.controlStatement} (Last evaluated:{' '}
                          {formatTimestamp(ctrl.evaluatedAt)})
                        </div>

                        {/* Findings Section */}
                        {ctrl.findings.length > 0 && (
                          <div className="ct-ip-subsection">
                            <div className="ct-ip-section-label">
                              Findings ({ctrl.findings.length})
                            </div>
                            <div className="ct-ip-items">
                              {ctrl.findings.map((f) => {
                                const decision = ctrl.triage[f.key];
                                return (
                                  <div key={f.key} className="ct-ip-finding">
                                    <div className="ct-ip-badge-row">
                                      <span className={`ct-ip-pill ct-ip-sev-${f.severity}`}>
                                        {f.severity}
                                      </span>
                                      <span className="ct-ip-pill ct-ip-pill-neutral">
                                        Status: {f.status}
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
                              })}
                            </div>
                          </div>
                        )}

                        {/* Rule Check Breakdown */}
                        {ctrl.checks.length > 0 && (
                          <div className="ct-ip-subsection">
                            <div className="ct-ip-section-label">
                              Evaluated Rule Checks ({ctrl.checks.length})
                            </div>
                            <div className="ct-ip-check-list">
                              {ctrl.checks.map((chk, idx) => (
                                <div
                                  key={`${chk.ruleId}-${chk.recordId}-${idx}`}
                                  className="ct-ip-check-row"
                                >
                                  <span className={`ct-ip-pill ct-ip-out-${chk.status}`}>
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
                              ))}
                            </div>
                          </div>
                        )}

                        {/* Triage / Recheck Guidance Footer */}
                        <div className="ct-ip-triage-hint">
                          <span>
                            To triage findings, record an exception, or run a live Recheck, open{' '}
                            <strong>ControlTrace</strong> in the left sidebar of project{' '}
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
// 4. Scoped Compact Styles for Jira Issue Panel Iframe
// ============================================================================

const ISSUE_PANEL_STYLES = `
  .ct-ip-root {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, "Helvetica Neue", sans-serif;
    color: #172B4D;
    background: #FFFFFF;
    padding: 8px 4px 12px;
    box-sizing: border-box;
    font-size: 13px;
  }
  .ct-ip-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    margin-bottom: 10px;
  }
  .ct-ip-title-group {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .ct-ip-logo {
    width: 26px;
    height: 26px;
    border-radius: 6px;
    background: #0C66E4;
    color: #FFFFFF;
    font-weight: 700;
    font-size: 11px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .ct-ip-title {
    font-size: 14px;
    font-weight: 700;
    line-height: 1.2;
  }
  .ct-ip-subtitle {
    font-size: 11px;
    color: #626F86;
  }
  .ct-ip-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .ct-ip-btn {
    border: 1px solid #DCDFE4;
    background: #F7F8F9;
    color: #172B4D;
    border-radius: 5px;
    padding: 4px 10px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
  }
  .ct-ip-btn:hover:not(:disabled) {
    background: #EBECF0;
  }
  .ct-ip-btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .ct-ip-link {
    background: none;
    border: none;
    padding: 0;
    color: #0C66E4;
    font-size: 12px;
    font-weight: 600;
    text-decoration: underline;
    cursor: pointer;
  }
  .ct-ip-summary {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 10px;
  }
  .ct-ip-box {
    background: #F7F8F9;
    border: 1px solid #DFE1E6;
    border-radius: 6px;
    padding: 10px 12px;
  }
  .ct-ip-control-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .ct-ip-card {
    border: 1px solid #DCDFE4;
    border-radius: 6px;
    padding: 10px 12px;
    background: #FAFBFC;
  }
  .ct-ip-card-top {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 8px;
  }
  .ct-ip-card-main {
    min-width: 0;
    flex: 1;
  }
  .ct-ip-control-name {
    font-size: 13px;
    font-weight: 700;
    color: #172B4D;
  }
  .ct-ip-badge-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin-top: 5px;
  }
  .ct-ip-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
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
  .ct-ip-state-blocked, .ct-ip-conf-unknown {
    background: #F3F0FF;
    color: #5E4DB2;
  }
  .ct-ip-state-insufficient_evidence, .ct-ip-conf-low {
    background: #FFF3EB;
    color: #A54800;
  }
  .ct-ip-sev-high { background: #FFE2BD; color: #974F0C; }
  .ct-ip-sev-low { background: #E9F2FF; color: #0055CC; }

  .ct-ip-banner {
    border-radius: 5px;
    padding: 7px 10px;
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
    border-top: 1px solid #DFE1E6;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .ct-ip-subsection {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .ct-ip-section-label {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #626F86;
  }
  .ct-ip-items, .ct-ip-check-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .ct-ip-finding {
    background: #FFFFFF;
    border: 1px solid #EBECF0;
    border-radius: 5px;
    padding: 8px 10px;
  }
  .ct-ip-check-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    background: #FFFFFF;
    border: 1px solid #EBECF0;
    border-radius: 5px;
    padding: 6px 8px;
  }
  .ct-ip-check-body {
    flex: 1;
    min-width: 0;
    line-height: 1.35;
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
    background: #E9F2FF;
    border: 1px solid #CCE0FF;
    border-radius: 5px;
    padding: 7px 10px;
    font-size: 12px;
    color: #0055CC;
  }
  .ct-ip-disclaimer {
    margin-top: 10px;
    font-size: 11px;
    color: #626F86;
    border-top: 1px solid #EBECF0;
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