/**
 * ControlTrace v3 — Modern UI Primitives, Loading Animations & Control Lifecycle Bar
 *
 * Shared visual toolkit for the upgraded ControlTrace experience:
 * - Crisp inline SVG icons (zero external icon library dependencies)
 * - Indeterminate top loading bar, button/inline spinners, orbiting pulse loaders,
 *   and shimmer skeletons for cards, tables, and control detail screens
 * - Segmented Pass / Fail / Unknown / N/A visual health meter
 * - Interactive 6-stage Live Control Lifecycle Trace Bar showing exact assurance progress
 */

import React from 'react';
import {
  CONFIDENCE_LABELS,
  STATE_LABELS,
  type Confidence,
  type ControlState,
} from './types';

// ============================================================================
// 1. Crisp Inline SVG Icon System
// ============================================================================

export type IconName =
  | 'compass'
  | 'shield'
  | 'layers'
  | 'plus'
  | 'database'
  | 'activity'
  | 'plug'
  | 'sparkles'
  | 'refresh'
  | 'check'
  | 'x'
  | 'alert'
  | 'help'
  | 'lock'
  | 'clock'
  | 'wrench'
  | 'file'
  | 'history'
  | 'chevronRight'
  | 'chevronLeft'
  | 'play'
  | 'eye'
  | 'gitBranch'
  | 'book'
  | 'listChecks'
  | 'menu'
  | 'zap'
  | 'sliders'
  | 'arrowRight';

export function Icon({
  name,
  size = 16,
  className = '',
}: {
  name: IconName;
  size?: number;
  className?: string;
}): React.ReactElement {
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className: `ct-ico ${className}`.trim(),
    'aria-hidden': true as const,
  };

  switch (name) {
    case 'compass':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="10" />
          <polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76" />
        </svg>
      );
    case 'shield':
      return (
        <svg {...common}>
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case 'layers':
      return (
        <svg {...common}>
          <polygon points="12 2 2 7 12 12 22 7 12 2" />
          <polyline points="2 17 12 22 22 17" />
          <polyline points="2 12 12 17 22 12" />
        </svg>
      );
    case 'plus':
      return (
        <svg {...common}>
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      );
    case 'database':
      return (
        <svg {...common}>
          <ellipse cx="12" cy="5" rx="9" ry="3" />
          <path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3" />
          <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
        </svg>
      );
    case 'activity':
      return (
        <svg {...common}>
          <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
        </svg>
      );
    case 'plug':
      return (
        <svg {...common}>
          <path d="M12 22v-5" />
          <path d="M9 8V2" />
          <path d="M15 8V2" />
          <path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
        </svg>
      );
    case 'sparkles':
      return (
        <svg {...common}>
          <path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z" />
        </svg>
      );
    case 'refresh':
      return (
        <svg {...common}>
          <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
          <path d="M3 3v5h5" />
          <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
          <path d="M16 16h5v5" />
        </svg>
      );
    case 'check':
      return (
        <svg {...common}>
          <polyline points="20 6 9 17 4 12" />
        </svg>
      );
    case 'x':
      return (
        <svg {...common}>
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      );
    case 'alert':
      return (
        <svg {...common}>
          <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
      );
    case 'help':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="10" />
          <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
      );
    case 'lock':
      return (
        <svg {...common}>
          <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
          <path d="M7 11V7a5 5 0 0 1 10 0v4" />
        </svg>
      );
    case 'clock':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="10" />
          <polyline points="12 6 12 12 16 14" />
        </svg>
      );
    case 'wrench':
      return (
        <svg {...common}>
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
        </svg>
      );
    case 'file':
      return (
        <svg {...common}>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <line x1="16" y1="13" x2="8" y2="13" />
          <line x1="16" y1="17" x2="8" y2="17" />
        </svg>
      );
    case 'history':
      return (
        <svg {...common}>
          <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
          <path d="M3 3v5h5" />
          <path d="M12 7v5l4 2" />
        </svg>
      );
    case 'chevronRight':
      return (
        <svg {...common}>
          <polyline points="9 18 15 12 9 6" />
        </svg>
      );
    case 'chevronLeft':
      return (
        <svg {...common}>
          <polyline points="15 18 9 12 15 6" />
        </svg>
      );
    case 'play':
      return (
        <svg {...common}>
          <polygon points="5 3 19 12 5 21 5 3" />
        </svg>
      );
    case 'eye':
      return (
        <svg {...common}>
          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      );
    case 'gitBranch':
      return (
        <svg {...common}>
          <line x1="6" y1="3" x2="6" y2="15" />
          <circle cx="18" cy="6" r="3" />
          <circle cx="6" cy="18" r="3" />
          <path d="M18 9a9 9 0 0 1-9 9" />
        </svg>
      );
    case 'book':
      return (
        <svg {...common}>
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
          <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
        </svg>
      );
    case 'listChecks':
      return (
        <svg {...common}>
          <path d="m3 17 2 2 4-4" />
          <path d="m3 7 2 2 4-4" />
          <path d="M13 6h8" />
          <path d="M13 12h8" />
          <path d="M13 18h8" />
        </svg>
      );
    case 'menu':
      return (
        <svg {...common}>
          <line x1="3" y1="12" x2="21" y2="12" />
          <line x1="3" y1="6" x2="21" y2="6" />
          <line x1="3" y1="18" x2="21" y2="18" />
        </svg>
      );
    case 'zap':
      return (
        <svg {...common}>
          <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
        </svg>
      );
    case 'sliders':
      return (
        <svg {...common}>
          <line x1="4" y1="21" x2="4" y2="14" />
          <line x1="4" y1="10" x2="4" y2="3" />
          <line x1="12" y1="21" x2="12" y2="12" />
          <line x1="12" y1="8" x2="12" y2="3" />
          <line x1="20" y1="21" x2="20" y2="16" />
          <line x1="20" y1="12" x2="20" y2="3" />
          <line x1="1" y1="14" x2="7" y2="14" />
          <line x1="9" y1="8" x2="15" y2="8" />
          <line x1="17" y1="16" x2="23" y2="16" />
        </svg>
      );
    case 'arrowRight':
      return (
        <svg {...common}>
          <line x1="5" y1="12" x2="19" y2="12" />
          <polyline points="12 5 19 12 12 19" />
        </svg>
      );
  }
}

// ============================================================================
// 2. Loading Animations (Top Bar, Spinners, Pulse Banner & Shimmer Skeletons)
// ============================================================================

export function TopLoadingBar({
  active,
  label,
}: {
  active: boolean;
  label?: string;
}): React.ReactElement | null {
  if (!active) return null;
  return (
    <div
      className="ct-topline-wrap"
      role="progressbar"
      aria-busy="true"
      aria-label={label || 'Loading'}
    >
      <div className="ct-topline-bar" />
    </div>
  );
}

export function Spinner({
  size = 'sm',
  light = false,
}: {
  size?: 'xs' | 'sm' | 'md' | 'lg';
  light?: boolean;
}): React.ReactElement {
  return (
    <span
      className={`ct-spinner ct-spinner-${size} ${light ? 'ct-spinner-light' : ''}`}
      aria-hidden="true"
    />
  );
}

export function LoadingPulseBanner({
  title,
  subtitle,
}: {
  title: string;
  subtitle?: string;
}): React.ReactElement {
  return (
    <div className="ct-loading-banner" role="status" aria-live="polite">
      <div className="ct-orbit-loader" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
      <div>
        <div className="ct-loading-title">{title}</div>
        {subtitle && <div className="ct-loading-sub">{subtitle}</div>}
      </div>
    </div>
  );
}

export function SkeletonCards({ count = 4 }: { count?: number }): React.ReactElement {
  return (
    <div className="ct-skel-grid" aria-busy="true" aria-label="Loading items">
      {Array.from({ length: count }).map((_, idx) => (
        <div key={idx} className="ct-skel-card">
          <div className="ct-skel ct-skel-line-xs" />
          <div className="ct-skel ct-skel-line-lg" />
          <div className="ct-skel ct-skel-line-md" />
        </div>
      ))}
    </div>
  );
}

export function SkeletonTable({ rows = 5 }: { rows?: number }): React.ReactElement {
  return (
    <div className="ct-skel-table" aria-busy="true" aria-label="Loading table">
      <div className="ct-skel ct-skel-head" />
      {Array.from({ length: rows }).map((_, idx) => (
        <div key={idx} className="ct-skel-row">
          <div className="ct-skel ct-skel-cell-sm" />
          <div className="ct-skel ct-skel-cell-lg" />
          <div className="ct-skel ct-skel-cell-md" />
          <div className="ct-skel ct-skel-cell-sm" />
        </div>
      ))}
    </div>
  );
}

export function ControlDetailSkeleton(): React.ReactElement {
  return (
    <div className="ct-skel-detail" aria-busy="true" aria-label="Loading control detail">
      <div className="ct-skel-card" style={{ padding: 20 }}>
        <div className="ct-skel ct-skel-line-md" style={{ width: '42%', height: 22 }} />
        <div className="ct-skel ct-skel-line-md" style={{ width: '74%', marginTop: 10 }} />
        <div className="ct-skel-grid" style={{ marginTop: 16 }}>
          <div className="ct-skel" style={{ height: 84, borderRadius: 10 }} />
          <div className="ct-skel" style={{ height: 84, borderRadius: 10 }} />
          <div className="ct-skel" style={{ height: 84, borderRadius: 10 }} />
        </div>
      </div>
      <SkeletonTable rows={4} />
    </div>
  );
}

// ============================================================================
// 3. Visual Outcome Health Meter (Pass / Fail / Unknown / N/A)
// ============================================================================

export function OutcomeMeter({
  passed,
  failed,
  unknown,
  notApplicable = 0,
  compact = false,
}: {
  passed: number;
  failed: number;
  unknown: number;
  notApplicable?: number;
  compact?: boolean;
}): React.ReactElement {
  const activeTotal = passed + failed + unknown;
  const total = activeTotal + notApplicable;
  const passPct = activeTotal > 0 ? Math.round((passed / activeTotal) * 100) : 0;

  if (total === 0) {
    return (
      <div className="ct-meter-wrap">
        <div className="ct-meter-track">
          <div className="ct-meter-seg ct-meter-na" style={{ width: '100%' }} />
        </div>
        {!compact && <span className="ct-meter-caption">No checks evaluated</span>}
      </div>
    );
  }

  const pW = (passed / total) * 100;
  const fW = (failed / total) * 100;
  const uW = (unknown / total) * 100;
  const naW = (notApplicable / total) * 100;

  return (
    <div className="ct-meter-wrap">
      <div
        className="ct-meter-track"
        title={`Pass: ${passed} · Fail: ${failed} · Unknown: ${unknown} · N/A: ${notApplicable}`}
      >
        {pW > 0 && <div className="ct-meter-seg ct-meter-pass" style={{ width: `${pW}%` }} />}
        {fW > 0 && <div className="ct-meter-seg ct-meter-fail" style={{ width: `${fW}%` }} />}
        {uW > 0 && (
          <div className="ct-meter-seg ct-meter-unknown" style={{ width: `${uW}%` }} />
        )}
        {naW > 0 && <div className="ct-meter-seg ct-meter-na" style={{ width: `${naW}%` }} />}
      </div>
      {!compact && (
        <div className="ct-meter-legend">
          <span>
            <strong>{passPct}%</strong> pass rate
          </span>
          <span>
            {passed} pass · {failed} fail · {unknown} unknown
            {notApplicable > 0 ? ` · ${notApplicable} N/A` : ''}
          </span>
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 4. Interactive Live Control Lifecycle Trace Stepper (Control Detail)
// ============================================================================

export type LifecycleStageKey =
  | 'define'
  | 'collect'
  | 'evaluate'
  | 'triage'
  | 'remediate'
  | 'recheck';

export interface ControlLifecycleBarProps {
  controlVersion: number;
  hasEvaluation: boolean;
  state?: ControlState | null;
  confidence?: Confidence | null;
  sourcesCount: number;
  evidenceCount: number;
  findingsCount: number;
  triagedOrExceptedCount: number;
  hasEvidencePage: boolean;
  hasDiff: boolean;
  isStale: boolean;
  driftEnabled?: boolean;
  onJumpStage?: (stage: LifecycleStageKey) => void;
}

export function ControlLifecycleBar({
  controlVersion,
  hasEvaluation,
  state,
  confidence,
  sourcesCount,
  evidenceCount,
  findingsCount,
  triagedOrExceptedCount,
  hasEvidencePage,
  hasDiff,
  isStale,
  driftEnabled,
  onJumpStage,
}: ControlLifecycleBarProps): React.ReactElement {
  const stages: {
    key: LifecycleStageKey;
    step: string;
    title: string;
    detail: string;
    status: 'done' | 'active' | 'warn' | 'idle';
  }[] = [
    {
      key: 'define',
      step: '01',
      title: 'Policy & Scope',
      detail: `Control v${controlVersion} active`,
      status: 'done',
    },
    {
      key: 'collect',
      step: '02',
      title: 'Evidence Ingest',
      detail: hasEvaluation
        ? `${evidenceCount} rec · ${sourcesCount} src`
        : 'Awaiting run',
      status: hasEvaluation ? (evidenceCount > 0 ? 'done' : 'warn') : 'idle',
    },
    {
      key: 'evaluate',
      step: '03',
      title: '3-Valued Eval',
      detail: state
        ? `${STATE_LABELS[state]}${confidence ? ` (${confidence})` : ''}`
        : 'Not evaluated',
      status: !state
        ? 'idle'
        : state === 'ready_for_review'
          ? 'done'
          : state === 'degraded' || state === 'blocked'
            ? 'warn'
            : 'active',
    },
    {
      key: 'triage',
      step: '04',
      title: 'Human Triage',
      detail:
        findingsCount === 0
          ? '0 open findings'
          : `${triagedOrExceptedCount}/${findingsCount} addressed`,
      status:
        !hasEvaluation
          ? 'idle'
          : findingsCount === 0 || triagedOrExceptedCount >= findingsCount
            ? 'done'
            : 'active',
    },
    {
      key: 'remediate',
      step: '05',
      title: 'Repair & Report',
      detail: hasEvidencePage ? 'Confluence published' : 'Draft / Export ready',
      status: hasEvidencePage ? 'done' : hasEvaluation ? 'active' : 'idle',
    },
    {
      key: 'recheck',
      step: '06',
      title: 'Recheck & Drift',
      detail: isStale
        ? 'Stale — Recheck now'
        : hasDiff
          ? 'Diff verified'
          : driftEnabled
            ? 'Hourly monitor on'
            : 'Ready to recheck',
      status: isStale ? 'warn' : hasDiff || driftEnabled ? 'done' : 'idle',
    },
  ];

  return (
    <div className="ct-lc-wrap" aria-label="Control assurance lifecycle trace">
      <div className="ct-lc-head">
        <div className="ct-lc-title-row">
          <Icon name="gitBranch" size={14} />
          <span>LIVE CONTROL TRACE</span>
          {state && confidence && (
            <span className="ct-lc-meta">
              State: <strong>{STATE_LABELS[state]}</strong> · Confidence:{' '}
              <strong>{CONFIDENCE_LABELS[confidence]}</strong>
            </span>
          )}
        </div>
        <span className="ct-lc-hint">Click any stage to jump directly to its section</span>
      </div>

      <div className="ct-lc-rail">
        {stages.map((st, idx) => (
          <React.Fragment key={st.key}>
            <button
              type="button"
              className={`ct-lc-node ct-lc-${st.status}`}
              onClick={() => onJumpStage?.(st.key)}
            >
              <div className="ct-lc-node-top">
                <span className="ct-lc-step">{st.step}</span>
                <span className={`ct-lc-dot ct-lc-dot-${st.status}`} />
              </div>
              <div className="ct-lc-node-title">{st.title}</div>
              <div className="ct-lc-node-detail">{st.detail}</div>
            </button>
            {idx < stages.length - 1 && (
              <div className="ct-lc-connector" aria-hidden="true">
                <Icon name="chevronRight" size={14} />
              </div>
            )}
          </React.Fragment>
        ))}
      </div>
    </div>
  );
}

// ============================================================================
// 5. Shared Animation & Primitive Styles (Included once in App.tsx)
// ============================================================================

export const UI_PRIMITIVES_STYLES = `
  .ct-ico {
    display: inline-block;
    vertical-align: middle;
    flex-shrink: 0;
  }

  /* Top Indeterminate Loading Bar */
  .ct-topline-wrap {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: 3px;
    background: rgba(12, 102, 228, 0.14);
    z-index: 2500;
    overflow: hidden;
  }
  .ct-topline-bar {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 38%;
    background: linear-gradient(90deg, #0C66E4, #388BFF, #6E5DC6);
    border-radius: 999px;
    animation: ct-indeterminate 1.2s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  }
  @keyframes ct-indeterminate {
    0% { left: -40%; width: 35%; }
    50% { left: 32%; width: 52%; }
    100% { left: 105%; width: 35%; }
  }

  /* Spinners */
  .ct-spinner {
    display: inline-block;
    border-radius: 50%;
    border: 2px solid rgba(12, 102, 228, 0.22);
    border-top-color: #0C66E4;
    animation: ct-spin 0.72s linear infinite;
    flex-shrink: 0;
  }
  .ct-spinner-light {
    border-color: rgba(255, 255, 255, 0.35);
    border-top-color: #FFFFFF;
  }
  .ct-spinner-xs { width: 11px; height: 11px; border-width: 1.8px; }
  .ct-spinner-sm { width: 14px; height: 14px; border-width: 2px; }
  .ct-spinner-md { width: 20px; height: 20px; border-width: 2.5px; }
  .ct-spinner-lg { width: 28px; height: 28px; border-width: 3px; }
  @keyframes ct-spin {
    to { transform: rotate(360deg); }
  }

  /* Orbiting Pulse Banner */
  .ct-loading-banner {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 12px 16px;
    border-radius: 12px;
    background: linear-gradient(135deg, #EEF5FF 0%, #F5F2FF 100%);
    border: 1px solid #BCD6FF;
    color: #172B4D;
  }
  .ct-orbit-loader {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .ct-orbit-loader span {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #0C66E4;
    animation: ct-bounce 1.2s ease-in-out infinite;
  }
  .ct-orbit-loader span:nth-child(2) {
    background: #5E4DB2;
    animation-delay: 0.16s;
  }
  .ct-orbit-loader span:nth-child(3) {
    background: #1F845A;
    animation-delay: 0.32s;
  }
  @keyframes ct-bounce {
    0%, 80%, 100% { transform: scale(0.55); opacity: 0.45; }
    40% { transform: scale(1.12); opacity: 1; }
  }
  .ct-loading-title { font-size: 13px; font-weight: 700; color: #091E42; }
  .ct-loading-sub { font-size: 12px; color: #44546F; margin-top: 2px; }

  /* Shimmer Skeletons */
  .ct-skel {
    background: linear-gradient(90deg, #ECEFF3 25%, #F7F9FC 50%, #ECEFF3 75%);
    background-size: 200% 100%;
    animation: ct-shimmer 1.45s ease-in-out infinite;
    border-radius: 6px;
  }
  @keyframes ct-shimmer {
    0% { background-position: 200% 0; }
    100% { background-position: -200% 0; }
  }
  .ct-skel-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
    gap: 12px;
  }
  .ct-skel-card {
    background: #FFFFFF;
    border: 1px solid #E3E7ED;
    border-radius: 12px;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .ct-skel-line-xs { height: 10px; width: 45%; }
  .ct-skel-line-md { height: 13px; width: 72%; }
  .ct-skel-line-lg { height: 26px; width: 38%; }
  .ct-skel-table {
    background: #FFFFFF;
    border: 1px solid #E3E7ED;
    border-radius: 12px;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .ct-skel-head { height: 18px; width: 28%; }
  .ct-skel-row {
    display: grid;
    grid-template-columns: 1fr 2.4fr 1.2fr 0.9fr;
    gap: 12px;
    padding-top: 10px;
    border-top: 1px solid #F1F2F4;
  }
  .ct-skel-cell-sm, .ct-skel-cell-md, .ct-skel-cell-lg { height: 14px; }
  .ct-skel-detail { display: flex; flex-direction: column; gap: 16px; }

  /* Visual Health Meter */
  .ct-meter-wrap {
    display: flex;
    flex-direction: column;
    gap: 5px;
    width: 100%;
  }
  .ct-meter-track {
    display: flex;
    height: 7px;
    width: 100%;
    border-radius: 999px;
    background: #EBECF0;
    overflow: hidden;
    gap: 1px;
  }
  .ct-meter-seg {
    height: 100%;
    transition: width 0.35s ease;
  }
  .ct-meter-pass { background: linear-gradient(90deg, #1F845A, #22A06B); }
  .ct-meter-fail { background: linear-gradient(90deg, #C9372C, #E2483D); }
  .ct-meter-unknown { background: linear-gradient(90deg, #CF9F02, #E2B203); }
  .ct-meter-na { background: #C1C7D0; }
  .ct-meter-legend {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    font-size: 11px;
    color: #626F86;
  }
  .ct-meter-caption {
    font-size: 11px;
    color: #626F86;
  }

  /* Interactive Live Control Lifecycle Trace Stepper */
  .ct-lc-wrap {
    background: linear-gradient(135deg, #FFFFFF 0%, #F7FAFF 100%);
    border: 1px solid #D8E2F0;
    border-radius: 14px;
    padding: 14px 16px;
    box-shadow: 0 2px 10px rgba(9, 30, 66, 0.04);
  }
  .ct-lc-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
  }
  .ct-lc-title-row {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    font-size: 11px;
    font-weight: 800;
    letter-spacing: 0.06em;
    color: #0C66E4;
  }
  .ct-lc-meta {
    font-weight: 500;
    letter-spacing: 0;
    color: #44546F;
    font-size: 12px;
    padding-left: 8px;
    border-left: 1px solid #D8E2F0;
  }
  .ct-lc-hint {
    font-size: 11px;
    color: #626F86;
  }
  .ct-lc-rail {
    display: flex;
    align-items: stretch;
    gap: 6px;
    overflow-x: auto;
    padding-bottom: 2px;
  }
  .ct-lc-node {
    flex: 1 1 128px;
    min-width: 124px;
    text-align: left;
    border: 1px solid #DFE1E6;
    border-radius: 10px;
    padding: 9px 11px;
    background: #FFFFFF;
    cursor: pointer;
    font-family: inherit;
    transition: transform 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
  }
  .ct-lc-node:hover {
    transform: translateY(-2px);
    border-color: #0C66E4;
    box-shadow: 0 4px 12px rgba(12, 102, 228, 0.12);
  }
  .ct-lc-done {
    border-color: #BCE8D5;
    background: #F6FFFA;
  }
  .ct-lc-active {
    border-color: #85B8FF;
    background: #F0F6FF;
  }
  .ct-lc-warn {
    border-color: #F5CD47;
    background: #FFFCF0;
  }
  .ct-lc-idle {
    background: #FAFBFC;
  }
  .ct-lc-node-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 4px;
  }
  .ct-lc-step {
    font-size: 10px;
    font-weight: 800;
    color: #626F86;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .ct-lc-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
  }
  .ct-lc-dot-done { background: #1F845A; }
  .ct-lc-dot-active {
    background: #0C66E4;
    box-shadow: 0 0 0 3px rgba(12, 102, 228, 0.2);
  }
  .ct-lc-dot-warn {
    background: #E56910;
    box-shadow: 0 0 0 3px rgba(229, 105, 16, 0.2);
  }
  .ct-lc-dot-idle { background: #C1C7D0; }
  .ct-lc-node-title {
    font-size: 12px;
    font-weight: 700;
    color: #172B4D;
  }
  .ct-lc-node-detail {
    font-size: 11px;
    color: #626F86;
    margin-top: 2px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ct-lc-connector {
    display: flex;
    align-items: center;
    color: #B3BAC5;
    flex-shrink: 0;
  }
`;