/**
 * ControlTrace v3 — Control Detail Tab (WP15D-4)
 *
 * Self-contained Control Detail workspace combining:
 * - Historical Snapshot (F10), Stale-Evidence (F18), and Truncation (F04) banners
 * - Separate State, Evidence Confidence, and Priority cards + Plain-Language Rules
 * - Scheduled Drift Monitor badge (F21)
 * - Scope Mapping, Evidence Quality & Expandable Rule Checklist (`RuleChecklist`)
 * - Before/After Recheck Diff (F10) & Rovo/MCP Contract Parity Inspector
 * - Two-Step Confirmed Remediation Studio (F08) with `CREATE_ISSUES` permission guard (F15)
 * - Confluence Evidence Report + Offline Markdown / Printable Fallback (F09)
 * - Findings Table with Inline Triage (F07), Bulk Triage by Rule (WP27) & Evidence Drawer (F06)
 * - Control Exceptions Lifecycle (F13) & Evaluation History (F10)
 */

import React, { useEffect, useMemo, useState } from 'react';
import { EvidenceDrawer } from './EvidenceDrawer';
import { RuleChecklist } from './RuleChecklist';
import {
  CONFIDENCE_LABELS,
  EXCEPTION_STATUS_LABELS,
  STATE_LABELS,
  TRIAGE_LABELS,
  callResolver,
  defaultFutureDate,
  formatDateTime,
  openExternalUrl,
  openPrintableMarkdown,
  triggerFileDownload,
  type BannerMessage,
  type ConfirmRepairPlanData,
  type Control,
  type ControlDetailData,
  type DraftRepairPlanData,
  type EvidenceRecord,
  type ExceptionRecord,
  type Finding,
  type MarkdownEvidenceReport,
  type PublishedConfluencePageResult,
  type TriageDecision,
  type TriageDecisionKind,
  type WorkspaceContextData,
} from './types';

export interface ControlDetailTabProps {
  workspace: WorkspaceContextData | null;
  controlDetail: ControlDetailData | null;
  loadingDetail: boolean;
  viewingEvaluationId: string | null;
  busyControlId: string | null;
  onRunEvaluation: (controlId: string) => Promise<void>;
  onReloadDetail: (controlId: string, evaluationId?: string) => Promise<void>;
  onEditControl: (control: Control) => void;
  onDeleteControl: (controlId: string) => Promise<void>;
  onRefreshExceptions: () => Promise<void>;
  onBanner: (banner: BannerMessage) => void;
}

export function ControlDetailTab({
  workspace,
  controlDetail,
  loadingDetail,
  viewingEvaluationId,
  busyControlId,
  onRunEvaluation,
  onReloadDetail,
  onEditControl,
  onDeleteControl,
  onRefreshExceptions,
  onBanner,
}: ControlDetailTabProps): React.ReactElement {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [inspectedRecordId, setInspectedRecordId] = useState<string | null>(null);
  const [markdownReport, setMarkdownReport] = useState<MarkdownEvidenceReport | null>(null);
  const [exportingMarkdown, setExportingMarkdown] = useState(false);

  // Rovo / MCP contract parity preview
  const [toolParityJson, setToolParityJson] = useState<string | null>(null);
  const [loadingToolParity, setLoadingToolParity] = useState(false);

  // Inline Finding Triage (F07)
  const [triageTargetKey, setTriageTargetKey] = useState<string | null>(null);
  const [triageDecision, setTriageDecision] = useState<TriageDecisionKind>('confirm');
  const [triageReason, setTriageReason] = useState('');
  const [triageExpiresAt, setTriageExpiresAt] = useState(() => defaultFutureDate(14));
  const [triageOwner, setTriageOwner] = useState('');
  const [triageBusy, setTriageBusy] = useState(false);

  // Bulk Finding Triage by Rule (WP15B / WP27)
  const [showBulkTriage, setShowBulkTriage] = useState(false);
  const [bulkRuleId, setBulkRuleId] = useState('');
  const [bulkDecision, setBulkDecision] = useState<TriageDecisionKind>('confirm');
  const [bulkReason, setBulkReason] = useState('');
  const [bulkExpiresAt, setBulkExpiresAt] = useState(() => defaultFutureDate(14));
  const [bulkOwner, setBulkOwner] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);

  // Exception Lifecycle (F13)
  const [showExceptionForm, setShowExceptionForm] = useState(false);
  const [exRecordIds, setExRecordIds] = useState('');
  const [exRepository, setExRepository] = useState('');
  const [exOwner, setExOwner] = useState('');
  const [exExpiresAt, setExExpiresAt] = useState(() => defaultFutureDate(14));
  const [exReason, setExReason] = useState('');
  const [exCompensating, setExCompensating] = useState('');
  const [exBusyId, setExBusyId] = useState<string | null>(null);

  // Two-Step Confirmed Remediation Studio (F08)
  const [showRepairStudio, setShowRepairStudio] = useState(false);
  const [repairProjectKey, setRepairProjectKey] = useState('');
  const [repairSpaceKey, setRepairSpaceKey] = useState('');
  const [repairDueDate, setRepairDueDate] = useState(() => defaultFutureDate(14));
  const [repairIncludeConfluence, setRepairIncludeConfluence] = useState(false);
  const [draftPlan, setDraftPlan] = useState<DraftRepairPlanData | null>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [confirmationNote, setConfirmationNote] = useState('');
  const [confirmResult, setConfirmResult] = useState<ConfirmRepairPlanData | null>(null);
  const [repairBusy, setRepairBusy] = useState<'draft' | 'confirm' | null>(null);

  // Confluence Evidence Report Publisher (F09)
  const [publishSpaceKey, setPublishSpaceKey] = useState('');
  const [publishNote, setPublishNote] = useState('');
  const [publishingConfluence, setPublishingConfluence] = useState(false);

  // Reset transient drawers/panels when switching to another control
  const activeControlId = controlDetail?.control.id ?? null;
  useEffect(() => {
    setConfirmDeleteId(null);
    setInspectedRecordId(null);
    setMarkdownReport(null);
    setToolParityJson(null);
    setTriageTargetKey(null);
    setShowBulkTriage(false);
    setBulkRuleId('');
    setShowExceptionForm(false);
    setShowRepairStudio(false);
    setDraftPlan(null);
    setConfirmResult(null);
    setConfirmChecked(false);
  }, [activeControlId]);

  // Keep default target Jira project / Confluence space synced with loaded control
  useEffect(() => {
    if (!controlDetail) return;
    const defaultProj =
      controlDetail.control.scope.jira?.projects[0] ||
      workspace?.extensionProjectKey ||
      workspace?.projects[0]?.key ||
      '';
    setRepairProjectKey((prev) => prev || defaultProj);

    const defaultSpace =
      controlDetail.evidencePageLink?.spaceKey ||
      controlDetail.control.scope.confluence?.spaceKeys[0] ||
      workspace?.confluenceSpaces[0]?.key ||
      '';
    setPublishSpaceKey(defaultSpace);
    setRepairSpaceKey((prev) => prev || defaultSpace);
  }, [controlDetail, workspace]);

  // Resolve record object for Evidence Inspection Drawer (F06)
  const inspectedRecord = useMemo<EvidenceRecord | null>(() => {
    if (!inspectedRecordId || !controlDetail) return null;
    const target = inspectedRecordId.toUpperCase();
    const matched = controlDetail.evidence.find((ev) => ev.id.toUpperCase() === target);
    if (matched) return matched;

    const finding = controlDetail.latestEvaluation?.findings.find(
      (f) => f.recordId.toUpperCase() === target
    );
    const firstRef = finding?.refs[0];
    return {
      id: inspectedRecordId,
      kind: inspectedRecordId.startsWith('jira:')
        ? 'jira_issue'
        : inspectedRecordId.startsWith('confluence:')
          ? 'confluence_page'
          : 'change',
      summary: finding?.title ?? inspectedRecordId,
      provenance: {
        mode: 'live',
        system: firstRef?.system ?? 'jira',
        sourceId: firstRef?.sourceId ?? inspectedRecordId,
        sourceUrl: firstRef?.url,
        capturedAt: controlDetail.latestEvaluation?.evaluatedAt ?? new Date().toISOString(),
      },
    };
  }, [controlDetail, inspectedRecordId]);

  const distinctFindingRules = useMemo(() => {
    const map = new Map<string, { ruleId: string; ruleType: string; count: number }>();
    for (const f of controlDetail?.latestEvaluation?.findings ?? []) {
      const existing = map.get(f.ruleId);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(f.ruleId, { ruleId: f.ruleId, ruleType: f.ruleType, count: 1 });
      }
    }
    return Array.from(map.values());
  }, [controlDetail?.latestEvaluation?.findings]);

  // --------------------------------------------------------------------------
  // Action Handlers
  // --------------------------------------------------------------------------

  const handleVerifyToolParity = async (controlId: string) => {
    setLoadingToolParity(true);
    const res = await callResolver<unknown>('invokeReadOnlyTool', {
      tool: 'check_control_status',
      input: { controlId },
    });
    setLoadingToolParity(false);
    if (res.ok) {
      setToolParityJson(JSON.stringify(res.data, null, 2));
    } else {
      onBanner({ tone: 'error', text: `Tool check failed: ${res.error.message}` });
    }
  };

  const handleExportMarkdownReport = async (mode: 'download' | 'preview' | 'print') => {
    if (!controlDetail || !controlDetail.latestEvaluation) return;
    setExportingMarkdown(true);
    const res = await callResolver<MarkdownEvidenceReport>(
      'exportMarkdownEvidenceReport',
      {
        controlId: controlDetail.control.id,
        evaluationId: controlDetail.latestEvaluation.id,
      }
    );
    setExportingMarkdown(false);

    if (!res.ok) {
      onBanner({ tone: 'error', text: `Markdown export failed: ${res.error.message}` });
      return;
    }

    setMarkdownReport(res.data);

    if (mode === 'download') {
      const downloaded = triggerFileDownload(
        res.data.filename,
        res.data.markdown,
        'text/markdown;charset=utf-8'
      );
      onBanner({
        tone: 'success',
        text: downloaded
          ? `Downloaded Markdown evidence report (${res.data.filename}).`
          : `Generated Markdown evidence report (${res.data.filename}) below.`,
      });
    } else if (mode === 'print') {
      openPrintableMarkdown(res.data);
    }
  };

  const handleCopyMarkdown = async () => {
    if (!markdownReport) return;
    try {
      await navigator.clipboard.writeText(markdownReport.markdown);
      onBanner({
        tone: 'success',
        text: `Copied ${markdownReport.filename} to clipboard.`,
      });
    } catch {
      onBanner({
        tone: 'warning',
        text: 'Clipboard access blocked in iframe — select the Markdown preview text below to copy.',
      });
    }
  };

  const openTriageEditor = (finding: Finding, existing?: TriageDecision) => {
    setTriageTargetKey(finding.key);
    setTriageDecision(existing?.decision ?? 'confirm');
    setTriageReason(existing?.reason ?? '');
    setTriageExpiresAt(existing?.expiresAt ?? defaultFutureDate(14));
    setTriageOwner(existing?.owner ?? workspace?.actor.displayName ?? '');
  };

  const handleSaveTriage = async (andRecheck: boolean) => {
    if (!controlDetail || !triageTargetKey) return;
    setTriageBusy(true);
    const payload: Record<string, unknown> = {
      controlId: controlDetail.control.id,
      findingKey: triageTargetKey,
      decision: triageDecision,
      evaluationId: controlDetail.latestEvaluation?.id,
    };
    if (triageReason.trim()) payload.reason = triageReason.trim();
    if (triageDecision === 'accept_risk' && triageExpiresAt.trim()) {
      payload.expiresAt = triageExpiresAt.trim();
    }
    if (triageOwner.trim()) payload.owner = triageOwner.trim();

    const res = await callResolver<TriageDecision>('triageFinding', payload);
    setTriageBusy(false);

    if (!res.ok) {
      onBanner({ tone: 'error', text: `Triage failed: ${res.error.message}` });
      return;
    }

    setTriageTargetKey(null);
    if (andRecheck) {
      onBanner({
        tone: 'info',
        text: `Triage decision "${TRIAGE_LABELS[res.data.decision]}" saved. Running live Recheck...`,
      });
      await onRunEvaluation(controlDetail.control.id);
    } else {
      onBanner({
        tone: 'success',
        text: `Triage decision "${TRIAGE_LABELS[res.data.decision]}" saved. Click Run Live Recheck to apply it to the control state.`,
      });
      await onReloadDetail(controlDetail.control.id, viewingEvaluationId ?? undefined);
    }
  };

  const handleClearTriage = async (findingKey: string) => {
    if (!controlDetail) return;
    setTriageBusy(true);
    const res = await callResolver<{ cleared: boolean }>('clearFindingTriage', {
      controlId: controlDetail.control.id,
      findingKey,
    });
    setTriageBusy(false);
    if (!res.ok) {
      onBanner({ tone: 'error', text: `Could not clear triage: ${res.error.message}` });
      return;
    }
    onBanner({
      tone: 'success',
      text: 'Triage decision cleared. Run Live Recheck to re-evaluate the finding.',
    });
    await onReloadDetail(controlDetail.control.id, viewingEvaluationId ?? undefined);
  };

  const handleBulkTriage = async (andRecheck: boolean) => {
    if (!controlDetail || !controlDetail.latestEvaluation) return;
    setBulkBusy(true);
    const payload: Record<string, unknown> = {
      controlId: controlDetail.control.id,
      decision: bulkDecision,
      evaluationId: controlDetail.latestEvaluation.id,
    };
    if (bulkRuleId.trim()) payload.ruleId = bulkRuleId.trim();
    if (bulkReason.trim()) payload.reason = bulkReason.trim();
    if (bulkDecision === 'accept_risk' && bulkExpiresAt.trim()) {
      payload.expiresAt = bulkExpiresAt.trim();
    }
    if (bulkOwner.trim()) payload.owner = bulkOwner.trim();

    const res = await callResolver<{
      controlId: string;
      totalTargeted: number;
      succeededCount: number;
      failed: { findingKey: string; error: string }[];
    }>('bulkTriageFindings', payload);
    setBulkBusy(false);

    if (!res.ok) {
      onBanner({ tone: 'error', text: `Bulk triage failed: ${res.error.message}` });
      return;
    }

    setShowBulkTriage(false);
    const failNote =
      res.data.failed.length > 0
        ? ` (${res.data.failed.length} failed: ${res.data.failed[0]?.error ?? 'validation error'})`
        : '';

    if (andRecheck && res.data.succeededCount > 0) {
      onBanner({
        tone: res.data.failed.length > 0 ? 'warning' : 'info',
        text: `Bulk-triaged ${res.data.succeededCount} of ${res.data.totalTargeted} finding(s)${failNote}. Running live Recheck...`,
      });
      await onRunEvaluation(controlDetail.control.id);
    } else {
      onBanner({
        tone: res.data.failed.length > 0 ? 'warning' : 'success',
        text: `Bulk-triaged ${res.data.succeededCount} of ${res.data.totalTargeted} finding(s)${failNote}. Click Run Live Recheck to apply.`,
      });
      await onReloadDetail(controlDetail.control.id, viewingEvaluationId ?? undefined);
    }
  };

  const openExceptionFormPrefilled = () => {
    if (!controlDetail) return;
    const failingRecordIds = Array.from(
      new Set(
        (controlDetail.latestEvaluation?.findings ?? [])
          .filter(
            (f) => !f.excepted && f.status !== 'false_positive' && f.status !== 'resolved'
          )
          .map((f) => (f.recordId.startsWith('jira:') ? f.recordId.slice(5) : f.recordId))
      )
    );
    setExRecordIds(failingRecordIds.join(', '));
    setExRepository('');
    setExOwner(workspace?.actor.displayName || controlDetail.control.owner || '');
    setExExpiresAt(defaultFutureDate(14));
    setExReason('');
    setExCompensating('');
    setShowExceptionForm(true);
  };

  const handleCreateException = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!controlDetail) return;

    const recordIds = exRecordIds
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    setExBusyId('create');
    const res = await callResolver<ExceptionRecord>('createException', {
      controlId: controlDetail.control.id,
      scope: {
        repository: exRepository.trim() || undefined,
        recordIds: recordIds.length > 0 ? recordIds : undefined,
      },
      reason: exReason.trim(),
      owner: exOwner.trim(),
      expiresAt: exExpiresAt.trim(),
      compensatingControl: exCompensating.trim() || undefined,
    });
    setExBusyId(null);

    if (!res.ok) {
      onBanner({
        tone: 'error',
        text: `Exception request rejected: ${res.error.message}`,
      });
      return;
    }

    setShowExceptionForm(false);
    onBanner({
      tone: 'success',
      text: `Exception ${res.data.id} requested (expires ${res.data.expiresAt}). Approval by a distinct approver is required before it overlays failures.`,
    });
    await Promise.all([
      onReloadDetail(controlDetail.control.id, viewingEvaluationId ?? undefined),
      onRefreshExceptions(),
    ]);
  };

  const handleExceptionAction = async (
    action: 'approve' | 'reject' | 'close',
    exceptionId: string
  ) => {
    if (!controlDetail) return;
    setExBusyId(exceptionId);
    const resolverName =
      action === 'approve'
        ? 'approveException'
        : action === 'reject'
          ? 'rejectException'
          : 'closeException';
    const payload =
      action === 'approve'
        ? { exceptionId, note: 'Approved via ControlTrace UI' }
        : {
            exceptionId,
            reason: `${action === 'reject' ? 'Rejected' : 'Closed'} via ControlTrace UI`,
          };

    const res = await callResolver<ExceptionRecord>(resolverName, payload);
    setExBusyId(null);

    if (!res.ok) {
      onBanner({
        tone: 'error',
        text: `Exception ${action} blocked: ${res.error.message}`,
      });
      return;
    }

    onBanner({
      tone: 'success',
      text: `Exception ${res.data.id} is now "${EXCEPTION_STATUS_LABELS[res.data.status]}". Click Run Live Recheck to update control assurance state.`,
    });
    await Promise.all([
      onReloadDetail(controlDetail.control.id, viewingEvaluationId ?? undefined),
      onRefreshExceptions(),
    ]);
  };

  const handleDraftRepairPlan = async () => {
    if (!controlDetail) return;
    setRepairBusy('draft');
    setConfirmResult(null);
    setConfirmChecked(false);

    const payload: Record<string, unknown> = {
      controlId: controlDetail.control.id,
      evaluationId: controlDetail.latestEvaluation?.id,
      includeConfluenceEvidencePage: repairIncludeConfluence,
    };
    if (repairProjectKey.trim()) {
      payload.targetProjectKey = repairProjectKey.trim().toUpperCase();
    }
    if (repairIncludeConfluence && repairSpaceKey.trim()) {
      payload.targetSpaceKey = repairSpaceKey.trim();
    }
    if (repairDueDate.trim()) {
      payload.dueDate = repairDueDate.trim();
    }

    const res = await callResolver<DraftRepairPlanData>('draftRepairPlan', payload);
    setRepairBusy(null);

    if (!res.ok) {
      onBanner({ tone: 'error', text: `Draft repair plan failed: ${res.error.message}` });
      return;
    }

    setDraftPlan(res.data);
    onBanner({
      tone: 'info',
      text: `Draft plan ${res.data.planId} generated (${res.data.actions.length} planned action(s)). No external writes have been made yet.`,
    });
  };

  const handleConfirmRepairPlan = async () => {
    if (!draftPlan || !confirmChecked) return;
    setRepairBusy('confirm');

    const res = await callResolver<ConfirmRepairPlanData>('confirmRepairPlan', {
      planId: draftPlan.planId,
      confirmed: true,
      confirmationNote: confirmationNote.trim() || undefined,
    });
    setRepairBusy(null);

    if (!res.ok) {
      onBanner({
        tone: 'error',
        text: `Remediation execution failed: ${res.error.message}`,
      });
      return;
    }

    setConfirmResult(res.data);
    onBanner({
      tone:
        res.data.overallStatus === 'completed'
          ? 'success'
          : res.data.overallStatus === 'partial_failure'
            ? 'warning'
            : 'error',
      text: `Repair plan ${res.data.planId} ${res.data.overallStatus}: ${res.data.completedCount} succeeded, ${res.data.failedCount} failed (authorized by ${res.data.authorizedBy}).`,
    });
    if (controlDetail) {
      await onReloadDetail(controlDetail.control.id, viewingEvaluationId ?? undefined);
    }
  };

  const handlePublishConfluenceEvidence = async () => {
    if (!controlDetail || !controlDetail.latestEvaluation) return;
    setPublishingConfluence(true);
    const payload: Record<string, unknown> = {
      controlId: controlDetail.control.id,
      evaluationId: controlDetail.latestEvaluation.id,
    };
    if (publishSpaceKey.trim()) payload.spaceKey = publishSpaceKey.trim();
    if (publishNote.trim()) payload.note = publishNote.trim();

    const res = await callResolver<PublishedConfluencePageResult>(
      'publishConfluenceEvidence',
      payload
    );
    setPublishingConfluence(false);

    if (!res.ok) {
      onBanner({
        tone: 'error',
        text: `Confluence publish failed: ${res.error.message}. Use Download Markdown or Printable View below as an offline fallback.`,
      });
      return;
    }

    setPublishNote('');
    const actionLabel =
      res.data.action === 'created'
        ? 'Created Confluence evidence report'
        : res.data.action === 'updated'
          ? 'Updated Confluence evidence report'
          : 'Already published for this evaluation (idempotent reuse)';
    onBanner({
      tone: 'success',
      text: `${actionLabel}: "${res.data.link.title}" (v${res.data.link.versionNumber}, space ${res.data.link.spaceKey}).`,
    });
    await onReloadDetail(controlDetail.control.id, viewingEvaluationId ?? undefined);
  };

  if (loadingDetail || !controlDetail) {
    return (
      <section className="ct-section">
        <div className="ct-card">
          <p className="ct-muted">Loading control details...</p>
        </div>
      </section>
    );
  }

  const missingJiraCreatePermission =
    Boolean(draftPlan?.actions.some((a) => a.actionType === 'jira_issue')) &&
    workspace?.permissions?.CREATE_ISSUES === false;

  return (
    <section className="ct-section">
      {/* Slide-Over Evidence Inspection Drawer (F06) */}
      <EvidenceDrawer
        record={inspectedRecord}
        checks={controlDetail.latestEvaluation?.checks ?? []}
        findings={controlDetail.latestEvaluation?.findings ?? []}
        triage={controlDetail.triage ?? {}}
        onClose={() => setInspectedRecordId(null)}
        onSelectFindingForTriage={(finding) =>
          openTriageEditor(finding, controlDetail.triage?.[finding.key])
        }
      />

      {/* Historical Snapshot Banner (F10) */}
      {viewingEvaluationId && controlDetail.latestEvaluation && (
        <div className="ct-banner ct-banner-info">
          <span>
            <strong>Viewing Historical Evaluation:</strong>{' '}
            <code>{controlDetail.latestEvaluation.id}</code> (evaluated{' '}
            {formatDateTime(controlDetail.latestEvaluation.evaluatedAt)}). Recheck evaluates
            current evidence and never rewrites history.
          </span>
          <button
            type="button"
            className="ct-btn ct-btn-secondary ct-btn-xs"
            onClick={() => void onReloadDetail(controlDetail.control.id)}
          >
            Return to Latest
          </button>
        </div>
      )}

      {/* Stale-Evidence Banner (F18) */}
      {controlDetail.staleMarker && !viewingEvaluationId && (
        <div className="ct-banner ct-banner-warning">
          <div>
            <strong>Evidence changed since last evaluation. Recheck.</strong>{' '}
            {controlDetail.staleMarker.reason}{' '}
            <span className="ct-small">
              ({formatDateTime(controlDetail.staleMarker.markedAt)})
            </span>
          </div>
          <button
            type="button"
            className="ct-btn ct-btn-primary ct-btn-xs"
            disabled={busyControlId === controlDetail.control.id}
            onClick={() => void onRunEvaluation(controlDetail.control.id)}
          >
            {busyControlId === controlDetail.control.id ? 'Rechecking...' : 'Recheck Now'}
          </button>
        </div>
      )}

      {/* Truncation Banner (F04 / Section 14.4) */}
      {controlDetail.latestEvaluation?.scopeSummary.truncated && (
        <div className="ct-banner ct-banner-error">
          <div>
            <strong>Truncated Population:</strong> Evaluated{' '}
            {controlDetail.latestEvaluation.scopeSummary.evaluated} of{' '}
            {controlDetail.latestEvaluation.scopeSummary.matched} matching records. This control
            cannot be Ready for review until the full scope is evaluated.
          </div>
          <button
            type="button"
            className="ct-btn ct-btn-secondary ct-btn-xs"
            onClick={() => onEditControl(controlDetail.control)}
          >
            Narrow Scope
          </button>
        </div>
      )}

      {/* Control Header Card */}
      <div className="ct-card">
        <div className="ct-card-head">
          <div>
            <div className="ct-control-title-row">
              <h2>{controlDetail.control.name}</h2>
              <span className="ct-version-tag">v{controlDetail.control.version}</span>
              {controlDetail.control.scheduledDriftEnabled && (
                <span className="ct-pill ct-pill-pass">
                  Hourly Drift Monitor
                  {controlDetail.control.driftTrackingIssueKey
                    ? ` · ${controlDetail.control.driftTrackingIssueKey}`
                    : ''}
                </span>
              )}
            </div>
            <p className="ct-muted">{controlDetail.control.statement}</p>
          </div>
          <div className="ct-btn-row">
            <button
              type="button"
              className="ct-btn ct-btn-primary"
              disabled={busyControlId === controlDetail.control.id}
              onClick={() => void onRunEvaluation(controlDetail.control.id)}
            >
              {busyControlId === controlDetail.control.id
                ? 'Evaluating...'
                : 'Run Live Recheck'}
            </button>
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              onClick={() => onEditControl(controlDetail.control)}
            >
              Edit Control
            </button>
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              disabled={!controlDetail.latestEvaluation}
              onClick={() => setShowRepairStudio((prev) => !prev)}
            >
              {showRepairStudio ? 'Hide Repair Plan' : 'Draft Repair Plan'}
            </button>
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              disabled={loadingToolParity || !controlDetail.latestEvaluation}
              onClick={() => void handleVerifyToolParity(controlDetail.control.id)}
            >
              {loadingToolParity ? 'Checking...' : 'Verify MCP/Rovo Output'}
            </button>
            {confirmDeleteId === controlDetail.control.id ? (
              <>
                <button
                  type="button"
                  className="ct-btn ct-btn-danger"
                  onClick={() => {
                    setConfirmDeleteId(null);
                    void onDeleteControl(controlDetail.control.id);
                  }}
                >
                  Confirm Delete
                </button>
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary"
                  onClick={() => setConfirmDeleteId(null)}
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                className="ct-btn ct-btn-secondary"
                onClick={() => setConfirmDeleteId(controlDetail.control.id)}
              >
                Delete
              </button>
            )}
          </div>
        </div>

        {/* State, Confidence & Priority Breakdown */}
        {controlDetail.latestEvaluation ? (
          <div className="ct-detail-grid">
            <div className="ct-subbox">
              <span className="ct-kpi-label">Control State</span>
              <div className="ct-mt-4">
                <span className={`ct-pill ct-state-${controlDetail.latestEvaluation.state}`}>
                  {STATE_LABELS[controlDetail.latestEvaluation.state]}
                </span>
              </div>
              <p className="ct-small ct-muted ct-mt-8">
                Pass: <strong>{controlDetail.latestEvaluation.counts.passed}</strong> · Fail:{' '}
                <strong>{controlDetail.latestEvaluation.counts.failed}</strong> · Unknown:{' '}
                <strong>{controlDetail.latestEvaluation.counts.unknown}</strong> · N/A:{' '}
                <strong>{controlDetail.latestEvaluation.counts.notApplicable}</strong>
              </p>
            </div>

            <div className="ct-subbox">
              <span className="ct-kpi-label">Evidence Confidence (Separate)</span>
              <div className="ct-mt-4">
                <span
                  className={`ct-pill ct-conf-${controlDetail.latestEvaluation.confidence}`}
                >
                  {CONFIDENCE_LABELS[controlDetail.latestEvaluation.confidence]}
                </span>
              </div>
              <ul className="ct-list ct-small ct-mt-8">
                {controlDetail.latestEvaluation.confidenceReasons.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            </div>

            <div className="ct-subbox">
              <span className="ct-kpi-label">Priority &amp; Scope Accounting</span>
              <div className="ct-mt-4">
                <span className={`ct-pill ct-sev-${controlDetail.latestEvaluation.priority}`}>
                  Priority: {controlDetail.latestEvaluation.priority}
                </span>
              </div>
              <p className="ct-small ct-muted ct-mt-8">
                Matched: {controlDetail.latestEvaluation.scopeSummary.matched} · Evaluated:{' '}
                {controlDetail.latestEvaluation.scopeSummary.evaluated} · Omitted:{' '}
                {controlDetail.latestEvaluation.scopeSummary.omitted}
                {controlDetail.latestEvaluation.scopeSummary.truncated ? ' (Truncated)' : ''}
              </p>
              {controlDetail.latestEvaluation.scopeSummary.permissionNote && (
                <p className="ct-small ct-muted">
                  {controlDetail.latestEvaluation.scopeSummary.permissionNote}
                </p>
              )}
            </div>
          </div>
        ) : (
          <p className="ct-muted">No evaluation run yet. Click Run Live Recheck above.</p>
        )}

        {/* Plain-Language Rule Tree */}
        <div className="ct-subbox ct-mt-12">
          <span className="ct-kpi-label">Plain-Language Rule Definition</span>
          <pre className="ct-pre">{controlDetail.ruleDescription}</pre>
        </div>
      </div>

      {/* Scope Mapping, Evidence Quality & Expandable Rule Checklist (F05 / WP19) */}
      <RuleChecklist
        control={controlDetail.control}
        evaluation={controlDetail.latestEvaluation}
        onInspectRecord={(recordId) => setInspectedRecordId(recordId)}
      />

      {/* Recheck Before/After Diff */}
      {controlDetail.diff && (
        <div className="ct-card">
          <div className="ct-card-head">
            <h3>Latest Recheck Diff (Before → After)</h3>
            <span className="ct-small ct-muted">
              Recheck evaluates current evidence. It does not rewrite history.
            </span>
          </div>
          <div className="ct-badge-row">
            <span className={`ct-pill ct-state-${controlDetail.diff.stateFrom}`}>
              Before: {STATE_LABELS[controlDetail.diff.stateFrom]}
            </span>
            <span>→</span>
            <span className={`ct-pill ct-state-${controlDetail.diff.stateTo}`}>
              After: {STATE_LABELS[controlDetail.diff.stateTo]}
            </span>
            <span className="ct-pill ct-pill-pass">
              Resolved: {controlDetail.diff.resolved.length}
            </span>
            <span className="ct-pill ct-pill-fail">
              Introduced: {controlDetail.diff.introduced.length}
            </span>
            <span className="ct-pill ct-pill-neutral">
              Unchanged: {controlDetail.diff.unchanged}
            </span>
          </div>
          {controlDetail.diff.changed.length > 0 && (
            <ul className="ct-list ct-small ct-mt-8">
              {controlDetail.diff.changed.slice(0, 10).map((ch) => (
                <li key={`${ch.key}-${ch.to}`}>
                  <button
                    type="button"
                    className="ct-btn-link"
                    onClick={() => setInspectedRecordId(ch.recordId)}
                  >
                    <strong>{ch.recordId}</strong>
                  </button>{' '}
                  ({ch.ruleId}): {ch.from} → <strong>{ch.to}</strong> — {ch.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Shared Rovo/MCP Contract Parity Output */}
      {toolParityJson && (
        <div className="ct-card">
          <div className="ct-card-head">
            <h3>Shared Rovo / Atlassian MCP Contract Output (`check_control_status`)</h3>
            <button
              type="button"
              className="ct-btn-link"
              onClick={() => setToolParityJson(null)}
            >
              Hide
            </button>
          </div>
          <pre className="ct-pre ct-pre-scroll">{toolParityJson}</pre>
        </div>
      )}

      {/* Two-Step Confirmed Remediation Studio (F08 + F15 Permission Guard) */}
      {showRepairStudio && controlDetail.latestEvaluation && (
        <div className="ct-card ct-plan-box">
          <div className="ct-card-head">
            <div>
              <h3>Two-Step Confirmed Remediation Plan (Preview → Confirm)</h3>
              <p className="ct-small ct-muted">
                Step 1 drafts a minimal root-cause plan without modifying Jira or Confluence.
                Step 2 executes idempotently only after explicit human confirmation.
              </p>
            </div>
            <button
              type="button"
              className="ct-btn-link"
              onClick={() => setShowRepairStudio(false)}
            >
              Close
            </button>
          </div>

          <div className="ct-form-grid">
            <label className="ct-field">
              <span>Target Jira Project</span>
              <select
                value={repairProjectKey}
                onChange={(e) => {
                  setRepairProjectKey(e.target.value);
                  setDraftPlan(null);
                  setConfirmResult(null);
                }}
              >
                <option value="">Select Jira project...</option>
                {(workspace?.projects ?? []).map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.key} — {p.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="ct-field">
              <span>Target Due Date (optional, YYYY-MM-DD)</span>
              <input
                type="date"
                value={repairDueDate}
                onChange={(e) => {
                  setRepairDueDate(e.target.value);
                  setDraftPlan(null);
                }}
              />
            </label>

            {repairIncludeConfluence && (
              <label className="ct-field">
                <span>Target Confluence Space</span>
                <select
                  value={repairSpaceKey}
                  onChange={(e) => {
                    setRepairSpaceKey(e.target.value);
                    setDraftPlan(null);
                  }}
                >
                  <option value="">Auto-select first accessible space</option>
                  {(workspace?.confluenceSpaces ?? []).map((sp) => (
                    <option key={sp.id} value={sp.key}>
                      {sp.key} — {sp.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <label className="ct-check-inline ct-mt-8">
            <input
              type="checkbox"
              checked={repairIncludeConfluence}
              onChange={(e) => {
                setRepairIncludeConfluence(e.target.checked);
                setDraftPlan(null);
              }}
            />
            <span className="ct-small">
              Include dated Confluence evidence report page in this plan
            </span>
          </label>

          <div className="ct-btn-row ct-mt-12">
            <button
              type="button"
              className="ct-btn ct-btn-primary"
              disabled={
                repairBusy !== null || (!repairProjectKey && !repairIncludeConfluence)
              }
              onClick={() => void handleDraftRepairPlan()}
            >
              {repairBusy === 'draft'
                ? 'Drafting Plan...'
                : 'Step 1: Generate Draft Plan (Read-Only)'}
            </button>
          </div>

          {draftPlan && (
            <div className="ct-subbox ct-mt-12">
              <div className="ct-card-head">
                <div>
                  <strong>Draft Plan Ready: </strong>
                  <code>{draftPlan.planId}</code>
                  <div className="ct-small ct-muted ct-mt-4">
                    {draftPlan.nextStepInstruction}
                  </div>
                </div>
                <span className="ct-pill ct-pill-warn">No External Writes Yet</span>
              </div>

              {draftPlan.actions.length === 0 ? (
                <p className="ct-small ct-muted">
                  No actionable remediation items are needed for this evaluation (all checks are
                  passing, excepted, or triaged).
                </p>
              ) : (
                <>
                  <div className="ct-rule-list ct-mt-8">
                    {draftPlan.actions.map((act) => (
                      <div key={act.idemKey} className="ct-plan-action">
                        <div className="ct-control-title-row">
                          <span className="ct-pill ct-pill-neutral">{act.actionType}</span>
                          <strong>{act.title}</strong>
                        </div>
                        <div className="ct-small ct-muted ct-mt-4">{act.description}</div>
                        <div className="ct-small ct-muted ct-mt-4">
                          {act.targetProjectKey && (
                            <span>
                              Project: <strong>{act.targetProjectKey}</strong> ·{' '}
                            </span>
                          )}
                          {act.targetSpaceKey && (
                            <span>
                              Space: <strong>{act.targetSpaceKey}</strong> ·{' '}
                            </span>
                          )}
                          Affected records: {act.affectedRecordIds.join(', ') || 'None'} ·
                          Idempotency key: <code>{act.idemKey.slice(0, 12)}</code>
                        </div>
                      </div>
                    ))}
                  </div>

                  <label className="ct-field ct-mt-12">
                    <span>Confirmation Note (recorded in description &amp; audit log)</span>
                    <input
                      type="text"
                      value={confirmationNote}
                      onChange={(e) => setConfirmationNote(e.target.value)}
                      placeholder="e.g. Approved during weekly security triage"
                    />
                  </label>

                  <label className="ct-check-inline ct-mt-8">
                    <input
                      type="checkbox"
                      checked={confirmChecked}
                      onChange={(e) => setConfirmChecked(e.target.checked)}
                    />
                    <strong>
                      I confirm executing {draftPlan.actions.length} planned action(s) as{' '}
                      {workspace?.actor.displayName ?? 'current user'}
                    </strong>
                  </label>

                  {missingJiraCreatePermission && (
                    <div className="ct-banner ct-banner-error ct-mt-8">
                      <strong>Create Issues permission missing:</strong> Your Jira account does
                      not have <code>CREATE_ISSUES</code> permission in this project.
                      Confirmation is disabled until permission is granted.
                    </div>
                  )}

                  <div className="ct-btn-row ct-mt-12">
                    <button
                      type="button"
                      className="ct-btn ct-btn-primary"
                      disabled={
                        !confirmChecked ||
                        repairBusy !== null ||
                        missingJiraCreatePermission
                      }
                      onClick={() => void handleConfirmRepairPlan()}
                    >
                      {repairBusy === 'confirm'
                        ? 'Executing Plan...'
                        : 'Step 2: Confirm & Execute'}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {confirmResult && (
            <div className="ct-subbox ct-mt-12">
              <div className="ct-card-head">
                <div>
                  <strong>Execution Outcome: </strong>
                  <span
                    className={`ct-pill ${
                      confirmResult.overallStatus === 'completed'
                        ? 'ct-pill-pass'
                        : confirmResult.overallStatus === 'partial_failure'
                          ? 'ct-pill-warn'
                          : 'ct-pill-fail'
                    }`}
                  >
                    {confirmResult.overallStatus}
                  </span>
                  <span className="ct-small ct-muted">
                    {' '}
                    · {confirmResult.completedCount} created · {confirmResult.failedCount} failed
                    · Authorized by {confirmResult.authorizedBy}
                  </span>
                </div>
                {confirmResult.failedCount > 0 && (
                  <button
                    type="button"
                    className="ct-btn ct-btn-secondary"
                    disabled={repairBusy !== null}
                    onClick={() => void handleConfirmRepairPlan()}
                  >
                    Retry Failed Items (Idempotent)
                  </button>
                )}
              </div>

              <div className="ct-table-wrap">
                <table className="ct-table">
                  <thead>
                    <tr>
                      <th>Action</th>
                      <th>Status</th>
                      <th>Target</th>
                      <th>Detail</th>
                    </tr>
                  </thead>
                  <tbody>
                    {confirmResult.results.map((r) => (
                      <tr key={`${r.idemKey}-${r.actionType}`}>
                        <td>
                          <span className="ct-pill ct-pill-neutral">{r.actionType}</span>
                        </td>
                        <td>
                          <span
                            className={`ct-pill ${
                              r.status === 'created'
                                ? 'ct-pill-pass'
                                : r.status === 'failed'
                                  ? 'ct-pill-fail'
                                  : 'ct-pill-neutral'
                            }`}
                          >
                            {r.status}
                          </span>
                        </td>
                        <td>
                          {r.targetUrl && r.targetId ? (
                            <button
                              type="button"
                              className="ct-btn-link"
                              onClick={() => void openExternalUrl(r.targetUrl)}
                            >
                              {r.targetId} ↗
                            </button>
                          ) : (
                            r.targetId ?? '—'
                          )}
                        </td>
                        <td className="ct-small">
                          {r.error ? (
                            <span className="ct-text-fail">{r.error}</span>
                          ) : (
                            `Completed at ${formatDateTime(r.createdAt)}`
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Evidence Package — Confluence & Offline Markdown / Printable Fallback (F09) */}
      {controlDetail.latestEvaluation && (
        <div className="ct-card">
          <div className="ct-card-head">
            <div>
              <h3>Evidence Package — Confluence &amp; Offline Export (F09)</h3>
              <p className="ct-small ct-muted">
                Publish an audit-ready Confluence page with dated Recheck History, or export an
                offline Markdown / printable dossier anytime.
              </p>
            </div>
            <div className="ct-btn-row">
              {controlDetail.evidencePageLink && (
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary"
                  onClick={() => void openExternalUrl(controlDetail.evidencePageLink?.url)}
                >
                  Open Confluence v{controlDetail.evidencePageLink.versionNumber} ↗
                </button>
              )}
              <button
                type="button"
                className="ct-btn ct-btn-secondary"
                disabled={exportingMarkdown}
                onClick={() => void handleExportMarkdownReport('download')}
              >
                {exportingMarkdown ? 'Generating...' : 'Download Markdown (.md)'}
              </button>
              <button
                type="button"
                className="ct-btn ct-btn-secondary"
                disabled={exportingMarkdown}
                onClick={() => void handleExportMarkdownReport('print')}
              >
                Printable View
              </button>
            </div>
          </div>

          {controlDetail.evidencePageLink && (
            <div className="ct-subbox ct-mt-4">
              <div className="ct-small">
                <strong>Bound Confluence Page:</strong> {controlDetail.evidencePageLink.title}{' '}
                (Space <strong>{controlDetail.evidencePageLink.spaceKey}</strong> · Page ID{' '}
                <code>{controlDetail.evidencePageLink.pageId}</code> · Version{' '}
                <strong>{controlDetail.evidencePageLink.versionNumber}</strong> · Updated{' '}
                {formatDateTime(controlDetail.evidencePageLink.updatedAt)})
              </div>
            </div>
          )}

          {!workspace?.confluenceConnected ? (
            <p className="ct-small ct-text-warn ct-mt-8">
              Confluence REST v2 access is unavailable (
              {workspace?.confluenceError ?? 'check Confluence permissions'}). Use{' '}
              <strong>Download Markdown (.md)</strong> or <strong>Printable View</strong> above
              so you are never blocked.
            </p>
          ) : (
            <div className="ct-form-grid ct-mt-8">
              <label className="ct-field">
                <span>Target Confluence Space</span>
                <select
                  value={publishSpaceKey}
                  disabled={Boolean(controlDetail.evidencePageLink)}
                  onChange={(e) => setPublishSpaceKey(e.target.value)}
                >
                  <option value="">First accessible space</option>
                  {workspace.confluenceSpaces.map((sp) => (
                    <option key={sp.id} value={sp.key}>
                      {sp.key} — {sp.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="ct-field">
                <span>Publication Note (optional, appended to Recheck History)</span>
                <input
                  type="text"
                  value={publishNote}
                  onChange={(e) => setPublishNote(e.target.value)}
                  placeholder="e.g. Q4 audit readiness baseline"
                />
              </label>

              <div className="ct-field ct-field-full">
                <div className="ct-btn-row">
                  <button
                    type="button"
                    className="ct-btn ct-btn-primary"
                    disabled={publishingConfluence}
                    onClick={() => void handlePublishConfluenceEvidence()}
                  >
                    {publishingConfluence
                      ? 'Publishing to Confluence...'
                      : controlDetail.evidencePageLink
                        ? 'Update Confluence Evidence Report'
                        : 'Publish Confluence Evidence Report'}
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn-secondary"
                    disabled={exportingMarkdown}
                    onClick={() => void handleExportMarkdownReport('preview')}
                  >
                    Preview Markdown Inline
                  </button>
                </div>
              </div>
            </div>
          )}

          {markdownReport && (
            <div className="ct-subbox ct-mt-12">
              <div className="ct-card-head">
                <div>
                  <strong>Offline Markdown Dossier: </strong>
                  <code>{markdownReport.filename}</code>
                </div>
                <div className="ct-btn-row">
                  <button
                    type="button"
                    className="ct-btn ct-btn-secondary ct-btn-xs"
                    onClick={() => void handleCopyMarkdown()}
                  >
                    Copy Markdown
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn-secondary ct-btn-xs"
                    onClick={() =>
                      triggerFileDownload(
                        markdownReport.filename,
                        markdownReport.markdown,
                        'text/markdown;charset=utf-8'
                      )
                    }
                  >
                    Save .md
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn-secondary ct-btn-xs"
                    onClick={() => openPrintableMarkdown(markdownReport)}
                  >
                    Print
                  </button>
                  <button
                    type="button"
                    className="ct-btn-link"
                    onClick={() => setMarkdownReport(null)}
                  >
                    Hide
                  </button>
                </div>
              </div>
              <pre className="ct-pre ct-pre-scroll">{markdownReport.markdown}</pre>
            </div>
          )}
        </div>
      )}

      {/* Findings Table with Evidence Drawer Trigger (F06), Bulk Triage (WP27) & Inline Triage (F07) */}
      {controlDetail.latestEvaluation && (
        <div className="ct-card">
          <div className="ct-card-head">
            <h3>Findings ({controlDetail.latestEvaluation.findings.length})</h3>
            {controlDetail.latestEvaluation.findings.length > 0 && (
              <div className="ct-btn-row">
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary"
                  onClick={() => {
                    setBulkOwner((prev) => prev || workspace?.actor.displayName || '');
                    setShowBulkTriage((prev) => !prev);
                  }}
                >
                  {showBulkTriage ? 'Hide Bulk Triage' : 'Bulk Triage by Rule'}
                </button>
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary"
                  onClick={() => setShowRepairStudio(true)}
                >
                  Draft Jira Remediation
                </button>
              </div>
            )}
          </div>

          {showBulkTriage && controlDetail.latestEvaluation.findings.length > 0 && (
            <div className="ct-inline-panel ct-mt-8" style={{ marginBottom: 12 }}>
              <div className="ct-bold">Bulk Triage Findings (WP27)</div>
              <p className="ct-small ct-muted ct-mt-4">
                Apply a single human triage decision across all findings for a specific rule (or
                every finding in this evaluation). Each finding records its own evidence hash and
                audit event.
              </p>
              <div className="ct-form-grid ct-mt-8">
                <label className="ct-field">
                  <span>Target Rule</span>
                  <select
                    value={bulkRuleId}
                    onChange={(e) => setBulkRuleId(e.target.value)}
                  >
                    <option value="">
                      All findings ({controlDetail.latestEvaluation.findings.length})
                    </option>
                    {distinctFindingRules.map((r) => (
                      <option key={r.ruleId} value={r.ruleId}>
                        {r.ruleId} ({r.ruleType}) — {r.count} finding{r.count === 1 ? '' : 's'}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="ct-field">
                  <span>Triage Decision</span>
                  <select
                    value={bulkDecision}
                    onChange={(e) => setBulkDecision(e.target.value as TriageDecisionKind)}
                  >
                    {(Object.keys(TRIAGE_LABELS) as TriageDecisionKind[]).map((kind) => (
                      <option key={kind} value={kind}>
                        {TRIAGE_LABELS[kind]}
                      </option>
                    ))}
                  </select>
                </label>

                {bulkDecision === 'accept_risk' && (
                  <label className="ct-field">
                    <span>Expiry Date (required)</span>
                    <input
                      type="date"
                      value={bulkExpiresAt}
                      onChange={(e) => setBulkExpiresAt(e.target.value)}
                    />
                  </label>
                )}

                {(bulkDecision === 'assign_owner' || bulkDecision === 'accept_risk') && (
                  <label className="ct-field">
                    <span>
                      Owner {bulkDecision === 'assign_owner' ? '(required)' : '(optional)'}
                    </span>
                    <input
                      type="text"
                      value={bulkOwner}
                      onChange={(e) => setBulkOwner(e.target.value)}
                      placeholder="Owner name or account"
                    />
                  </label>
                )}

                <label className="ct-field ct-field-full">
                  <span>
                    Reason / Justification{' '}
                    {bulkDecision === 'accept_risk' || bulkDecision === 'false_positive'
                      ? '(required)'
                      : '(optional)'}
                  </span>
                  <input
                    type="text"
                    value={bulkReason}
                    onChange={(e) => setBulkReason(e.target.value)}
                    placeholder="Reason applied to all targeted findings..."
                  />
                </label>
              </div>

              <div className="ct-btn-row ct-mt-8">
                <button
                  type="button"
                  className="ct-btn ct-btn-primary ct-btn-xs"
                  disabled={bulkBusy}
                  onClick={() => void handleBulkTriage(true)}
                >
                  {bulkBusy ? 'Applying...' : 'Apply Bulk Triage & Recheck'}
                </button>
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary ct-btn-xs"
                  disabled={bulkBusy}
                  onClick={() => void handleBulkTriage(false)}
                >
                  Apply Only
                </button>
                <button
                  type="button"
                  className="ct-btn-link"
                  onClick={() => setShowBulkTriage(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {controlDetail.latestEvaluation.findings.length === 0 ? (
            <p className="ct-muted">No failing or unknown checks in the latest evaluation.</p>
          ) : (
            <div className="ct-table-wrap">
              <table className="ct-table">
                <thead>
                  <tr>
                    <th>Severity</th>
                    <th>Finding</th>
                    <th>Status &amp; Triage</th>
                    <th>Evidence Citations</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {controlDetail.latestEvaluation.findings.map((f) => {
                    const savedTriage = controlDetail.triage?.[f.key];
                    const isEditing = triageTargetKey === f.key;
                    return (
                      <React.Fragment key={f.key}>
                        <tr>
                          <td>
                            <span className={`ct-pill ct-sev-${f.severity}`}>{f.severity}</span>
                          </td>
                          <td>
                            <div className="ct-bold">{f.title}</div>
                            <div className="ct-small ct-muted">{f.explanation}</div>
                            {f.uncertaintyNote && (
                              <div className="ct-small ct-text-warn">{f.uncertaintyNote}</div>
                            )}
                            {f.reopenedReason && (
                              <div className="ct-small ct-text-fail">
                                Auto-reopened: {f.reopenedReason}
                              </div>
                            )}
                          </td>
                          <td>
                            <span className="ct-pill ct-pill-neutral">{f.status}</span>
                            {f.excepted && (
                              <div className="ct-small ct-text-pass ct-mt-4">
                                Covered by active exception
                              </div>
                            )}
                            {savedTriage && (
                              <div className="ct-small ct-muted ct-mt-4">
                                Triage: <strong>{savedTriage.decision}</strong>
                                {savedTriage.expiresAt ? ` (exp ${savedTriage.expiresAt})` : ''}
                                {savedTriage.owner ? ` · Owner: ${savedTriage.owner}` : ''}
                              </div>
                            )}
                          </td>
                          <td>
                            {f.refs.map((ref, idx) =>
                              ref.url ? (
                                <button
                                  key={idx}
                                  type="button"
                                  className="ct-btn-link ct-block"
                                  onClick={() => void openExternalUrl(ref.url)}
                                >
                                  {ref.sourceId} ↗
                                </button>
                              ) : (
                                <div key={idx} className="ct-small">
                                  {ref.sourceId}
                                </div>
                              )
                            )}
                          </td>
                          <td>
                            <div className="ct-btn-row">
                              <button
                                type="button"
                                className="ct-btn ct-btn-secondary ct-btn-xs"
                                onClick={() => setInspectedRecordId(f.recordId)}
                              >
                                Inspect
                              </button>
                              <button
                                type="button"
                                className="ct-btn ct-btn-secondary ct-btn-xs"
                                disabled={triageBusy}
                                onClick={() =>
                                  isEditing
                                    ? setTriageTargetKey(null)
                                    : openTriageEditor(f, savedTriage)
                                }
                              >
                                {isEditing ? 'Close' : savedTriage ? 'Edit Triage' : 'Triage'}
                              </button>
                              {savedTriage && (
                                <button
                                  type="button"
                                  className="ct-btn-link"
                                  disabled={triageBusy}
                                  onClick={() => void handleClearTriage(f.key)}
                                >
                                  Clear
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                        {isEditing && (
                          <tr>
                            <td colSpan={5}>
                              <div className="ct-inline-panel">
                                <div className="ct-form-grid">
                                  <label className="ct-field">
                                    <span>Triage Decision</span>
                                    <select
                                      value={triageDecision}
                                      onChange={(e) =>
                                        setTriageDecision(
                                          e.target.value as TriageDecisionKind
                                        )
                                      }
                                    >
                                      {(
                                        Object.keys(TRIAGE_LABELS) as TriageDecisionKind[]
                                      ).map((kind) => (
                                        <option key={kind} value={kind}>
                                          {TRIAGE_LABELS[kind]}
                                        </option>
                                      ))}
                                    </select>
                                  </label>

                                  {triageDecision === 'accept_risk' && (
                                    <label className="ct-field">
                                      <span>Expiry Date (required)</span>
                                      <input
                                        type="date"
                                        value={triageExpiresAt}
                                        onChange={(e) => setTriageExpiresAt(e.target.value)}
                                      />
                                    </label>
                                  )}

                                  {(triageDecision === 'assign_owner' ||
                                    triageDecision === 'accept_risk') && (
                                    <label className="ct-field">
                                      <span>
                                        Owner{' '}
                                        {triageDecision === 'assign_owner'
                                          ? '(required)'
                                          : '(optional)'}
                                      </span>
                                      <input
                                        type="text"
                                        value={triageOwner}
                                        onChange={(e) => setTriageOwner(e.target.value)}
                                        placeholder="Owner name or account"
                                      />
                                    </label>
                                  )}

                                  <label className="ct-field ct-field-full">
                                    <span>
                                      Reason / Justification{' '}
                                      {triageDecision === 'accept_risk' ||
                                      triageDecision === 'false_positive'
                                        ? '(required)'
                                        : '(optional)'}
                                    </span>
                                    <input
                                      type="text"
                                      value={triageReason}
                                      onChange={(e) => setTriageReason(e.target.value)}
                                      placeholder="Explain why this triage decision applies..."
                                    />
                                  </label>
                                </div>

                                <div className="ct-btn-row ct-mt-8">
                                  <button
                                    type="button"
                                    className="ct-btn ct-btn-primary ct-btn-xs"
                                    disabled={triageBusy}
                                    onClick={() => void handleSaveTriage(true)}
                                  >
                                    {triageBusy ? 'Saving...' : 'Save & Recheck Now'}
                                  </button>
                                  <button
                                    type="button"
                                    className="ct-btn ct-btn-secondary ct-btn-xs"
                                    disabled={triageBusy}
                                    onClick={() => void handleSaveTriage(false)}
                                  >
                                    Save Only
                                  </button>
                                  <button
                                    type="button"
                                    className="ct-btn-link"
                                    onClick={() => setTriageTargetKey(null)}
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Control Exceptions Panel (F13) */}
      <div className="ct-card">
        <div className="ct-card-head">
          <div>
            <h3>Exceptions ({controlDetail.exceptions?.length ?? 0})</h3>
            {controlDetail.control.exceptionPolicy && (
              <p className="ct-small ct-muted">
                Policy:{' '}
                {controlDetail.control.exceptionPolicy.allowExceptions
                  ? `Allowed (max ${controlDetail.control.exceptionPolicy.maxDurationDays}d, ${
                      controlDetail.control.exceptionPolicy.requireDistinctApprover
                        ? 'distinct approver required'
                        : 'single approver'
                    })`
                  : 'Exceptions disabled'}
              </p>
            )}
          </div>
          <button
            type="button"
            className="ct-btn ct-btn-secondary"
            disabled={controlDetail.control.exceptionPolicy?.allowExceptions === false}
            onClick={() =>
              showExceptionForm ? setShowExceptionForm(false) : openExceptionFormPrefilled()
            }
          >
            {showExceptionForm ? 'Hide Form' : '+ Request Exception'}
          </button>
        </div>

        {showExceptionForm && (
          <form
            className="ct-inline-panel ct-mt-8"
            onSubmit={(e) => void handleCreateException(e)}
          >
            <div className="ct-form-grid">
              <label className="ct-field">
                <span>Scoped Record IDs (comma-separated)</span>
                <input
                  type="text"
                  value={exRecordIds}
                  onChange={(e) => setExRecordIds(e.target.value)}
                  placeholder="e.g. KAN-2, KAN-5"
                />
              </label>

              <label className="ct-field">
                <span>Repository Scope (optional)</span>
                <input
                  type="text"
                  value={exRepository}
                  onChange={(e) => setExRepository(e.target.value)}
                  placeholder="e.g. identity-service"
                />
              </label>

              <label className="ct-field">
                <span>Exception Owner</span>
                <input
                  type="text"
                  required
                  value={exOwner}
                  onChange={(e) => setExOwner(e.target.value)}
                  placeholder="Engineering Lead"
                />
              </label>

              <label className="ct-field">
                <span>Expiry Date</span>
                <input
                  type="date"
                  required
                  value={exExpiresAt}
                  onChange={(e) => setExExpiresAt(e.target.value)}
                />
              </label>

              <label className="ct-field ct-field-full">
                <span>Reason / Business Justification</span>
                <input
                  type="text"
                  required
                  value={exReason}
                  onChange={(e) => setExReason(e.target.value)}
                  placeholder="Explain why a temporary exception is needed..."
                />
              </label>

              <label className="ct-field ct-field-full">
                <span>Compensating Control (optional)</span>
                <input
                  type="text"
                  value={exCompensating}
                  onChange={(e) => setExCompensating(e.target.value)}
                  placeholder="e.g. Daily manual SecOps review until staffing handoff completes"
                />
              </label>
            </div>

            <div className="ct-btn-row ct-mt-12">
              <button
                type="submit"
                className="ct-btn ct-btn-primary ct-btn-xs"
                disabled={exBusyId === 'create'}
              >
                {exBusyId === 'create' ? 'Submitting...' : 'Submit Exception Request'}
              </button>
              <button
                type="button"
                className="ct-btn-link"
                onClick={() => setShowExceptionForm(false)}
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {(controlDetail.exceptions?.length ?? 0) === 0 ? (
          <p className="ct-muted ct-small ct-mt-8">
            No exceptions recorded for this control.
          </p>
        ) : (
          <div className="ct-table-wrap ct-mt-8">
            <table className="ct-table">
              <thead>
                <tr>
                  <th>Exception</th>
                  <th>Scope</th>
                  <th>Owner / Approver</th>
                  <th>Expires</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {controlDetail.exceptions.map((ex) => {
                  const isBusy = exBusyId === ex.id;
                  return (
                    <tr key={ex.id}>
                      <td>
                        <div className="ct-bold">{ex.id}</div>
                        <div className="ct-small ct-muted">{ex.reason}</div>
                        {ex.compensatingControl && (
                          <div className="ct-small ct-muted">
                            Compensating: {ex.compensatingControl}
                          </div>
                        )}
                      </td>
                      <td className="ct-small">
                        {ex.scope.recordIds?.length
                          ? `Records: ${ex.scope.recordIds.join(', ')}`
                          : ''}
                        {ex.scope.repository ? ` Repo: ${ex.scope.repository}` : ''}
                      </td>
                      <td className="ct-small">
                        <div>Owner: {ex.owner ?? '—'}</div>
                        <div className="ct-muted">
                          Req: {ex.requester ?? '—'} · Appr: {ex.approver ?? 'Pending'}
                        </div>
                      </td>
                      <td className="ct-small">{ex.expiresAt}</td>
                      <td>
                        <span className={`ct-pill ct-exc-${ex.status}`}>
                          {EXCEPTION_STATUS_LABELS[ex.status]}
                        </span>
                      </td>
                      <td>
                        <div className="ct-btn-row">
                          {ex.status === 'requested' && (
                            <>
                              <button
                                type="button"
                                className="ct-btn ct-btn-primary ct-btn-xs"
                                disabled={isBusy}
                                onClick={() => void handleExceptionAction('approve', ex.id)}
                              >
                                Approve
                              </button>
                              <button
                                type="button"
                                className="ct-btn ct-btn-secondary ct-btn-xs"
                                disabled={isBusy}
                                onClick={() => void handleExceptionAction('reject', ex.id)}
                              >
                                Reject
                              </button>
                            </>
                          )}
                          {(ex.status === 'active' ||
                            ex.status === 'expiring_soon' ||
                            ex.status === 'approved') && (
                            <button
                              type="button"
                              className="ct-btn ct-btn-secondary ct-btn-xs"
                              disabled={isBusy}
                              onClick={() => void handleExceptionAction('close', ex.id)}
                            >
                              Close
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Evaluated Evidence Records Table */}
      <div className="ct-card">
        <div className="ct-card-head">
          <div>
            <h3>Collected Evidence ({controlDetail.evidence.length})</h3>
            <p className="ct-small ct-muted">
              Click <strong>Inspect</strong> on any record to open the Evidence Inspection Drawer
              with per-rule comparisons, timestamps, and missing-data diagnostics.
            </p>
          </div>
        </div>
        {controlDetail.evidence.length === 0 ? (
          <p className="ct-muted">No evidence records captured for this evaluation.</p>
        ) : (
          <div className="ct-table-wrap">
            <table className="ct-table">
              <thead>
                <tr>
                  <th>Record</th>
                  <th>Summary / Title</th>
                  <th>Status / Scope</th>
                  <th>Owner / Links</th>
                  <th>Date</th>
                  <th>Provenance</th>
                  <th>Inspect</th>
                </tr>
              </thead>
              <tbody>
                {controlDetail.evidence.slice(0, 50).map((rec) => (
                  <tr key={rec.id}>
                    <td>
                      {rec.provenance.sourceUrl ? (
                        <button
                          type="button"
                          className="ct-btn-link"
                          onClick={() => void openExternalUrl(rec.provenance.sourceUrl)}
                        >
                          {rec.key ?? rec.changeId ?? rec.pageId ?? rec.provenance.sourceId} ↗
                        </button>
                      ) : (
                        rec.key ?? rec.changeId ?? rec.pageId ?? rec.provenance.sourceId
                      )}
                    </td>
                    <td>
                      <div>{rec.summary ?? rec.title ?? rec.subject ?? '—'}</div>
                      {rec.changedPaths && rec.changedPaths.length > 0 && (
                        <div className="ct-small ct-muted">
                          Paths: {rec.changedPaths.join(', ')}
                        </div>
                      )}
                      {rec.kind === 'confluence_page' &&
                        rec.labels &&
                        rec.labels.length > 0 && (
                          <div className="ct-small ct-muted">
                            Labels: {rec.labels.join(', ')}
                          </div>
                        )}
                    </td>
                    <td className="ct-small">
                      {rec.kind === 'change'
                        ? `${rec.repository ?? 'repo'} · ${
                            rec.approvals === undefined
                              ? 'approvals unknown'
                              : `${rec.approvals.length} approval(s)`
                          }`
                        : rec.kind === 'confluence_page'
                          ? `Space ${rec.spaceKey ?? '—'} · v${rec.versionNumber ?? 1}`
                          : rec.status ?? rec.recordType ?? '—'}
                    </td>
                    <td className="ct-small">
                      {rec.kind === 'change' ? (
                        rec.linkedJiraKeys && rec.linkedJiraKeys.length > 0 ? (
                          rec.linkedJiraKeys.join(', ')
                        ) : (
                          <span className="ct-text-fail">No Jira key</span>
                        )
                      ) : rec.kind === 'confluence_page' ? (
                        rec.ownerLabel ? (
                          `owner:${rec.ownerLabel}`
                        ) : (
                          <span className="ct-text-fail">Missing owner label</span>
                        )
                      ) : (
                        rec.assignee ?? <span className="ct-text-fail">Unassigned</span>
                      )}
                    </td>
                    <td className="ct-small">
                      {rec.dueDate ??
                        (rec.lastUpdatedAt ? formatDateTime(rec.lastUpdatedAt) : undefined) ??
                        (rec.mergedAt ? formatDateTime(rec.mergedAt) : undefined) ??
                        (rec.occurredAt ? formatDateTime(rec.occurredAt) : undefined) ??
                        '—'}
                    </td>
                    <td>
                      <div className="ct-badge-row" style={{ marginTop: 0 }}>
                        <span
                          className={`ct-pill ${
                            rec.provenance.mode === 'live' ? 'ct-pill-pass' : 'ct-pill-warn'
                          }`}
                        >
                          {rec.provenance.mode} · {rec.provenance.system}
                        </span>
                        {(rec.provenance.displayTags ?? []).map((tag) => (
                          <span key={tag} className="ct-pill ct-state-blocked">
                            {tag}
                          </span>
                        ))}
                      </div>
                      {rec.provenance.editedBy && (
                        <div className="ct-small ct-muted ct-mt-4">
                          Edited by {rec.provenance.editedBy}
                        </div>
                      )}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="ct-btn ct-btn-secondary ct-btn-xs"
                        onClick={() => setInspectedRecordId(rec.id)}
                      >
                        Inspect
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Evaluation History (F10) */}
      <div className="ct-card">
        <div className="ct-card-head">
          <div>
            <h3>Evaluation History ({controlDetail.history.length})</h3>
            <p className="ct-small ct-muted">
              Recheck evaluates current evidence. It does not rewrite history. Full snapshots are
              kept for the latest 20 evaluations.
            </p>
          </div>
        </div>
        {controlDetail.history.length === 0 ? (
          <p className="ct-muted ct-small">No historical evaluations yet.</p>
        ) : (
          <div className="ct-table-wrap">
            <table className="ct-table">
              <thead>
                <tr>
                  <th>Evaluated At</th>
                  <th>State</th>
                  <th>Confidence</th>
                  <th>Counts</th>
                  <th>Actor</th>
                  <th>Snapshot</th>
                </tr>
              </thead>
              <tbody>
                {controlDetail.history.map((item, idx) => {
                  const isSelected = controlDetail.latestEvaluation?.id === item.id;
                  return (
                    <tr key={item.id}>
                      <td className="ct-small">
                        <div className="ct-bold">{formatDateTime(item.evaluatedAt)}</div>
                        <div className="ct-muted">
                          <code>{item.id}</code>
                          {idx === 0 ? ' (Latest)' : ''}
                        </div>
                      </td>
                      <td>
                        <span className={`ct-pill ct-state-${item.state}`}>
                          {STATE_LABELS[item.state]}
                        </span>
                      </td>
                      <td>
                        <span className={`ct-pill ct-conf-${item.confidence}`}>
                          {CONFIDENCE_LABELS[item.confidence]}
                        </span>
                      </td>
                      <td className="ct-small">
                        {item.counts.passed} pass · {item.counts.failed} fail ·{' '}
                        {item.counts.unknown} unknown
                      </td>
                      <td className="ct-small">{item.evaluatedBy}</td>
                      <td>
                        {item.compacted ? (
                          <span className="ct-pill ct-pill-neutral">Compacted</span>
                        ) : isSelected ? (
                          <span className="ct-pill ct-pill-pass">Viewing</span>
                        ) : (
                          <button
                            type="button"
                            className="ct-btn ct-btn-secondary ct-btn-xs"
                            onClick={() =>
                              void onReloadDetail(
                                controlDetail.control.id,
                                idx === 0 ? undefined : item.id
                              )
                            }
                          >
                            Inspect Run
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

export default ControlDetailTab;