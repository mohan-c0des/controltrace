/**
 * ControlTrace v3 — Confluence Policy Page Byline Dialog (UI Batch 6 / F23)
 *
 * Rendered inside Confluence's `confluence:contentBylineItem` module
 * (`controltrace-policy-byline`) when a user clicks ControlTrace beneath a
 * Confluence page title. Preserves 100% of `getConfluencePolicyControls` &
 * live `runEvaluation` Recheck behavior while upgrading to:
 * - Matching dark-slate compact header, top loading bar & shimmer skeleton
 * - Button spinners on Refresh and live Recheck
 * - Left-accented control cards with compact `OutcomeMeter` health bars
 * - Expandable page-level check breakdown so compact dialogs stay clean
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  Icon,
  OutcomeMeter,
  Spinner,
  TopLoadingBar,
  UI_PRIMITIVES_STYLES,
} from './UiPrimitives';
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
      <style>{UI_PRIMITIVES_STYLES}</style>
      <style>{BYLINE_STYLES}</style>

      <TopLoadingBar
        active={loading || Boolean(recheckingId)}
        label="Loading linked policy controls"
      />

      {/* Compact Dark-Slate Header */}
      <div className="ct-cb-header">
        <div className="ct-cb-brand">
          <span className="ct-cb-logo" aria-hidden="true">
            <Icon name="shield" size={14} />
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
          className="ct-cb-refresh-btn"
          disabled={loading}
          onClick={() => void loadLinkedControls()}
        >
          {loading ? <Spinner size="xs" light /> : <Icon name="refresh" size={12} />}
          <span>{loading ? 'Refreshing...' : 'Refresh'}</span>
        </button>
      </div>

      {statusNotice && (
        <div className="ct-cb-banner ct-cb-banner-ok">
          <Icon name="check" size={14} />
          <span>{statusNotice}</span>
        </div>
      )}

      {error && (
        <div className="ct-cb-banner ct-cb-banner-err" role="alert">
          <Icon name="alert" size={14} />
          <span>
            <strong>Error:</strong> {error}
          </span>
        </div>
      )}

      {/* Shimmer Loading Skeleton */}
      {loading && !data && (
        <div className="ct-cb-skel-wrap" aria-busy="true" aria-label="Loading policy controls">
          <div className="ct-skel" style={{ height: 82, borderRadius: 10 }} />
          <div className="ct-skel" style={{ height: 82, borderRadius: 10 }} />
        </div>
      )}

      {!loading && data && (
        <>
          {data.controls.length === 0 ? (
            <div className="ct-cb-box">
              <div className="ct-cb-bold">No linked ControlTrace controls yet</div>
              <p className="ct-cb-small ct-cb-muted ct-cb-mt-4">
                None of the {data.totalControlCount} configured control
                {data.totalControlCount === 1 ? '' : 's'} currently reference this page as a
                policy source or evaluated C3 Confluence page. Open{' '}
                <strong>ControlTrace</strong> in Jira to link this page or create a C3 policy
                freshness control.
              </p>
            </div>
          ) : (
            <div className="ct-cb-list">
              {data.controls.map((ctrl) => {
                const isRechecking = recheckingId === ctrl.controlId;
                const accent = ctrl.state ? `ct-cb-accent-${ctrl.state}` : 'ct-cb-accent-idle';

                return (
                  <div key={ctrl.controlId} className={`ct-cb-card ${accent}`}>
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
                        {isRechecking ? (
                          <Spinner size="xs" light />
                        ) : (
                          <Icon name="play" size={11} />
                        )}
                        <span>{isRechecking ? 'Rechecking...' : 'Recheck'}</span>
                      </button>
                    </div>

                    <p className="ct-cb-small ct-cb-muted ct-cb-mt-6">
                      {ctrl.controlStatement}
                    </p>

                    {ctrl.counts && (
                      <div className="ct-cb-mt-6">
                        <OutcomeMeter
                          passed={ctrl.counts.passed}
                          failed={ctrl.counts.failed}
                          unknown={ctrl.counts.unknown}
                          notApplicable={ctrl.counts.notApplicable}
                        />
                        <div className="ct-cb-small ct-cb-muted ct-cb-mt-4">
                          Evaluated {formatDateTime(ctrl.evaluatedAt ?? undefined)}
                        </div>
                      </div>
                    )}

                    {ctrl.staleMarker && (
                      <div className="ct-cb-banner ct-cb-banner-warn ct-cb-mt-6">
                        <Icon name="clock" size={13} />
                        <span>
                          <strong>Evidence changed since last evaluation.</strong>{' '}
                          {ctrl.staleMarker.reason}
                        </span>
                      </div>
                    )}

                    {ctrl.pageChecks.length > 0 && (
                      <div className="ct-cb-checks ct-cb-mt-6">
                        {ctrl.pageChecks.map((chk, idx) => (
                          <div
                            key={`${chk.ruleId}-${idx}`}
                            className="ct-cb-check-row"
                          >
                            <span
                              className={`ct-cb-pill ${
                                chk.excepted ? 'ct-cb-out-pass' : `ct-cb-out-${chk.status}`
                              }`}
                            >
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
// 3. Scoped Modern Styles for Confluence Byline Dialog
// ============================================================================

const BYLINE_STYLES = `
  .ct-cb-root {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, sans-serif;
    color: #172B4D;
    background: #F4F6FA;
    padding: 10px 12px 14px;
    font-size: 13px;
    box-sizing: border-box;
  }
  .ct-cb-header {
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
  .ct-cb-brand {
    display: flex;
    align-items: center;
    gap: 9px;
  }
  .ct-cb-logo {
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
  .ct-cb-title { font-size: 13.5px; font-weight: 700; color: #FFFFFF; }
  .ct-cb-sub { font-size: 11px; color: rgba(255, 255, 255, 0.78); }
  .ct-cb-sub code {
    background: rgba(255, 255, 255, 0.14);
    padding: 1px 5px;
    border-radius: 4px;
    color: #E9F2FF;
  }
  .ct-cb-refresh-btn {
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
  .ct-cb-refresh-btn:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.22);
  }
  .ct-cb-refresh-btn:disabled { opacity: 0.6; cursor: not-allowed; }

  .ct-cb-skel-wrap {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .ct-cb-btn {
    border: 1px solid #D5DCE6;
    background: #FFFFFF;
    color: #172B4D;
    border-radius: 7px;
    padding: 5px 11px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-family: inherit;
  }
  .ct-cb-btn-primary {
    background: #0C66E4;
    border-color: #0C66E4;
    color: #FFFFFF;
    box-shadow: 0 2px 6px rgba(12, 102, 228, 0.22);
  }
  .ct-cb-btn-primary:hover:not(:disabled) { background: #0055CC; }
  .ct-cb-btn:disabled { opacity: 0.55; cursor: not-allowed; }

  .ct-cb-list { display: flex; flex-direction: column; gap: 10px; }
  .ct-cb-box {
    background: #FFFFFF;
    border: 1px solid #E1E6EE;
    border-radius: 10px;
    padding: 12px 14px;
  }
  .ct-cb-card {
    background: #FFFFFF;
    border: 1px solid #E1E6EE;
    border-left: 4px solid #B3BAC5;
    border-radius: 10px;
    padding: 11px 13px;
    box-shadow: 0 2px 6px rgba(9, 30, 66, 0.03);
  }
  .ct-cb-accent-ready_for_review { border-left-color: #1F845A; }
  .ct-cb-accent-degraded { border-left-color: #C9372C; }
  .ct-cb-accent-at_risk { border-left-color: #CF9F02; }
  .ct-cb-accent-insufficient_evidence { border-left-color: #D97706; }
  .ct-cb-accent-blocked { border-left-color: #6E5DC6; }

  .ct-cb-card-top {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 8px;
  }
  .ct-cb-name { font-size: 13.5px; font-weight: 700; color: #091E42; }
  .ct-cb-ver {
    font-size: 10px;
    background: #EFF2F7;
    color: #44546F;
    padding: 1px 6px;
    border-radius: 5px;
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
    font-size: 10.5px;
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
  .ct-cb-state-blocked, .ct-cb-conf-unknown { background: #F3F0FF; color: #5E4DB2; }
  .ct-cb-state-insufficient_evidence, .ct-cb-conf-low { background: #FFF3EB; color: #A54800; }

  .ct-cb-banner {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    border-radius: 8px;
    padding: 8px 10px;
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
    background: #FAFCFF;
    border: 1px solid #E5EAF2;
    border-radius: 8px;
    padding: 6px 9px;
  }
  .ct-cb-disclaimer {
    margin-top: 12px;
    padding-top: 8px;
    border-top: 1px solid #E1E6EE;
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