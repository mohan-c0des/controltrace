/**
 * ControlTrace v3 — Modern Sidebar Workspace & Forge Surface Router (UI Batch 2)
 *
 * Connects `@forge/bridge` to all ControlTrace Custom UI surfaces while keeping
 * every backend resolver contract and state transition intact:
 * - `jira:issuePanel` (`controltrace-issue-panel`): renders `<IssuePanel />` (`F16`).
 * - `confluence:contentBylineItem` (`controltrace-policy-byline`): renders `<ConfluenceByline />` (`F23`).
 * - `jira:projectPage` (`controltrace-project-page`): renders `<ProjectPageApp />`
 *   with a modern left navigation sidebar, top indeterminate loading bar, shimmer
 *   skeletons, interactive Guided Tour & Complete Control Trace studio, and all 7
 *   workspace views.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { view } from '@forge/bridge';
import { IssuePanel } from './IssuePanel';
import { ConfluenceByline } from './ConfluenceByline';
import { ConnectionsTab } from './ConnectionsTab';
import {
  CoverageDashboard,
  filterCoverageControls,
  type CoverageFilterKey,
  type CoverageModeFilter,
} from './CoverageDashboard';
import { ControlBuilderTab } from './ControlBuilderTab';
import { ControlDetailTab } from './ControlDetailTab';
import { AuditTab, LedgerTab, SetupTab } from './LedgerAndSetupTabs';
import { GuidedTourModal } from './GuidedTourModal';
import {
  Icon,
  LoadingPulseBanner,
  OutcomeMeter,
  SkeletonCards,
  SkeletonTable,
  Spinner,
  TopLoadingBar,
  UI_PRIMITIVES_STYLES,
  type IconName,
} from './UiPrimitives';
import {
  CONFIDENCE_LABELS,
  STATE_LABELS,
  callResolver,
  formatDateTime,
  type ActiveTab,
  type AuditEvent,
  type BannerMessage,
  type BuilderMode,
  type Control,
  type ControlDetailData,
  type ControlOverviewItem,
  type ExceptionRecord,
  type ForgeViewContext,
  type JobRecord,
  type JobStatusData,
  type LedgerRecordEnvelope,
  type LedgerSummary,
  type PackHealthReport,
  type StartEvaluationResponse,
  type WorkspaceContextData,
} from './types';

const TOUR_STORAGE_KEY = 'controltrace_guided_tour_seen_v3';

function hasSeenTour(): boolean {
  try {
    return window.localStorage.getItem(TOUR_STORAGE_KEY) === '1';
  } catch {
    return true;
  }
}

function markTourSeen(): void {
  try {
    window.localStorage.setItem(TOUR_STORAGE_KEY, '1');
  } catch {
    // Sandboxed iframes may disallow localStorage; fail silently.
  }
}

// ============================================================================
// 1. Context-Aware Forge Surface Router
// ============================================================================

export function App(): React.ReactElement {
  const [surface, setSurface] = useState<
    'loading' | 'issuePanel' | 'confluenceByline' | 'projectPage'
  >('loading');
  const [panelContext, setPanelContext] = useState<{
    issueKey?: string;
    projectKey?: string;
    pageId?: string;
    spaceKey?: string;
  }>({});

  useEffect(() => {
    let active = true;
    async function detectSurface() {
      try {
        const ctx = (await view.getContext()) as ForgeViewContext | undefined;
        if (!active) return;

        const moduleKey = ctx?.moduleKey ?? '';
        const extType = ctx?.extension?.type ?? '';
        const issueKey = ctx?.extension?.issue?.key;
        const projectKey = ctx?.extension?.project?.key;
        const pageId = ctx?.extension?.content?.id;
        const spaceKey = ctx?.extension?.space?.key;

        const isIssuePanel =
          moduleKey === 'controltrace-issue-panel' ||
          extType === 'jira:issuePanel' ||
          (Boolean(issueKey) && extType !== 'jira:projectPage');

        const isConfluenceByline =
          moduleKey === 'controltrace-policy-byline' ||
          extType === 'confluence:contentBylineItem' ||
          (Boolean(pageId) && !issueKey && extType !== 'jira:projectPage');

        if (isIssuePanel) {
          setPanelContext({ issueKey, projectKey });
          setSurface('issuePanel');
        } else if (isConfluenceByline) {
          setPanelContext({ pageId, spaceKey });
          setSurface('confluenceByline');
        } else {
          setSurface('projectPage');
        }
      } catch {
        if (active) setSurface('projectPage');
      }
    }

    void detectSurface();
    return () => {
      active = false;
    };
  }, []);

  if (surface === 'loading') {
    return (
      <div
        style={{
          fontFamily:
            '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, sans-serif',
          padding: 28,
          minHeight: '100vh',
          background: '#F4F6FA',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <style>{UI_PRIMITIVES_STYLES}</style>
        <LoadingPulseBanner
          title="Initializing ControlTrace Workspace"
          subtitle="Detecting Atlassian Forge surface and tenant context..."
        />
      </div>
    );
  }

  if (surface === 'issuePanel') {
    return (
      <IssuePanel
        issueKey={panelContext.issueKey}
        projectKey={panelContext.projectKey}
      />
    );
  }

  if (surface === 'confluenceByline') {
    return (
      <ConfluenceByline
        pageId={panelContext.pageId}
        spaceKey={panelContext.spaceKey}
      />
    );
  }

  return <ProjectPageApp />;
}

// ============================================================================
// 2. Full Jira Project Page Application (`jira:projectPage`)
// ============================================================================

function ProjectPageApp(): React.ReactElement {
  const [activeTab, setActiveTab] = useState<ActiveTab>('overview');
  const [workspace, setWorkspace] = useState<WorkspaceContextData | null>(null);
  const [controls, setControls] = useState<ControlOverviewItem[]>([]);
  const [selectedControlId, setSelectedControlId] = useState<string | null>(null);
  const [controlDetail, setControlDetail] = useState<ControlDetailData | null>(null);
  const [viewingEvaluationId, setViewingEvaluationId] = useState<string | null>(null);

  const [loadingWorkspace, setLoadingWorkspace] = useState(true);
  const [refreshingOverview, setRefreshingOverview] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [busyControlId, setBusyControlId] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<JobRecord | null>(null);
  const [banner, setBanner] = useState<BannerMessage | null>(null);

  // Interactive Guided Tour & Complete Control Trace Modal
  const [tourOpen, setTourOpen] = useState(false);
  const [tourInitialView, setTourInitialView] = useState<'trace' | 'features'>('trace');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  // Create / Edit Control Builder state
  const [editingControl, setEditingControl] = useState<Control | null>(null);
  const [createInitialMode, setCreateInitialMode] = useState<BuilderMode>('jira');

  // Overview Coverage Dashboard & Exceptions Watchlist state (F17)
  const [allExceptions, setAllExceptions] = useState<ExceptionRecord[]>([]);
  const [loadingExceptions, setLoadingExceptions] = useState(false);
  const [coverageFilter, setCoverageFilter] = useState<CoverageFilterKey>('all');
  const [coverageModeFilter, setCoverageModeFilter] = useState<CoverageModeFilter>('all');
  const [coverageSearch, setCoverageSearch] = useState('');

  // Shared Ledger, Audit & Sample Pack state
  const [ledgers, setLedgers] = useState<LedgerSummary[]>([]);
  const [ledgerRecords, setLedgerRecords] = useState<LedgerRecordEnvelope[]>([]);
  const [selectedLedgerFilter, setSelectedLedgerFilter] = useState('');
  const [loadingLedger, setLoadingLedger] = useState(false);

  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [auditControlFilter, setAuditControlFilter] = useState('');
  const [loadingAudit, setLoadingAudit] = useState(false);

  const [packHealth, setPackHealth] = useState<PackHealthReport | null>(null);

  // --------------------------------------------------------------------------
  // Loaders (Unchanged Backend Contracts)
  // --------------------------------------------------------------------------

  const loadOverview = useCallback(async (): Promise<ControlOverviewItem[]> => {
    setRefreshingOverview(true);
    const res = await callResolver<ControlOverviewItem[]>('listControls');
    setRefreshingOverview(false);
    if (res.ok) {
      setControls(res.data);
      return res.data;
    }
    setBanner({ tone: 'error', text: `Could not load controls: ${res.error.message}` });
    return [];
  }, []);

  const loadAllExceptions = useCallback(async () => {
    setLoadingExceptions(true);
    const res = await callResolver<ExceptionRecord[]>('listExceptions', {});
    setLoadingExceptions(false);
    if (res.ok) {
      setAllExceptions(res.data);
    }
  }, []);

  const loadControlDetail = useCallback(
    async (controlId: string, evaluationId?: string) => {
      setLoadingDetail(true);
      const payload: Record<string, unknown> = {
        controlId,
        historyLimit: 20,
      };
      if (evaluationId) payload.evaluationId = evaluationId;

      const res = await callResolver<ControlDetailData>('getControlDetail', payload);
      setLoadingDetail(false);
      if (res.ok) {
        setControlDetail(res.data);
        setViewingEvaluationId(evaluationId ?? null);
        if (res.data.activeJob) {
          setActiveJob(res.data.activeJob);
        }
      } else {
        setBanner({
          tone: 'error',
          text: `Could not load control detail: ${res.error.message}`,
        });
      }
    },
    []
  );

  const loadLedger = useCallback(async (ledgerId?: string) => {
    setLoadingLedger(true);
    const [ledgersRes, recordsRes] = await Promise.all([
      callResolver<LedgerSummary[]>('listLedgers'),
      callResolver<LedgerRecordEnvelope[]>(
        'listLedgerRecords',
        ledgerId ? { ledgerId } : {}
      ),
    ]);
    setLoadingLedger(false);
    if (ledgersRes.ok) {
      setLedgers(ledgersRes.data);
    } else {
      setBanner({ tone: 'error', text: `Could not load ledgers: ${ledgersRes.error.message}` });
    }
    if (recordsRes.ok) {
      setLedgerRecords(recordsRes.data);
    } else {
      setBanner({
        tone: 'error',
        text: `Could not load ledger records: ${recordsRes.error.message}`,
      });
    }
  }, []);

  const loadAudit = useCallback(async (controlId?: string) => {
    setLoadingAudit(true);
    const payload: Record<string, unknown> = { limit: 100 };
    if (controlId) payload.controlId = controlId;
    const res = await callResolver<AuditEvent[]>('listAuditEvents', payload);
    setLoadingAudit(false);
    if (res.ok) {
      setAuditEvents(res.data);
    } else {
      setBanner({
        tone: 'error',
        text: `Could not load audit trail: ${res.error.message}`,
      });
    }
  }, []);

  const loadPackHealth = useCallback(async () => {
    const res = await callResolver<PackHealthReport>('getSamplePackHealth');
    if (res.ok) {
      setPackHealth(res.data);
    }
  }, []);

  const bootstrap = useCallback(async () => {
    setLoadingWorkspace(true);
    const wsRes = await callResolver<WorkspaceContextData>('getWorkspaceContext');
    if (wsRes.ok) {
      setWorkspace(wsRes.data);
    } else {
      setBanner({
        tone: 'error',
        text: `Failed to initialize workspace: ${wsRes.error.message}`,
      });
    }
    const [loadedControls] = await Promise.all([
      loadOverview(),
      loadAllExceptions(),
      loadLedger(),
      loadPackHealth(),
    ]);
    // F01: Greet fresh installs (0 controls) on the 3-path Start & Setup screen.
    if (loadedControls.length === 0) {
      setActiveTab('setup');
    }
    if (!hasSeenTour()) {
      setTourInitialView('trace');
      setTourOpen(true);
    }
    setLoadingWorkspace(false);
  }, [loadAllExceptions, loadLedger, loadOverview, loadPackHealth]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // Poll active async job until terminal status
  useEffect(() => {
    if (!activeJob || (activeJob.status !== 'queued' && activeJob.status !== 'running')) {
      return;
    }

    const timer = window.setInterval(async () => {
      const res = await callResolver<JobStatusData>('getJobStatus', {
        jobId: activeJob.jobId,
      });
      if (!res.ok) return;

      setActiveJob(res.data.job);
      if (
        res.data.job.status === 'completed' ||
        res.data.job.status === 'failed' ||
        res.data.job.status === 'cancelled'
      ) {
        setBusyControlId(null);
        await Promise.all([loadOverview(), loadAllExceptions()]);
        if (selectedControlId && selectedControlId === res.data.job.controlId) {
          await loadControlDetail(selectedControlId);
        }
        if (res.data.job.status === 'completed') {
          setBanner({
            tone: 'success',
            text: `Async evaluation completed (${res.data.job.recordsCollected} record(s) across ${res.data.job.pagesRead} page(s)).`,
          });
        } else if (res.data.job.status === 'cancelled') {
          setBanner({
            tone: 'warning',
            text: 'Evaluation was cancelled safely. Previous results were preserved.',
          });
        } else if (res.data.job.status === 'failed') {
          setBanner({
            tone: 'error',
            text: `Evaluation failed: ${res.data.job.error ?? 'Unknown error'}. Previous results were preserved.`,
          });
        }
      }
    }, 2000);

    return () => window.clearInterval(timer);
  }, [activeJob, loadAllExceptions, loadControlDetail, loadOverview, selectedControlId]);

  // --------------------------------------------------------------------------
  // Navigation & Shared Actions
  // --------------------------------------------------------------------------

  const openTour = (mode: 'trace' | 'features' = 'trace') => {
    setTourInitialView(mode);
    setTourOpen(true);
    setMobileNavOpen(false);
  };

  const closeTour = () => {
    markTourSeen();
    setTourOpen(false);
  };

  const navigateTab = (tab: ActiveTab) => {
    setMobileNavOpen(false);
    setActiveTab(tab);
    if (tab === 'setup') void loadPackHealth();
    if (tab === 'overview') void Promise.all([loadOverview(), loadAllExceptions()]);
    if (tab === 'ledger') void loadLedger(selectedLedgerFilter || undefined);
    if (tab === 'audit') void loadAudit(auditControlFilter || undefined);
  };

  const openControl = async (controlId: string) => {
    setMobileNavOpen(false);
    setSelectedControlId(controlId);
    setViewingEvaluationId(null);
    setActiveTab('detail');
    await loadControlDetail(controlId);
  };

  const handleRunEvaluation = async (controlId: string) => {
    setBusyControlId(controlId);
    setBanner({ tone: 'info', text: 'Running live evaluation...' });

    const res = await callResolver<StartEvaluationResponse>('runEvaluation', {
      controlId,
    });

    if (!res.ok) {
      setBusyControlId(null);
      setBanner({ tone: 'error', text: `Evaluation error: ${res.error.message}` });
      return;
    }

    if (res.data.mode === 'async') {
      setActiveJob(res.data.job);
      setBanner({
        tone: 'info',
        text: res.data.reusedActiveJob
          ? `Attached to active evaluation job (${res.data.job.pagesRead} page(s) read).`
          : `Large scope detected — collecting pages asynchronously (${res.data.job.recordsCollected} records so far)...`,
      });
      return;
    }

    setBusyControlId(null);
    setActiveJob(null);
    await Promise.all([loadOverview(), loadAllExceptions()]);
    if (selectedControlId === controlId) {
      await loadControlDetail(controlId);
    }

    if (res.data.evaluation) {
      const ev = res.data.evaluation;
      const diffNote = res.data.diff
        ? ` | Diff: ${res.data.diff.resolved.length} resolved, ${res.data.diff.introduced.length} introduced.`
        : '';
      setBanner({
        tone: ev.state === 'ready_for_review' ? 'success' : 'warning',
        text: `Evaluation complete: ${STATE_LABELS[ev.state]} (${CONFIDENCE_LABELS[ev.confidence]}). Evaluated ${ev.scopeSummary.evaluated} record(s).${diffNote}`,
      });
    } else if (res.data.job.status === 'failed') {
      setBanner({
        tone: 'error',
        text: `Evaluation failed: ${res.data.job.error ?? 'Unknown error'}`,
      });
    }
  };

  const handleCancelJob = async (jobId: string) => {
    const res = await callResolver<JobRecord>('cancelEvaluation', { jobId });
    if (res.ok) {
      setActiveJob(res.data);
      setBanner({
        tone: 'warning',
        text: 'Cancellation requested. Waiting for current step to stop...',
      });
    } else {
      setBanner({ tone: 'error', text: `Cancel failed: ${res.error.message}` });
    }
  };

  const handleResumeJob = async (jobId: string) => {
    const res = await callResolver<StartEvaluationResponse>('resumeEvaluation', { jobId });
    if (res.ok) {
      setActiveJob(res.data.job);
      setBanner({ tone: 'info', text: 'Resuming evaluation from last saved cursor...' });
    } else {
      setBanner({ tone: 'error', text: `Resume failed: ${res.error.message}` });
    }
  };

  const handleDeleteControl = async (controlId: string) => {
    const res = await callResolver<{ deleted: true }>('deleteControl', { controlId });
    if (res.ok) {
      setBanner({ tone: 'success', text: `Control "${controlId}" deleted.` });
      if (selectedControlId === controlId) {
        setSelectedControlId(null);
        setControlDetail(null);
        setActiveTab('overview');
      }
      await Promise.all([loadOverview(), loadAllExceptions()]);
    } else {
      setBanner({ tone: 'error', text: `Delete failed: ${res.error.message}` });
    }
  };

  const handleSavedControl = async (saved: Control, isUpdate: boolean) => {
    setEditingControl(null);
    setBanner({
      tone: 'success',
      text: isUpdate
        ? `Control "${saved.name}" updated to v${saved.version}. Running live Recheck...`
        : `Control "${saved.name}" saved (v${saved.version}). Running initial live evaluation...`,
    });
    await loadOverview();
    setSelectedControlId(saved.id);
    setActiveTab('detail');
    await handleRunEvaluation(saved.id);
  };

  const handlePackChanged = async (deletedControlIds?: string[]) => {
    if (
      deletedControlIds &&
      selectedControlId &&
      deletedControlIds.includes(selectedControlId)
    ) {
      setSelectedControlId(null);
      setControlDetail(null);
    }
    await Promise.all([
      loadOverview(),
      loadAllExceptions(),
      loadLedger(selectedLedgerFilter || undefined),
      loadPackHealth(),
    ]);
  };

  const filteredControls = useMemo(
    () =>
      filterCoverageControls(
        controls,
        coverageFilter,
        coverageModeFilter,
        coverageSearch
      ),
    [controls, coverageFilter, coverageModeFilter, coverageSearch]
  );

  const staleCount = useMemo(
    () => controls.filter((c) => Boolean(c.staleMarker)).length,
    [controls]
  );
  const totalLedgerRecords = useMemo(
    () => ledgers.reduce((sum, l) => sum + l.recordCount, 0),
    [ledgers]
  );
  const selectedControlName = useMemo(
    () =>
      controlDetail?.control.name ||
      controls.find((c) => c.control.id === selectedControlId)?.control.name ||
      null,
    [controlDetail?.control.name, controls, selectedControlId]
  );

  const isGloballyBusy =
    loadingWorkspace ||
    refreshingOverview ||
    loadingDetail ||
    loadingLedger ||
    loadingExceptions ||
    loadingAudit ||
    Boolean(busyControlId) ||
    Boolean(
      activeJob && (activeJob.status === 'queued' || activeJob.status === 'running')
    );

  const navSections: {
    heading: string;
    items: {
      id: ActiveTab;
      label: string;
      icon: IconName;
      badge?: string | number;
      warnDot?: boolean;
      disabled?: boolean;
      subtitle?: string | null;
    }[];
  }[] = [
    {
      heading: 'Workspace',
      items: [
        {
          id: 'setup',
          label: 'Start & Setup',
          icon: 'compass',
          badge: packHealth?.installed ? 'Pack' : undefined,
        },
        {
          id: 'overview',
          label: 'Controls',
          icon: 'shield',
          badge: controls.length,
          warnDot: staleCount > 0,
        },
        {
          id: 'detail',
          label: 'Control Detail',
          icon: 'layers',
          disabled: !selectedControlId,
          subtitle: selectedControlName,
        },
      ],
    },
    {
      heading: 'Build & Ingest',
      items: [
        {
          id: 'create',
          label: editingControl
            ? `Edit Control (v${editingControl.version})`
            : 'Create Control',
          icon: 'plus',
        },
        {
          id: 'ledger',
          label: 'Evidence Ledger',
          icon: 'database',
          badge: totalLedgerRecords,
        },
        {
          id: 'connections',
          label: 'Connections',
          icon: 'plug',
        },
      ],
    },
    {
      heading: 'Governance',
      items: [
        {
          id: 'audit',
          label: 'Audit Trail',
          icon: 'activity',
          badge: auditEvents.length > 0 ? auditEvents.length : undefined,
        },
      ],
    },
  ];

  const pageHeadingMap: Record<ActiveTab, { title: string; desc: string }> = {
    setup: {
      title: 'Start & Workspace Setup',
      desc: 'Choose your path, load the declarative Sample Pack, or jump straight into live Jira controls.',
    },
    overview: {
      title: 'Security Controls & Coverage',
      desc: 'Deterministic readiness posture with separate Evidence Confidence, live stale alerts, and clickable drill-downs.',
    },
    detail: {
      title: selectedControlName || 'Control Detail Workspace',
      desc: 'Trace policy rules, inspect normalized evidence, triage findings, manage exceptions, and confirm repairs.',
    },
    create: {
      title: editingControl
        ? `Edit Control — ${editingControl.name}`
        : 'Control Studio (C1–C5 Builder)',
      desc: 'Author versioned, declarative controls with live Scope Preview and non-persisted Dry-Run.',
    },
    ledger: {
      title: 'User-Owned Evidence Ledger',
      desc: 'Import JSON/CSV pull requests & quarterly access reviews, or enter audited manual evidence.',
    },
    audit: {
      title: 'Tenant Audit Trail',
      desc: 'Append-only, monthly-partitioned log of every evaluation, triage decision, exception, and confirmed write.',
    },
    connections: {
      title: 'Connected Sources & Bitbucket Cloud',
      desc: 'Inspect Atlassian permissions and configure optional Live Bitbucket Cloud with 6-part capability diagnostics.',
    },
  };

  const activeMeta = pageHeadingMap[activeTab];

  // --------------------------------------------------------------------------
  // Render
  // --------------------------------------------------------------------------

  return (
    <div className="ct-shell">
      <style>{UI_PRIMITIVES_STYLES}</style>
      <style>{APP_STYLES}</style>

      {/* Global Top Indeterminate Progress Bar */}
      <TopLoadingBar active={isGloballyBusy} label="Syncing ControlTrace data" />

      {/* Interactive Guided Tour & Complete Control Trace Modal */}
      <GuidedTourModal
        open={tourOpen}
        initialView={tourInitialView}
        onClose={closeTour}
        onJumpToTab={(tab) => navigateTab(tab)}
      />

      {/* Mobile Sidebar Backdrop */}
      {mobileNavOpen && (
        <div
          className="ct-mobile-scrim"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Persistent Left Application Sidebar */}
      <aside
        className={`ct-sidebar ${mobileNavOpen ? 'ct-sidebar-open' : ''}`}
        aria-label="ControlTrace primary navigation"
      >
        <div className="ct-side-brand">
          <div className="ct-side-logo">
            <Icon name="shield" size={18} />
          </div>
          <div>
            <div className="ct-side-name">ControlTrace</div>
            <div className="ct-side-tag">Deterministic Assurance</div>
          </div>
        </div>

        {/* Always-Available Guided Tour & Complete Control Trace Launcher */}
        <button
          type="button"
          className="ct-side-tour-btn"
          onClick={() => openTour('trace')}
        >
          <span className="ct-side-tour-ico">
            <Icon name="sparkles" size={15} />
          </span>
          <span className="ct-side-tour-copy">
            <strong>Interactive Guide &amp; Trace</strong>
            <span>Lifecycle, states &amp; tour</span>
          </span>
          <Icon name="chevronRight" size={14} />
        </button>

        {/* Grouped Navigation Labels */}
        <nav className="ct-side-nav">
          {navSections.map((group) => (
            <div key={group.heading} className="ct-side-group">
              <div className="ct-side-group-label">{group.heading}</div>
              {group.items.map((item) => {
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={item.disabled}
                    className={`ct-side-item ${isActive ? 'ct-side-item-active' : ''}`}
                    onClick={() => navigateTab(item.id)}
                  >
                    <span className="ct-side-item-left">
                      <Icon name={item.icon} size={15} />
                      <span className="ct-side-item-text">
                        <span>{item.label}</span>
                        {item.subtitle && (
                          <span className="ct-side-item-sub" title={item.subtitle}>
                            {item.subtitle}
                          </span>
                        )}
                      </span>
                    </span>
                    <span className="ct-side-item-right">
                      {item.warnDot && (
                        <span
                          className="ct-side-warn-dot"
                          title={`${staleCount} control(s) stale`}
                        />
                      )}
                      {item.badge !== undefined && (
                        <span className="ct-side-badge">{item.badge}</span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        {/* Live Environment Status Card in Sidebar Footer */}
        <div className="ct-side-footer">
          <div className="ct-side-status-row">
            <span
              className={`ct-status-dot ${
                workspace?.jiraConnected ? 'ct-dot-live' : 'ct-dot-err'
              }`}
            />
            <span>
              {workspace
                ? workspace.jiraConnected
                  ? `Jira Live (${workspace.projects.length} proj)`
                  : 'Jira Restricted'
                : 'Connecting Jira...'}
            </span>
          </div>
          <div className="ct-side-status-row">
            <span
              className={`ct-status-dot ${
                workspace?.confluenceConnected ? 'ct-dot-live' : 'ct-dot-warn'
              }`}
            />
            <span>
              {workspace
                ? workspace.confluenceConnected
                  ? `Confluence (${workspace.confluenceSpaces.length} sp)`
                  : 'Confluence Off'
                : 'Checking Confluence...'}
            </span>
          </div>
          {workspace && (
            <div className="ct-side-user">
              Signed in as <strong>{workspace.actor.displayName}</strong>
              {workspace.extensionProjectKey ? ` · ${workspace.extensionProjectKey}` : ''}
            </div>
          )}
        </div>
      </aside>

      {/* Main Content Workspace */}
      <div className="ct-main-col">
        {/* Sleek Top Context Header */}
        <header className="ct-topbar">
          <div className="ct-topbar-left">
            <button
              type="button"
              className="ct-mobile-menu-btn"
              aria-label="Toggle navigation menu"
              onClick={() => setMobileNavOpen((prev) => !prev)}
            >
              <Icon name="menu" size={18} />
            </button>
            <div>
              <h1 className="ct-page-title">{activeMeta.title}</h1>
              <p className="ct-page-desc">{activeMeta.desc}</p>
            </div>
          </div>

          <div className="ct-topbar-actions">
            {isGloballyBusy && (
              <span className="ct-sync-pill" role="status">
                <Spinner size="xs" />
                <span>Syncing...</span>
              </span>
            )}
            <button
              type="button"
              className="ct-btn ct-btn-ghost-accent"
              onClick={() => openTour('trace')}
            >
              <Icon name="gitBranch" size={14} />
              <span>Control Trace</span>
            </button>
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              onClick={() => openTour('features')}
            >
              <Icon name="book" size={14} />
              <span>App Tour</span>
            </button>
          </div>
        </header>

        <main className="ct-canvas">
          {/* Mandatory Non-Certification Readiness Notice */}
          <div className="ct-disclaimer">
            <Icon name="shield" size={14} />
            <span>
              ControlTrace provides deterministic readiness evidence for human review. It is not
              a certification and does not guarantee compliance.
            </span>
          </div>

          {/* Jira Connection Error (Graceful Degradation) */}
          {workspace && !workspace.jiraConnected && workspace.jiraError && (
            <div className="ct-banner ct-banner-error">
              <div>
                <strong>Live Jira access unavailable:</strong> {workspace.jiraError}
              </div>
            </div>
          )}

          {/* Action Feedback Banner */}
          {banner && (
            <div className={`ct-banner ct-banner-${banner.tone}`}>
              <div className="ct-banner-left">
                <Icon
                  name={
                    banner.tone === 'success'
                      ? 'check'
                      : banner.tone === 'error'
                        ? 'alert'
                        : banner.tone === 'warning'
                          ? 'clock'
                          : 'zap'
                  }
                  size={15}
                />
                <span>{banner.text}</span>
              </div>
              <button
                type="button"
                className="ct-btn-link"
                onClick={() => setBanner(null)}
              >
                Dismiss
              </button>
            </div>
          )}

          {/* Active Async Job Progress Bar */}
          {activeJob && (activeJob.status === 'queued' || activeJob.status === 'running') && (
            <div className="ct-job-bar">
              <div className="ct-banner-left">
                <Spinner size="sm" />
                <div>
                  <strong>Evaluation in progress</strong> ({activeJob.pagesRead} page(s) read,{' '}
                  {activeJob.recordsCollected} record(s) collected)
                </div>
              </div>
              <button
                type="button"
                className="ct-btn ct-btn-secondary ct-btn-xs"
                disabled={activeJob.cancelRequested}
                onClick={() => void handleCancelJob(activeJob.jobId)}
              >
                {activeJob.cancelRequested ? 'Cancelling...' : 'Cancel Run'}
              </button>
            </div>
          )}

          {/* Failed Resumable Job Prompt */}
          {activeJob && activeJob.status === 'failed' && activeJob.recordsCollected > 0 && (
            <div className="ct-job-bar ct-job-bar-warn">
              <div>
                <strong>Previous run paused after page {activeJob.pagesRead}:</strong>{' '}
                {activeJob.error ?? 'Transient error'}
              </div>
              <button
                type="button"
                className="ct-btn ct-btn-primary ct-btn-xs"
                onClick={() => void handleResumeJob(activeJob.jobId)}
              >
                Resume From Cursor
              </button>
            </div>
          )}

          {/* TAB 0: START & SAMPLE PACK SETUP */}
          {activeTab === 'setup' && (
            <SetupTab
              workspace={workspace}
              controlsCount={controls.length}
              packHealth={packHealth}
              onRefreshPackHealth={loadPackHealth}
              onPackChanged={handlePackChanged}
              onOpenControl={(id) => void openControl(id)}
              onNavigateTab={(tab, mode) => {
                if (tab === 'create') {
                  setEditingControl(null);
                  if (mode) setCreateInitialMode(mode);
                }
                if (tab === 'ledger') {
                  void loadLedger(selectedLedgerFilter || undefined);
                }
                setActiveTab(tab);
              }}
              onBanner={setBanner}
            />
          )}

          {/* TAB 1: OVERVIEW COVERAGE DASHBOARD (F17) */}
          {activeTab === 'overview' && (
            <section className="ct-section">
              {loadingWorkspace ? (
                <>
                  <SkeletonCards count={6} />
                  <SkeletonTable rows={4} />
                </>
              ) : (
                <>
                  <CoverageDashboard
                    controls={controls}
                    exceptions={allExceptions}
                    loadingExceptions={loadingExceptions}
                    activeFilter={coverageFilter}
                    modeFilter={coverageModeFilter}
                    searchQuery={coverageSearch}
                    onFilterChange={setCoverageFilter}
                    onModeFilterChange={setCoverageModeFilter}
                    onSearchQueryChange={setCoverageSearch}
                    onOpenControl={(id) => void openControl(id)}
                    onRefreshExceptions={() => void loadAllExceptions()}
                  />

                  <div className="ct-card">
                    <div className="ct-card-head">
                      <div>
                        <h2>
                          Monitored Security Controls ({filteredControls.length}
                          {filteredControls.length !== controls.length
                            ? ` of ${controls.length}`
                            : ''}
                          )
                        </h2>
                        <p className="ct-small ct-muted ct-mt-4">
                          Click any control to open its interactive Control Detail Workspace and
                          live lifecycle trace.
                        </p>
                      </div>
                      <div className="ct-btn-row">
                        <button
                          type="button"
                          className="ct-btn ct-btn-secondary"
                          disabled={refreshingOverview}
                          onClick={() =>
                            void Promise.all([loadOverview(), loadAllExceptions()])
                          }
                        >
                          {refreshingOverview ? (
                            <Spinner size="xs" />
                          ) : (
                            <Icon name="refresh" size={14} />
                          )}
                          <span>{refreshingOverview ? 'Refreshing...' : 'Refresh'}</span>
                        </button>
                        <button
                          type="button"
                          className="ct-btn ct-btn-primary"
                          onClick={() => {
                            setEditingControl(null);
                            setCreateInitialMode('jira');
                            setActiveTab('create');
                          }}
                        >
                          <Icon name="plus" size={14} />
                          <span>New Control</span>
                        </button>
                      </div>
                    </div>

                    {controls.length === 0 ? (
                      <div className="ct-empty">
                        <h3>No controls configured yet</h3>
                        <p className="ct-muted">
                          Create your first live Jira control using real projects, issue types,
                          and declarative rules — preview the exact scope before saving, or load
                          the 1-click Sample Pack.
                        </p>
                        <div className="ct-btn-row" style={{ justifyContent: 'center' }}>
                          <button
                            type="button"
                            className="ct-btn ct-btn-primary"
                            onClick={() => navigateTab('setup')}
                          >
                            Load 1-Click Sample Pack
                          </button>
                          <button
                            type="button"
                            className="ct-btn ct-btn-secondary"
                            onClick={() => {
                              setEditingControl(null);
                              setCreateInitialMode('jira');
                              setActiveTab('create');
                            }}
                          >
                            Create Your First Control
                          </button>
                          <button
                            type="button"
                            className="ct-btn ct-btn-ghost-accent"
                            onClick={() => openTour('trace')}
                          >
                            <Icon name="sparkles" size={14} />
                            <span>Walk Through Control Trace</span>
                          </button>
                        </div>
                      </div>
                    ) : filteredControls.length === 0 ? (
                      <div className="ct-empty">
                        <h3>No controls match the active filter</h3>
                        <p className="ct-muted">
                          Try clearing the dashboard filter, mode chip, or search text above.
                        </p>
                        <button
                          type="button"
                          className="ct-btn ct-btn-secondary"
                          onClick={() => {
                            setCoverageFilter('all');
                            setCoverageModeFilter('all');
                            setCoverageSearch('');
                          }}
                        >
                          Clear All Filters
                        </button>
                      </div>
                    ) : (
                      <div className="ct-control-list">
                        {filteredControls.map((item) => {
                          const ev = item.latestEvaluation;
                          const isBusy = busyControlId === item.control.id;
                          const accentClass = ev
                            ? `ct-accent-${ev.state}`
                            : 'ct-accent-idle';

                          return (
                            <div
                              key={item.control.id}
                              className={`ct-control-row ${accentClass}`}
                            >
                              <div className="ct-control-main">
                                <div className="ct-control-title-row">
                                  <button
                                    type="button"
                                    className="ct-control-name-btn"
                                    onClick={() => void openControl(item.control.id)}
                                  >
                                    {item.control.name}
                                  </button>
                                  <span className="ct-version-tag">
                                    v{item.control.version}
                                  </span>
                                  {item.control.scheduledDriftEnabled && (
                                    <span className="ct-pill ct-pill-pass">
                                      <Icon name="clock" size={11} />
                                      <span>Hourly Drift</span>
                                    </span>
                                  )}
                                  {item.staleMarker && (
                                    <span
                                      className="ct-pill ct-pill-warn"
                                      title={item.staleMarker.reason}
                                    >
                                      Evidence changed — Recheck (
                                      {item.staleMarker.triggeredByIssueKey ?? 'updated'})
                                    </span>
                                  )}
                                </div>
                                <p className="ct-muted ct-small ct-mt-4">
                                  {item.control.statement}
                                </p>

                                <div className="ct-badge-row">
                                  {ev ? (
                                    <>
                                      <span className={`ct-pill ct-state-${ev.state}`}>
                                        {STATE_LABELS[ev.state]}
                                      </span>
                                      <span className={`ct-pill ct-conf-${ev.confidence}`}>
                                        {CONFIDENCE_LABELS[ev.confidence]}
                                      </span>
                                      <span className={`ct-pill ct-sev-${ev.priority}`}>
                                        Priority: {ev.priority}
                                      </span>
                                      <span className="ct-meta-inline">
                                        Evaluated {formatDateTime(ev.evaluatedAt)}
                                      </span>
                                    </>
                                  ) : (
                                    <span className="ct-pill ct-pill-neutral">
                                      Not evaluated yet
                                    </span>
                                  )}
                                </div>

                                {ev && (
                                  <div className="ct-control-meter">
                                    <OutcomeMeter
                                      passed={ev.counts.passed}
                                      failed={ev.counts.failed}
                                      unknown={ev.counts.unknown}
                                      notApplicable={ev.counts.notApplicable}
                                    />
                                  </div>
                                )}
                              </div>

                              <div className="ct-btn-row">
                                <button
                                  type="button"
                                  className="ct-btn ct-btn-secondary"
                                  onClick={() => void openControl(item.control.id)}
                                >
                                  <Icon name="eye" size={14} />
                                  <span>Inspect</span>
                                </button>
                                <button
                                  type="button"
                                  className="ct-btn ct-btn-primary"
                                  disabled={isBusy}
                                  onClick={() => void handleRunEvaluation(item.control.id)}
                                >
                                  {isBusy ? (
                                    <Spinner size="xs" light />
                                  ) : (
                                    <Icon name="play" size={13} />
                                  )}
                                  <span>{isBusy ? 'Running...' : ev ? 'Recheck' : 'Run'}</span>
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}
            </section>
          )}

          {/* TAB 2: CONTROL DETAIL */}
          {activeTab === 'detail' && (
            <ControlDetailTab
              workspace={workspace}
              controlDetail={controlDetail}
              loadingDetail={loadingDetail}
              viewingEvaluationId={viewingEvaluationId}
              busyControlId={busyControlId}
              onRunEvaluation={handleRunEvaluation}
              onReloadDetail={loadControlDetail}
              onEditControl={(ctrl) => {
                setEditingControl(ctrl);
                setActiveTab('create');
              }}
              onDeleteControl={handleDeleteControl}
              onRefreshExceptions={loadAllExceptions}
              onBanner={setBanner}
            />
          )}

          {/* TAB 3: CREATE / EDIT CONTROL BUILDER */}
          {activeTab === 'create' && (
            <ControlBuilderTab
              workspace={workspace}
              editingControl={editingControl}
              initialMode={createInitialMode}
              onBanner={setBanner}
              onSaved={handleSavedControl}
              onCancelEdit={() => {
                setEditingControl(null);
                setActiveTab(selectedControlId ? 'detail' : 'overview');
              }}
            />
          )}

          {/* TAB 4: EVIDENCE LEDGER */}
          {activeTab === 'ledger' && (
            <LedgerTab
              workspace={workspace}
              ledgers={ledgers}
              ledgerRecords={ledgerRecords}
              selectedLedgerFilter={selectedLedgerFilter}
              loadingLedger={loadingLedger}
              onSelectLedgerFilter={setSelectedLedgerFilter}
              onReloadLedger={loadLedger}
              onBanner={setBanner}
            />
          )}

          {/* TAB 5: AUDIT TRAIL */}
          {activeTab === 'audit' && (
            <AuditTab
              controls={controls}
              auditEvents={auditEvents}
              auditControlFilter={auditControlFilter}
              onChangeControlFilter={setAuditControlFilter}
              onReloadAudit={loadAudit}
              onBanner={setBanner}
            />
          )}

          {/* TAB 6: CONNECTIONS & LIVE BITBUCKET CLOUD (F22) */}
          {activeTab === 'connections' && (
            <ConnectionsTab workspace={workspace} onBanner={setBanner} />
          )}
        </main>
      </div>
    </div>
  );
}

// ============================================================================
// 3. Modern Scoped Design System (Sidebar Layout + Interactive Motion)
// ============================================================================

const APP_STYLES = `
  .ct-shell {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, "Helvetica Neue", sans-serif;
    color: #172B4D;
    background: #F4F6FA;
    min-height: 100vh;
    display: grid;
    grid-template-columns: 248px minmax(0, 1fr);
    box-sizing: border-box;
  }
  .ct-shell *, .ct-shell *::before, .ct-shell *::after {
    box-sizing: border-box;
  }

  /* Left Dark-Slate Navigation Sidebar */
  .ct-sidebar {
    background: linear-gradient(180deg, #0D1B36 0%, #102347 100%);
    color: #E3ECF8;
    padding: 18px 12px 16px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    position: sticky;
    top: 0;
    height: 100vh;
    overflow-y: auto;
    border-right: 1px solid rgba(255, 255, 255, 0.08);
    z-index: 40;
  }
  .ct-side-brand {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 6px;
  }
  .ct-side-logo {
    width: 36px;
    height: 36px;
    border-radius: 10px;
    background: linear-gradient(135deg, #2684FF 0%, #5E4DB2 100%);
    color: #FFFFFF;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-shadow: 0 4px 12px rgba(38, 132, 255, 0.35);
    flex-shrink: 0;
  }
  .ct-side-name {
    font-size: 16px;
    font-weight: 800;
    letter-spacing: -0.01em;
    color: #FFFFFF;
  }
  .ct-side-tag {
    font-size: 11px;
    color: #9FB4D6;
  }

  .ct-side-tour-btn {
    border: 1px solid rgba(133, 184, 255, 0.35);
    background: linear-gradient(135deg, rgba(38, 132, 255, 0.24) 0%, rgba(110, 93, 198, 0.28) 100%);
    color: #FFFFFF;
    border-radius: 11px;
    padding: 10px 10px;
    display: flex;
    align-items: center;
    gap: 9px;
    cursor: pointer;
    text-align: left;
    font-family: inherit;
    transition: transform 0.14s ease, border-color 0.14s ease, background 0.14s ease;
  }
  .ct-side-tour-btn:hover {
    transform: translateY(-1px);
    border-color: rgba(133, 184, 255, 0.72);
    background: linear-gradient(135deg, rgba(38, 132, 255, 0.34) 0%, rgba(110, 93, 198, 0.38) 100%);
  }
  .ct-side-tour-ico {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.14);
    color: #85B8FF;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .ct-side-tour-copy {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .ct-side-tour-copy strong { font-size: 12px; color: #FFFFFF; }
  .ct-side-tour-copy span { font-size: 10.5px; color: #B9CCE8; }

  .ct-side-nav {
    display: flex;
    flex-direction: column;
    gap: 14px;
    flex: 1;
  }
  .ct-side-group {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .ct-side-group-label {
    font-size: 10px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: #7E96BD;
    padding: 0 10px 4px;
  }
  .ct-side-item {
    border: none;
    background: transparent;
    color: #C7D6ED;
    border-radius: 9px;
    padding: 9px 10px;
    font-size: 13px;
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    cursor: pointer;
    font-family: inherit;
    text-align: left;
    transition: background 0.14s ease, color 0.14s ease;
  }
  .ct-side-item:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.08);
    color: #FFFFFF;
  }
  .ct-side-item:disabled {
    opacity: 0.36;
    cursor: not-allowed;
  }
  .ct-side-item-active {
    background: #0C66E4 !important;
    color: #FFFFFF !important;
    box-shadow: 0 4px 12px rgba(12, 102, 228, 0.35);
  }
  .ct-side-item-left {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
    flex: 1;
  }
  .ct-side-item-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .ct-side-item-sub {
    font-size: 10.5px;
    font-weight: 500;
    color: rgba(255, 255, 255, 0.72);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 148px;
  }
  .ct-side-item-right {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .ct-side-badge {
    font-size: 10.5px;
    font-weight: 700;
    padding: 1px 7px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.13);
    color: #E3ECF8;
  }
  .ct-side-item-active .ct-side-badge {
    background: rgba(255, 255, 255, 0.24);
    color: #FFFFFF;
  }
  .ct-side-warn-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #F5CD47;
    box-shadow: 0 0 0 3px rgba(245, 205, 71, 0.25);
  }

  .ct-side-footer {
    border-top: 1px solid rgba(255, 255, 255, 0.1);
    padding: 10px 8px 2px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 11.5px;
    color: #B4C6E3;
  }
  .ct-side-status-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .ct-status-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .ct-dot-live { background: #22A06B; box-shadow: 0 0 0 3px rgba(34, 160, 107, 0.25); }
  .ct-dot-warn { background: #F5CD47; }
  .ct-dot-err { background: #F87168; }
  .ct-side-user {
    margin-top: 2px;
    font-size: 11px;
    color: #8CA3C7;
    line-height: 1.35;
  }
  .ct-side-user strong { color: #E3ECF8; }

  /* Main Workspace Column */
  .ct-main-col {
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .ct-topbar {
    position: sticky;
    top: 0;
    z-index: 25;
    background: rgba(255, 255, 255, 0.92);
    backdrop-filter: blur(8px);
    border-bottom: 1px solid #E3E7ED;
    padding: 14px 24px;
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
  }
  .ct-topbar-left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }
  .ct-mobile-menu-btn {
    display: none;
    border: 1px solid #DCDFE4;
    background: #FFFFFF;
    color: #172B4D;
    width: 34px;
    height: 34px;
    border-radius: 8px;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .ct-page-title {
    margin: 0;
    font-size: 18px;
    font-weight: 800;
    color: #091E42;
    line-height: 1.2;
  }
  .ct-page-desc {
    margin: 2px 0 0;
    font-size: 12px;
    color: #626F86;
  }
  .ct-topbar-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .ct-sync-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 5px 11px;
    border-radius: 999px;
    background: #E9F2FF;
    color: #0055CC;
    font-size: 12px;
    font-weight: 700;
  }

  .ct-canvas {
    padding: 18px 24px 44px;
    max-width: 1380px;
    width: 100%;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .ct-mobile-scrim {
    display: none;
  }
  @media (max-width: 920px) {
    .ct-shell {
      grid-template-columns: 1fr;
    }
    .ct-mobile-menu-btn {
      display: inline-flex;
    }
    .ct-sidebar {
      position: fixed;
      left: 0;
      top: 0;
      bottom: 0;
      width: 260px;
      transform: translateX(-104%);
      transition: transform 0.2s ease;
    }
    .ct-sidebar-open {
      transform: translateX(0);
    }
    .ct-mobile-scrim {
      display: block;
      position: fixed;
      inset: 0;
      background: rgba(9, 30, 66, 0.45);
      z-index: 35;
    }
    .ct-topbar, .ct-canvas {
      padding-left: 14px;
      padding-right: 14px;
    }
  }

  /* Shared Modern Surfaces, Banners & Buttons */
  .ct-disclaimer {
    display: flex;
    align-items: center;
    gap: 8px;
    background: linear-gradient(90deg, #EDF4FF 0%, #F4F0FF 100%);
    border: 1px solid #CFE0FF;
    color: #0747A6;
    border-radius: 10px;
    padding: 9px 14px;
    font-size: 12px;
    font-weight: 500;
  }
  .ct-banner {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 11px 14px;
    border-radius: 10px;
    font-size: 13px;
  }
  .ct-banner-left {
    display: flex;
    align-items: center;
    gap: 9px;
  }
  .ct-banner-info { background: #E9F2FF; border: 1px solid #85B8FF; color: #0055CC; }
  .ct-banner-success { background: #DCFFF1; border: 1px solid #7EE2B8; color: #216E4E; }
  .ct-banner-warning { background: #FFF7D6; border: 1px solid #F5CD47; color: #7F5F01; }
  .ct-banner-error { background: #FFECEB; border: 1px solid #FD9891; color: #AE2E24; }

  .ct-job-bar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 11px 14px;
    border-radius: 10px;
    background: #FFFFFF;
    border: 1px solid #0C66E4;
    box-shadow: 0 2px 10px rgba(12, 102, 228, 0.08);
    font-size: 13px;
  }
  .ct-job-bar-warn { border-color: #E56910; background: #FFF3EB; }

  .ct-section { display: flex; flex-direction: column; gap: 16px; }
  .ct-kpi-label {
    font-size: 10.5px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #626F86;
  }

  .ct-card {
    background: #FFFFFF;
    border: 1px solid #E1E6EE;
    border-radius: 14px;
    padding: 18px 20px;
    box-shadow: 0 2px 10px rgba(9, 30, 66, 0.035);
  }
  .ct-card h2 { margin: 0; font-size: 16.5px; color: #091E42; }
  .ct-card h3 { margin: 0 0 6px; font-size: 15px; color: #091E42; }
  .ct-card-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    margin-bottom: 14px;
  }

  .ct-control-list { display: flex; flex-direction: column; gap: 12px; }
  .ct-control-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 14px;
    padding: 15px 16px;
    border: 1px solid #E3E7ED;
    border-left: 4px solid #C1C7D0;
    border-radius: 12px;
    background: #FFFFFF;
    transition: transform 0.14s ease, box-shadow 0.14s ease, border-color 0.14s ease;
  }
  .ct-control-row:hover {
    transform: translateY(-1px);
    box-shadow: 0 6px 18px rgba(9, 30, 66, 0.06);
  }
  .ct-accent-ready_for_review { border-left-color: #1F845A; }
  .ct-accent-degraded { border-left-color: #C9372C; }
  .ct-accent-at_risk { border-left-color: #CF9F02; }
  .ct-accent-insufficient_evidence { border-left-color: #D97706; }
  .ct-accent-blocked { border-left-color: #6E5DC6; }
  .ct-accent-idle { border-left-color: #B3BAC5; }

  .ct-control-main { flex: 1 1 340px; min-width: 0; }
  .ct-control-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .ct-control-name-btn {
    background: none;
    border: none;
    padding: 0;
    font-size: 15.5px;
    font-weight: 700;
    color: #091E42;
    cursor: pointer;
    text-align: left;
    font-family: inherit;
  }
  .ct-control-name-btn:hover { color: #0C66E4; text-decoration: underline; }
  .ct-control-meter {
    margin-top: 10px;
    max-width: 440px;
  }
  .ct-version-tag {
    font-size: 11px;
    font-weight: 700;
    background: #EFF2F7;
    color: #44546F;
    padding: 2px 7px;
    border-radius: 6px;
  }

  .ct-badge-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
  }
  .ct-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 10px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    white-space: nowrap;
  }
  .ct-pill-neutral { background: #F1F2F4; color: #44546F; }
  .ct-pill-pass, .ct-state-ready_for_review, .ct-conf-high { background: #DCFFF1; color: #216E4E; }
  .ct-pill-warn, .ct-state-at_risk, .ct-conf-moderate, .ct-sev-medium { background: #FFF7D6; color: #7F5F01; }
  .ct-pill-fail, .ct-state-degraded, .ct-sev-critical { background: #FFECEB; color: #AE2E24; }
  .ct-state-blocked, .ct-conf-unknown { background: #F3F0FF; color: #5E4DB2; }
  .ct-state-insufficient_evidence, .ct-conf-low { background: #FFF3EB; color: #A54800; }
  .ct-sev-high { background: #FFE2BD; color: #974F0C; }
  .ct-sev-low { background: #E9F2FF; color: #0055CC; }

  .ct-detail-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 12px;
  }
  .ct-path-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
    gap: 14px;
  }
  .ct-path-card {
    background: linear-gradient(180deg, #FFFFFF 0%, #F8FAFD 100%);
    border: 1px solid #DCE3EE;
    border-radius: 12px;
    padding: 16px;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    transition: transform 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
  }
  .ct-path-card:hover {
    transform: translateY(-2px);
    border-color: #85B8FF;
    box-shadow: 0 6px 18px rgba(12, 102, 228, 0.08);
  }
  .ct-path-card h3 { margin: 4px 0 0; font-size: 15px; }
  .ct-subbox {
    background: #F7F9FC;
    border: 1px solid #E5EAF2;
    border-radius: 10px;
    padding: 13px 14px;
  }

  .ct-btn-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .ct-btn {
    border: 1px solid transparent;
    border-radius: 8px;
    padding: 8px 13px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: inherit;
    transition: background 0.14s ease, border-color 0.14s ease, transform 0.12s ease;
  }
  .ct-btn:active:not(:disabled) { transform: scale(0.985); }
  .ct-btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .ct-btn-primary {
    background: #0C66E4;
    color: #FFFFFF;
    box-shadow: 0 2px 6px rgba(12, 102, 228, 0.22);
  }
  .ct-btn-primary:hover:not(:disabled) { background: #0055CC; }
  .ct-btn-secondary {
    background: #FFFFFF;
    border-color: #D5DCE6;
    color: #172B4D;
  }
  .ct-btn-secondary:hover:not(:disabled) { background: #F1F4F8; border-color: #BCC6D4; }
  .ct-btn-ghost-accent {
    background: #EEF5FF;
    border-color: #BCD6FF;
    color: #0055CC;
  }
  .ct-btn-ghost-accent:hover:not(:disabled) { background: #E1EEFF; }
  .ct-btn-danger { background: #CA3521; color: #FFFFFF; }
  .ct-btn-danger:hover:not(:disabled) { background: #AE2E24; }
  .ct-btn-xs { padding: 5px 10px; font-size: 12px; border-radius: 7px; }
  .ct-btn-link {
    background: none;
    border: none;
    padding: 0;
    color: #0C66E4;
    font-weight: 600;
    font-size: 12px;
    cursor: pointer;
    text-decoration: underline;
    font-family: inherit;
  }

  .ct-inline-panel {
    background: #F7F9FC;
    border: 1px solid #C6D2E3;
    border-radius: 10px;
    padding: 14px 16px;
  }
  .ct-plan-box {
    border: 1px solid #85B8FF;
    background: linear-gradient(180deg, #FFFFFF 0%, #F9FBFF 100%);
  }
  .ct-plan-action {
    padding: 11px 13px;
    border: 1px solid #DCE3EE;
    border-radius: 9px;
    background: #FFFFFF;
  }
  .ct-exc-active, .ct-exc-approved { background: #DCFFF1; color: #216E4E; }
  .ct-exc-requested { background: #E9F2FF; color: #0055CC; }
  .ct-exc-expiring_soon { background: #FFF7D6; color: #7F5F01; }
  .ct-exc-expired, .ct-exc-rejected { background: #FFECEB; color: #AE2E24; }
  .ct-exc-closed { background: #F1F2F4; color: #44546F; }

  .ct-form-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
    gap: 12px;
  }
  .ct-field {
    display: flex;
    flex-direction: column;
    gap: 5px;
    font-size: 12px;
    font-weight: 600;
    color: #44546F;
  }
  .ct-field-full { grid-column: 1 / -1; }
  .ct-field input, .ct-field select, .ct-field textarea {
    font-family: inherit;
    font-size: 13px;
    padding: 8px 11px;
    border: 1px solid #C6D0DE;
    border-radius: 8px;
    background: #FFFFFF;
    color: #172B4D;
    transition: border-color 0.14s ease, box-shadow 0.14s ease;
  }
  .ct-field input:focus, .ct-field select:focus, .ct-field textarea:focus {
    outline: none;
    border-color: #0C66E4;
    box-shadow: 0 0 0 3px rgba(12, 102, 228, 0.14);
  }
  .ct-chip-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; }
  .ct-check-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    border-radius: 8px;
    background: #F1F4F8;
    font-size: 12px;
    cursor: pointer;
  }
  .ct-ledger-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 8px;
    border-radius: 8px;
    background: #F7F9FC;
    border: 1px solid #DCE3EE;
  }
  .ct-rule-list { display: flex; flex-direction: column; gap: 8px; }
  .ct-rule-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border: 1px solid #E5EAF2;
    border-radius: 9px;
    background: #FAFCFF;
    cursor: pointer;
  }
  .ct-rule-info { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; font-size: 13px; }
  .ct-check-inline {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: #44546F;
    cursor: pointer;
  }

  .ct-table-wrap { overflow-x: auto; }
  .ct-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  .ct-table th {
    text-align: left;
    padding: 9px 10px;
    border-bottom: 2px solid #E1E6EE;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #626F86;
  }
  .ct-table td {
    padding: 11px 10px;
    border-bottom: 1px solid #EEF1F6;
    vertical-align: top;
  }
  .ct-table tbody tr:hover td {
    background: #FAFBFD;
  }

  .ct-pre {
    background: #101A2B;
    color: #E6EDF7;
    padding: 13px 14px;
    border-radius: 9px;
    font-size: 12px;
    overflow-x: auto;
    white-space: pre-wrap;
    margin: 6px 0 0;
  }
  .ct-pre-scroll { max-height: 340px; overflow-y: auto; }
  .ct-empty { text-align: center; padding: 32px 18px; }
  .ct-list { margin: 4px 0 0; padding-left: 18px; }
  .ct-muted { color: #626F86; }
  .ct-small { font-size: 12px; }
  .ct-bold { font-weight: 600; }
  .ct-block { display: block; margin-bottom: 4px; }
  .ct-meta-inline { font-size: 12px; color: #626F86; }
  .ct-text-pass { color: #216E4E; }
  .ct-text-fail { color: #AE2E24; }
  .ct-text-warn { color: #974F0C; }
  .ct-mt-4 { margin-top: 4px; }
  .ct-mt-8 { margin-top: 8px; }
  .ct-mt-12 { margin-top: 12px; }
  .ct-mt-16 { margin-top: 16px; }
`;

export default App;