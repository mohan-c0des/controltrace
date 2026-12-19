/**
 * ControlTrace v3 — Live Jira Project Page & Issue Panel Router (WP14C-5)
 *
 * Clean, modular entry router connecting `@forge/bridge` to all ControlTrace
 * Custom UI surfaces:
 * - `jira:issuePanel` (`controltrace-issue-panel`): renders `<IssuePanel />` (`F16`).
 * - `jira:projectPage` (`controltrace-project-page`): renders `<ProjectPageApp />`
 *   orchestrating `SetupTab`, `CoverageDashboard`, `ControlDetailTab`,
 *   `ControlBuilderTab`, `LedgerTab`, and `AuditTab`.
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

// ============================================================================
// 1. Context-Aware Forge Surface Router (`jira:issuePanel`, `confluence:contentBylineItem`, `jira:projectPage`)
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
          padding: 16,
          fontSize: 13,
          color: '#626F86',
        }}
      >
        Loading ControlTrace...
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
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [busyControlId, setBusyControlId] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<JobRecord | null>(null);
  const [banner, setBanner] = useState<BannerMessage | null>(null);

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

  const [packHealth, setPackHealth] = useState<PackHealthReport | null>(null);

  // --------------------------------------------------------------------------
  // Loaders
  // --------------------------------------------------------------------------

  const loadOverview = useCallback(async (): Promise<ControlOverviewItem[]> => {
    const res = await callResolver<ControlOverviewItem[]>('listControls');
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
    const payload: Record<string, unknown> = { limit: 100 };
    if (controlId) payload.controlId = controlId;
    const res = await callResolver<AuditEvent[]>('listAuditEvents', payload);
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

  const openControl = async (controlId: string) => {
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

  // --------------------------------------------------------------------------
  // Render
  // --------------------------------------------------------------------------

  return (
    <div className="ct-root">
      <style>{APP_STYLES}</style>

      {/* Top Header */}
      <header className="ct-header">
        <div>
          <div className="ct-brand-row">
            <span className="ct-logo">CT</span>
            <div>
              <h1 className="ct-title">ControlTrace</h1>
              <p className="ct-subtitle">
                Deterministic security control readiness &amp; evidence verification inside Jira
              </p>
            </div>
          </div>
        </div>

        <div className="ct-header-meta">
          {workspace ? (
            <>
              <span
                className={`ct-pill ${workspace.jiraConnected ? 'ct-pill-pass' : 'ct-pill-fail'}`}
              >
                {workspace.jiraConnected ? 'Live Jira Connected' : 'Jira Restricted'}
              </span>
              <span
                className={`ct-pill ${
                  workspace.confluenceConnected ? 'ct-pill-pass' : 'ct-pill-warn'
                }`}
                title={workspace.confluenceError || 'Confluence Cloud REST v2 ready'}
              >
                {workspace.confluenceConnected
                  ? `Confluence Connected (${workspace.confluenceSpaces.length} space${
                      workspace.confluenceSpaces.length === 1 ? '' : 's'
                    })`
                  : 'Confluence Unavailable'}
              </span>
              <span className="ct-pill ct-pill-neutral">
                User: {workspace.actor.displayName}
              </span>
              {workspace.extensionProjectKey && (
                <span className="ct-pill ct-pill-neutral">
                  Project: {workspace.extensionProjectKey}
                </span>
              )}
            </>
          ) : (
            <span className="ct-pill ct-pill-neutral">Connecting to Jira...</span>
          )}
        </div>
      </header>

      {/* Mandatory Non-Certification Readiness Notice */}
      <div className="ct-disclaimer">
        ControlTrace provides deterministic readiness evidence for human review. It is not a
        certification and does not guarantee compliance.
      </div>

      {/* Jira Connection Error (Graceful Degradation) */}
      {workspace && !workspace.jiraConnected && workspace.jiraError && (
        <div className="ct-banner ct-banner-error">
          <strong>Live Jira access unavailable:</strong> {workspace.jiraError}
        </div>
      )}

      {/* Action Feedback Banner */}
      {banner && (
        <div className={`ct-banner ct-banner-${banner.tone}`}>
          <span>{banner.text}</span>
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
          <div>
            <strong>Evaluation in progress</strong> ({activeJob.pagesRead} page(s) read,{' '}
            {activeJob.recordsCollected} record(s) collected)
          </div>
          <button
            type="button"
            className="ct-btn ct-btn-secondary"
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
            className="ct-btn ct-btn-primary"
            onClick={() => void handleResumeJob(activeJob.jobId)}
          >
            Resume From Cursor
          </button>
        </div>
      )}

      {/* Navigation Tabs */}
      <nav className="ct-tabs" aria-label="ControlTrace sections">
        <button
          type="button"
          className={`ct-tab ${activeTab === 'setup' ? 'ct-tab-active' : ''}`}
          onClick={() => {
            setActiveTab('setup');
            void loadPackHealth();
          }}
        >
          Start &amp; Setup
        </button>
        <button
          type="button"
          className={`ct-tab ${activeTab === 'overview' ? 'ct-tab-active' : ''}`}
          onClick={() => {
            setActiveTab('overview');
            void Promise.all([loadOverview(), loadAllExceptions()]);
          }}
        >
          Controls ({controls.length})
        </button>
        <button
          type="button"
          className={`ct-tab ${activeTab === 'detail' ? 'ct-tab-active' : ''}`}
          disabled={!selectedControlId}
          onClick={() => setActiveTab('detail')}
        >
          Control Detail
        </button>
        <button
          type="button"
          className={`ct-tab ${activeTab === 'create' ? 'ct-tab-active' : ''}`}
          onClick={() => {
            setActiveTab('create');
          }}
        >
          {editingControl
            ? `Edit Control (v${editingControl.version})`
            : '+ Create Control'}
        </button>
        <button
          type="button"
          className={`ct-tab ${activeTab === 'ledger' ? 'ct-tab-active' : ''}`}
          onClick={() => {
            setActiveTab('ledger');
            void loadLedger(selectedLedgerFilter || undefined);
          }}
        >
          Evidence Ledger ({ledgers.reduce((sum, l) => sum + l.recordCount, 0)})
        </button>
        <button
          type="button"
          className={`ct-tab ${activeTab === 'audit' ? 'ct-tab-active' : ''}`}
          onClick={() => {
            setActiveTab('audit');
            void loadAudit(auditControlFilter || undefined);
          }}
        >
          Audit Trail
        </button>
        <button
          type="button"
          className={`ct-tab ${activeTab === 'connections' ? 'ct-tab-active' : ''}`}
          onClick={() => setActiveTab('connections')}
        >
          Connections
        </button>
      </nav>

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
              <h2>
                Monitored Security Controls ({filteredControls.length}
                {filteredControls.length !== controls.length
                  ? ` of ${controls.length}`
                  : ''}
                )
              </h2>
              <div className="ct-btn-row">
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary"
                  onClick={() => void Promise.all([loadOverview(), loadAllExceptions()])}
                >
                  Refresh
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
                  + New Control
                </button>
              </div>
            </div>

            {loadingWorkspace ? (
              <p className="ct-muted">Loading Jira workspace and controls...</p>
            ) : controls.length === 0 ? (
              <div className="ct-empty">
                <h3>No controls configured yet</h3>
                <p className="ct-muted">
                  Create your first live Jira control using real projects, issue types, and
                  declarative rules — preview the exact scope before saving, or load the 1-click
                  Sample Pack.
                </p>
                <div className="ct-btn-row" style={{ justifyContent: 'center' }}>
                  <button
                    type="button"
                    className="ct-btn ct-btn-primary"
                    onClick={() => setActiveTab('setup')}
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
                  return (
                    <div key={item.control.id} className="ct-control-row">
                      <div className="ct-control-main">
                        <div className="ct-control-title-row">
                          <button
                            type="button"
                            className="ct-control-name-btn"
                            onClick={() => void openControl(item.control.id)}
                          >
                            {item.control.name}
                          </button>
                          <span className="ct-version-tag">v{item.control.version}</span>
                          {item.control.scheduledDriftEnabled && (
                            <span className="ct-pill ct-pill-pass">Hourly Drift</span>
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
                        <p className="ct-muted ct-small">{item.control.statement}</p>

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
                                {ev.counts.passed} pass · {ev.counts.failed} fail ·{' '}
                                {ev.counts.unknown} unknown · Evaluated{' '}
                                {formatDateTime(ev.evaluatedAt)}
                              </span>
                            </>
                          ) : (
                            <span className="ct-pill ct-pill-neutral">Not evaluated yet</span>
                          )}
                        </div>
                      </div>

                      <div className="ct-btn-row">
                        <button
                          type="button"
                          className="ct-btn ct-btn-secondary"
                          onClick={() => void openControl(item.control.id)}
                        >
                          Inspect
                        </button>
                        <button
                          type="button"
                          className="ct-btn ct-btn-primary"
                          disabled={isBusy}
                          onClick={() => void handleRunEvaluation(item.control.id)}
                        >
                          {isBusy ? 'Running...' : ev ? 'Recheck' : 'Run'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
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
    </div>
  );
}

// ============================================================================
// 3. Scoped Atlassian-Inspired Styles (Zero External CSS Dependencies)
// ============================================================================

const APP_STYLES = `
  .ct-root {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, "Helvetica Neue", sans-serif;
    color: #172B4D;
    background: #F7F8F9;
    min-height: 100vh;
    padding: 20px 24px 40px;
    box-sizing: border-box;
  }
  .ct-header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    margin-bottom: 12px;
  }
  .ct-brand-row {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .ct-logo {
    width: 36px;
    height: 36px;
    border-radius: 8px;
    background: #0C66E4;
    color: #FFFFFF;
    font-weight: 700;
    font-size: 14px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .ct-title {
    margin: 0;
    font-size: 20px;
    line-height: 1.2;
  }
  .ct-subtitle {
    margin: 2px 0 0;
    font-size: 12px;
    color: #44546F;
  }
  .ct-header-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .ct-disclaimer {
    background: #E9F2FF;
    border: 1px solid #CCE0FF;
    color: #0055CC;
    border-radius: 6px;
    padding: 8px 12px;
    font-size: 12px;
    margin-bottom: 12px;
  }
  .ct-banner {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 10px 14px;
    border-radius: 6px;
    font-size: 13px;
    margin-bottom: 12px;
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
    padding: 10px 14px;
    border-radius: 6px;
    background: #FFFFFF;
    border: 1px solid #0C66E4;
    margin-bottom: 12px;
    font-size: 13px;
  }
  .ct-job-bar-warn { border-color: #E56910; background: #FFF3EB; }

  .ct-tabs {
    display: flex;
    gap: 4px;
    border-bottom: 2px solid #DFE1E6;
    margin-bottom: 16px;
    overflow-x: auto;
  }
  .ct-tab {
    background: transparent;
    border: none;
    padding: 10px 16px;
    font-size: 14px;
    font-weight: 600;
    color: #44546F;
    cursor: pointer;
    border-bottom: 2px solid transparent;
    margin-bottom: -2px;
    white-space: nowrap;
  }
  .ct-tab:disabled { opacity: 0.45; cursor: not-allowed; }
  .ct-tab-active {
    color: #0C66E4;
    border-bottom-color: #0C66E4;
  }

  .ct-section { display: flex; flex-direction: column; gap: 16px; }
  .ct-kpi-label {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #626F86;
  }

  .ct-card {
    background: #FFFFFF;
    border: 1px solid #DCDFE4;
    border-radius: 8px;
    padding: 18px 20px;
  }
  .ct-card h2 { margin: 0; font-size: 17px; }
  .ct-card h3 { margin: 0 0 8px; font-size: 15px; }
  .ct-card-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    margin-bottom: 14px;
  }

  .ct-control-list { display: flex; flex-direction: column; gap: 10px; }
  .ct-control-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 14px;
    border: 1px solid #EBECF0;
    border-radius: 8px;
    background: #FAFBFC;
  }
  .ct-control-main { flex: 1 1 320px; min-width: 0; }
  .ct-control-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .ct-control-name-btn {
    background: none;
    border: none;
    padding: 0;
    font-size: 15px;
    font-weight: 700;
    color: #0C66E4;
    cursor: pointer;
    text-align: left;
  }
  .ct-control-name-btn:hover { text-decoration: underline; }
  .ct-version-tag {
    font-size: 11px;
    font-weight: 700;
    background: #EBECF0;
    color: #44546F;
    padding: 2px 6px;
    border-radius: 4px;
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
    padding: 3px 9px;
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
    grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
    gap: 12px;
  }
  .ct-path-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 12px;
  }
  .ct-path-card {
    background: #FAFBFC;
    border: 1px solid #DFE1E6;
    border-radius: 8px;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
  }
  .ct-path-card h3 {
    margin: 4px 0 0;
    font-size: 15px;
  }
  .ct-subbox {
    background: #F7F8F9;
    border: 1px solid #EBECF0;
    border-radius: 6px;
    padding: 12px;
  }

  .ct-btn-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .ct-btn {
    border: none;
    border-radius: 6px;
    padding: 8px 14px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }
  .ct-btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .ct-btn-primary { background: #0C66E4; color: #FFFFFF; }
  .ct-btn-primary:hover:not(:disabled) { background: #0055CC; }
  .ct-btn-secondary { background: #EBECF0; color: #172B4D; }
  .ct-btn-secondary:hover:not(:disabled) { background: #DCDFE4; }
  .ct-btn-danger { background: #CA3521; color: #FFFFFF; }
  .ct-btn-xs { padding: 5px 10px; font-size: 12px; }
  .ct-btn-link {
    background: none;
    border: none;
    padding: 0;
    color: #0C66E4;
    font-weight: 600;
    font-size: 12px;
    cursor: pointer;
    text-decoration: underline;
  }

  .ct-inline-panel {
    background: #F7F8F9;
    border: 1px solid #C1C7D0;
    border-radius: 6px;
    padding: 12px 14px;
  }
  .ct-plan-box {
    border: 1px solid #85B8FF;
    background: #FCFDFF;
  }
  .ct-plan-action {
    padding: 10px 12px;
    border: 1px solid #DFE1E6;
    border-radius: 6px;
    background: #FFFFFF;
  }
  .ct-exc-active, .ct-exc-approved { background: #DCFFF1; color: #216E4E; }
  .ct-exc-requested { background: #E9F2FF; color: #0055CC; }
  .ct-exc-expiring_soon { background: #FFF7D6; color: #7F5F01; }
  .ct-exc-expired, .ct-exc-rejected { background: #FFECEB; color: #AE2E24; }
  .ct-exc-closed { background: #F1F2F4; color: #44546F; }

  .ct-form-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 12px;
  }
  .ct-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
    font-weight: 600;
    color: #44546F;
  }
  .ct-field-full { grid-column: 1 / -1; }
  .ct-field input, .ct-field select, .ct-field textarea {
    font-family: inherit;
    font-size: 13px;
    padding: 8px 10px;
    border: 1px solid #C1C7D0;
    border-radius: 6px;
    background: #FFFFFF;
    color: #172B4D;
  }
  .ct-chip-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; }
  .ct-check-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    border-radius: 6px;
    background: #F1F2F4;
    font-size: 12px;
    cursor: pointer;
  }
  .ct-ledger-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 8px;
    border-radius: 6px;
    background: #F7F8F9;
    border: 1px solid #DFE1E6;
  }
  .ct-rule-list { display: flex; flex-direction: column; gap: 8px; }
  .ct-rule-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border: 1px solid #EBECF0;
    border-radius: 6px;
    background: #FAFBFC;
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
    padding: 8px 10px;
    border-bottom: 2px solid #DFE1E6;
    font-size: 11px;
    text-transform: uppercase;
    color: #626F86;
  }
  .ct-table td {
    padding: 10px;
    border-bottom: 1px solid #EBECF0;
    vertical-align: top;
  }

  .ct-pre {
    background: #1D2125;
    color: #E6EDF3;
    padding: 12px;
    border-radius: 6px;
    font-size: 12px;
    overflow-x: auto;
    white-space: pre-wrap;
    margin: 6px 0 0;
  }
  .ct-pre-scroll { max-height: 320px; overflow-y: auto; }
  .ct-empty { text-align: center; padding: 28px 16px; }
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