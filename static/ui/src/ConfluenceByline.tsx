/**
 * ControlTrace v3 — Confluence Policy Page Byline Dialog (WP15D-1 / F23)
 *
 * Rendered inside Confluence's `confluence:contentBylineItem` module
 * (`controltrace-policy-byline`) when a user clicks ControlTrace beneath a
 * Confluence page title. Shows every control linked to this policy page
 * (as `policy.pageId`, evaluated as C3 Confluence evidence, or bound as a
 * published ControlTrace Evidence Report) with separate State & Confidence
 * badges, page-level check outcomes, and one-click Recheck.
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  CONFIDENCE_LABELS,
  STATE_LABELS,
  callResolver,
  formatDateTime,
  type CheckResult,
  type Confidence,
  type ControlState,
  type Finding,
  type Severity,
  type StaleMarkerRecord,
} from './types';

// ============================================================================
// 1. View-Model Types (Mirrors `getConfluencePolicyControls` Resolver)
// ============================================================================

interface ConfluenceBylineControlItem {
  controlId: string;
  controlName: string;
  controlStatement: string;
  severity: Severity;
  version: number;
  matchKind: 'policy_source' | 'evaluated_page' | 'evidence_report';
  evaluationId: string | null;
  evaluatedAt: string | null;
  state: ControlState | null;
  confidence: Confidence | null;
  confidenceReasons: string[];
  counts: {
    passed: number;
    failed: number;
    unknown: number;
    notApplicable: number;
  } | null;
  activeFindingCount: number;
  staleMarker: StaleMarkerRecord | null;
  pageChecks: CheckResult[];
  pageFindings: Finding[];
}

interface ConfluenceBylineData {
  pageId: string;
  spaceKey?: string;
  siteBaseUrl?: string;
  controls: ConfluenceBylineControlItem[];
  totalControlCount: number;
  disclaimer: string;
}

export interface ConfluenceBylineProps {
  pageId?: string;
  spaceKey?: string;
}

const MATCH_KIND_LABELS: Record<ConfluenceBylineControlItem['matchKind'], string> = {
  policy_source: 'Policy Source',
  evaluated_page: 'Evaluated Policy Page (C3)',
  evidence_report: 'Published Evidence Report',
};

// ============================================================================
// 2. ConfluenceByline Component
// ============================================================================

export function ConfluenceByline({
  pageId,
  spaceKey,
}: ConfluenceBylineProps): React.ReactElement {
  const [data, setData] = useState<ConfluenceBylineData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [recheckingId, setRecheckingId] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const loadLinkedControls = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await callResolver<ConfluenceBylineData>(
      'getConfluencePolicyControls',
      pageId ? { pageId } : {}
    );
    setLoading(false);
    if (!res.ok) {
      setError(res.error.message || 'Could not load linked ControlTrace controls.');
      setData(null);
      return;
    }
    setData(res.data);
  }, [pageId]);

  useEffect(() => {
    void loadLinkedControls();
  }, [loadLinkedControls]);

  const handleRecheck = async (controlId: string, controlName: string) => {
    setRecheckingId(controlId);
    setStatusNotice(null);
    const res = await callResolver<{ mode: string }>('runEvaluation', {
      controlId,
    });
    setRecheckingId(null);
    if (!res.ok) {
      setError(`Recheck failed for "${controlName}": ${res.error.message}`);
      return;
    }
    setStatusNotice(`Rechecked "${controlName}" against live evidence.`);
    await loadLinkedControls();
  };

  return (
    <div className="ct-cb-root">
      <style>{BYLINE_STYLES}</style>

      <div className="ct-cb-header">
        <div className="ct-cb-brand">
          <span className="ct-cb-logo" aria-hidden="true">
            CT
          </span>
          <div>
            <div className="ct-cb-title">ControlTrace Policy Assurance</div>
            <div className="ct-cb-sub">
              Page ID: <code>{data?.pageId || pageId || '—'}</code>
              {data?.spaceKey || spaceKey
                ? ` · Space ${data?.spaceKey || spaceKey}`
                : ''}
            </div>
          </div>
        </div>
        <button
          type="button"
          className="ct-cb-btn"
          disabled={loading}
          onClick={() => void loadLinkedControls()}
        >
          {loading ? 'Refreshing...' : 'Refresh'}
        </button>
      </div>

      {statusNotice && (
        <div className="ct-cb-banner ct-cb-banner-ok">{statusNotice}</div>
      )}

      {error && (
        <div className="ct-cb-banner ct-cb-banner-err" role="alert">
          <strong>Error:</strong> {error}
        </div>
      )}

      {loading && !data && (
        <div className="ct-cb-box ct-cb-muted">
          Checking ControlTrace controls linked to this Confluence page...
        </div>
      )}

      {!loading && data && (
        <>
          {data.controls.length === 0 ? (
            <div className="ct-cb-box">
              <div className="ct-cb-bold">No linked ControlTrace controls yet</div>
              <p className="ct-cb-small ct-cb-muted ct-cb-mt-4">
                None of the {data.totalControlCount} configured control
                {data.totalControlCount === 1 ? '' : 's'} currently reference this page
                as a policy source or evaluated C3 Confluence page. Open{' '}
                <strong>ControlTrace</strong> in Jira to link this page or create a C3
                policy freshness control.
              </p>
            </div>
          ) : (
            <div className="ct-cb-list">
              {data.controls.map((ctrl) => {
                const isRechecking = recheckingId === ctrl.controlId;
                return (
                  <div key={ctrl.controlId} className="ct-cb-card">
                    <div className="ct-cb-card-top">
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="ct-cb-name">
                          {ctrl.controlName}{' '}
                          <span className="ct-cb-ver">v{ctrl.version}</span>
                        </div>
                        <div className="ct-cb-badges">
                          <span className="ct-cb-pill ct-cb-pill-neutral">
                            {MATCH_KIND_LABELS[ctrl.matchKind]}
                          </span>
                          {ctrl.state ? (
                            <span className={`ct-cb-pill ct-cb-state-${ctrl.state}`}>
                              {STATE_LABELS[ctrl.state]}
                            </span>
                          ) : (
                            <span className="ct-cb-pill ct-cb-pill-neutral">
                              Not evaluated
                            </span>
                          )}
                          {ctrl.confidence && (
                            <span
                              className={`ct-cb-pill ct-cb-conf-${ctrl.confidence}`}
                              title={ctrl.confidenceReasons.join(' • ')}
                            >
                              {CONFIDENCE_LABELS[ctrl.confidence]}
                            </span>
                          )}
                        </div>
                      </div>

                      <button
                        type="button"
                        className="ct-cb-btn ct-cb-btn-primary"
                        disabled={isRechecking}
                        onClick={() =>
                          void handleRecheck(ctrl.controlId, ctrl.controlName)
                        }
                      >
                        {isRechecking ? 'Rechecking...' : 'Recheck'}
                      </button>
                    </div>

                    <p className="ct-cb-small ct-cb-muted ct-cb-mt-6">
                      {ctrl.controlStatement}
                    </p>

                    {ctrl.counts && (
                      <div className="ct-cb-small ct-cb-muted ct-cb-mt-4">
                        Control totals: <strong>{ctrl.counts.passed}</strong> pass ·{' '}
                        <strong>{ctrl.counts.failed}</strong> fail ·{' '}
                        <strong>{ctrl.counts.unknown}</strong> unknown · Evaluated{' '}
                        {formatDateTime(ctrl.evaluatedAt ?? undefined)}
                      </div>
                    )}

                    {ctrl.staleMarker && (
                      <div className="ct-cb-banner ct-cb-banner-warn ct-cb-mt-6">
                        <strong>Evidence changed since last evaluation.</strong>{' '}
                        {ctrl.staleMarker.reason}
                      </div>
                    )}

                    {ctrl.pageChecks.length > 0 && (
                      <div className="ct-cb-checks ct-cb-mt-6">
                        {ctrl.pageChecks.map((chk, idx) => (
                          <div
                            key={`${chk.ruleId}-${idx}`}
                            className="ct-cb-check-row"
                          >
                            <span className={`ct-cb-pill ct-cb-out-${chk.status}`}>
                              {chk.excepted ? 'Excepted' : chk.status}
                            </span>
                            <span className="ct-cb-small">
                              <strong>{chk.ruleType}</strong>: {chk.reason}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="ct-cb-disclaimer">{data.disclaimer}</div>
        </>
      )}
    </div>
  );
}

// ============================================================================
// 3. Scoped Styles
// ============================================================================

const BYLINE_STYLES = `
  .ct-cb-root {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, sans-serif;
    color: #172B4D;
    background: #FFFFFF;
    padding: 12px 14px;
    font-size: 13px;
    box-sizing: border-box;
  }
  .ct-cb-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    margin-bottom: 12px;
  }
  .ct-cb-brand {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .ct-cb-logo {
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
  }
  .ct-cb-title { font-size: 14px; font-weight: 700; }
  .ct-cb-sub { font-size: 11px; color: #626F86; }
  .ct-cb-btn {
    border: 1px solid #DCDFE4;
    background: #F7F8F9;
    color: #172B4D;
    border-radius: 5px;
    padding: 5px 10px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
  }
  .ct-cb-btn-primary {
    background: #0C66E4;
    border-color: #0C66E4;
    color: #FFFFFF;
  }
  .ct-cb-btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .ct-cb-list { display: flex; flex-direction: column; gap: 10px; }
  .ct-cb-box {
    background: #F7F8F9;
    border: 1px solid #DFE1E6;
    border-radius: 6px;
    padding: 10px 12px;
  }
  .ct-cb-card {
    background: #FAFBFC;
    border: 1px solid #DCDFE4;
    border-radius: 6px;
    padding: 10px 12px;
  }
  .ct-cb-card-top {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 8px;
  }
  .ct-cb-name { font-size: 13px; font-weight: 700; }
  .ct-cb-ver {
    font-size: 10px;
    background: #EBECF0;
    color: #44546F;
    padding: 1px 5px;
    border-radius: 4px;
    margin-left: 4px;
  }
  .ct-cb-badges {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    margin-top: 6px;
  }
  .ct-cb-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    white-space: nowrap;
  }
  .ct-cb-pill-neutral, .ct-cb-out-not_applicable { background: #F1F2F4; color: #44546F; }
  .ct-cb-state-ready_for_review, .ct-cb-conf-high, .ct-cb-out-pass {
    background: #DCFFF1;
    color: #216E4E;
  }
  .ct-cb-state-at_risk, .ct-cb-conf-moderate, .ct-cb-out-unknown {
    background: #FFF7D6;
    color: #7F5F01;
  }
  .ct-cb-state-degraded, .ct-cb-out-fail {
    background: #FFECEB;
    color: #AE2E24;
  }
  .ct-cb-state-blocked, .ct-cb-conf-unknown {
    background: #F3F0FF;
    color: #5E4DB2;
  }
  .ct-cb-state-insufficient_evidence, .ct-cb-conf-low {
    background: #FFF3EB;
    color: #A54800;
  }
  .ct-cb-banner {
    border-radius: 5px;
    padding: 7px 10px;
    font-size: 12px;
    margin-bottom: 8px;
  }
  .ct-cb-banner-ok { background: #DCFFF1; border: 1px solid #7EE2B8; color: #216E4E; }
  .ct-cb-banner-warn { background: #FFF7D6; border: 1px solid #F5CD47; color: #7F5F01; }
  .ct-cb-banner-err { background: #FFECEB; border: 1px solid #FD9891; color: #AE2E24; }
  .ct-cb-checks { display: flex; flex-direction: column; gap: 5px; }
  .ct-cb-check-row {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    background: #FFFFFF;
    border: 1px solid #EBECF0;
    border-radius: 5px;
    padding: 6px 8px;
  }
  .ct-cb-disclaimer {
    margin-top: 12px;
    padding-top: 8px;
    border-top: 1px solid #EBECF0;
    font-size: 11px;
    color: #626F86;
  }
  .ct-cb-small { font-size: 12px; }
  .ct-cb-bold { font-weight: 700; }
  .ct-cb-muted { color: #626F86; }
  .ct-cb-mt-4 { margin-top: 4px; }
  .ct-cb-mt-6 { margin-top: 6px; }
`;

export default ConfluenceByline;