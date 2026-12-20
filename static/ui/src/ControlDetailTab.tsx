/**
 * ControlTrace v3 — Interactive Control Detail Workspace (UI Batch 2)
 *
 * Preserves 100% of WP07–WP15D functionality while upgrading navigation & UX:
 * - Live 6-stage `<ControlLifecycleBar />` showing exact progress & jumping to sections
 * - Sticky inner Section Sidebar (`Overview`, `Rule Checklist`, `Findings & Triage`,
 *   `Exceptions`, `Repair Studio`, `Evidence Package`, `Collected Evidence`, `History`)
 *   so users never have to scroll down long pages (plus a 1-click "Show All" toggle)
 * - Shimmer skeleton (`ControlDetailSkeleton`), live evaluation pulse banner, and
 *   per-action spinners across every resolver call
 */

import React, { useEffect, useMemo, useState } from 'react';
import { EvidenceDrawer } from './EvidenceDrawer';
import { RuleChecklist } from './RuleChecklist';
import {
  ControlDetailSkeleton,
  ControlLifecycleBar,
  Icon,
  LoadingPulseBanner,
  OutcomeMeter,
  Spinner,
  type IconName,
  type LifecycleStageKey,
} from './UiPrimitives';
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

type DetailSectionKey =
  | 'overview'
  | 'rules'
  | 'findings'
  | 'exceptions'
  | 'remediation'
  | 'package'
  | 'evidence'
  | 'history';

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
  // Inner section sidebar navigation (eliminates scrolling!)
  const [activeSection, setActiveSection] = useState<DetailSectionKey>('overview');
  const [showAllSections, setShowAllSections] = useState(false);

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

  // Reset transient panels when switching controls
  const activeControlId = controlDetail?.control.id ?? null;
  useEffect(() => {
    setActiveSection('overview');
    setConfirmDeleteId(null);
    setInspectedRecordId(null);
    setMarkdownReport(null);
    setToolParityJson(null);
    setTriageTargetKey(null);
    setShowBulkTriage(false);
    setBulkRuleId('');
    setShowExceptionForm(false);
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
  // Action Handlers (100% Preserved Backend Logic)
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
      setActiveSection('overview');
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
    setActiveSection('findings');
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

  // Loading Skeleton
  if (loadingDetail || !controlDetail) {
    return (
      <section className="ct-section">
        <ControlDetailSkeleton />
      </section>
    );
  }

  const isEvaluating = busyControlId === controlDetail.control.id;
  const ev = controlDetail.latestEvaluation;
  const findingsCount = ev?.findings.length ?? 0;
  const triagedOrExceptedCount = (ev?.findings ?? []).filter(
    (f) => Boolean(f.excepted) || Boolean(controlDetail.triage?.[f.key])
  ).length;
  const exceptionsCount = controlDetail.exceptions?.length ?? 0;

  const missingJiraCreatePermission =
    Boolean(draftPlan?.actions.some((a) => a.actionType === 'jira_issue')) &&
    workspace?.permissions?.CREATE_ISSUES === false;

  const isVisible = (section: DetailSectionKey) =>
    showAllSections || activeSection === section;

  const handleLifecycleJump = (stage: LifecycleStageKey) => {
    setShowAllSections(false);
    switch (stage) {
      case 'define':
        setActiveSection('overview');
        break;
      case 'collect':
        setActiveSection('evidence');
        break;
      case 'evaluate':
        setActiveSection('rules');
        break;
      case 'triage':
        setActiveSection('findings');
        break;
      case 'remediate':
        setActiveSection('remediation');
        break;
      case 'recheck':
        setActiveSection(controlDetail.diff ? 'overview' : 'history');
        break;
    }
  };

  const sectionItems: {
    key: DetailSectionKey;
    label: string;
    icon: IconName;
    count?: number | string;
    alert?: boolean;
  }[] = [
    { key: 'overview', label: 'Overview & Diff', icon: 'shield' },
    {
      key: 'rules',
      label: 'Rules & Scope',
      icon: 'listChecks',
      count: ev?.checks.length,
    },
    {
      key: 'findings',
      label: 'Findings & Triage',
      icon: 'alert',
      count: findingsCount,
      alert: findingsCount > 0,
    },
    {
      key: 'exceptions',
      label: 'Exceptions',
      icon: 'clock',
      count: exceptionsCount,
    },
    {
      key: 'remediation',
      label: 'Repair Studio',
      icon: 'wrench',
      count: draftPlan ? `${draftPlan.actions.length}` : undefined,
    },
    {
      key: 'package',
      label: 'Evidence Package',
      icon: 'file',
      count: controlDetail.evidencePageLink
        ? `v${controlDetail.evidencePageLink.versionNumber}`
        : undefined,
    },
    {
      key: 'evidence',
      label: 'Collected Evidence',
      icon: 'database',
      count: controlDetail.evidence.length,
    },
    {
      key: 'history',
      label: 'Evaluation History',
      icon: 'history',
      count: controlDetail.history.length,
    },
  ];

  return (
    <section className="ct-section">
      <style>{DETAIL_SIDEBAR_STYLES}</style>

      {/* Slide-Over Evidence Inspection Drawer (F06) */}
      <EvidenceDrawer
        record={inspectedRecord}
        checks={ev?.checks ?? []}
        findings={ev?.findings ?? []}
        triage={controlDetail.triage ?? {}}
        onClose={() => setInspectedRecordId(null)}
        onSelectFindingForTriage={(finding) =>
          openTriageEditor(finding, controlDetail.triage?.[finding.key])
        }
      />

      {/* Live Evaluation Running Animation */}
      {isEvaluating && (
        <LoadingPulseBanner
          title={`Evaluating "${controlDetail.control.name}" against live sources...`}
          subtitle="Fetching records, running 3-valued rules, applying triage/exceptions, and computing before/after diff."
        />
      )}

      {/* Historical Snapshot Banner (F10) */}
      {viewingEvaluationId && ev && (
        <div className="ct-banner ct-banner-info">
          <span>
            <strong>Viewing Historical Evaluation:</strong> <code>{ev.id}</code> (evaluated{' '}
            {formatDateTime(ev.evaluatedAt)}). Recheck evaluates current evidence and never
            rewrites history.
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
            disabled={isEvaluating}
            onClick={() => void onRunEvaluation(controlDetail.control.id)}
          >
            {isEvaluating ? <Spinner size="xs" light /> : <Icon name="refresh" size={12} />}
            <span>{isEvaluating ? 'Rechecking...' : 'Recheck Now'}</span>
          </button>
        </div>
      )}

      {/* Truncation Banner (F04 / Section 14.4) */}
      {ev?.scopeSummary.truncated && (
        <div className="ct-banner ct-banner-error">
          <div>
            <strong>Truncated Population:</strong> Evaluated {ev.scopeSummary.evaluated} of{' '}
            {ev.scopeSummary.matched} matching records. This control cannot be Ready for review
            until the full scope is evaluated.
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

      {/* Compact Control Command Header */}
      <div className="ct-card ct-dt-hero">
        <div className="ct-card-head" style={{ marginBottom: 10 }}>
          <div style={{ flex: '1 1 340px', minWidth: 0 }}>
            <div className="ct-control-title-row">
              <h2>{controlDetail.control.name}</h2>
              <span className="ct-version-tag">v{controlDetail.control.version}</span>
              {ev && (
                <span className={`ct-pill ct-state-${ev.state}`}>
                  {STATE_LABELS[ev.state]}
                </span>
              )}
              {ev && (
                <span className={`ct-pill ct-conf-${ev.confidence}`}>
                  {CONFIDENCE_LABELS[ev.confidence]}
                </span>
              )}
              {controlDetail.control.scheduledDriftEnabled && (
                <span className="ct-pill ct-pill-pass">
                  <Icon name="clock" size={11} />
                  <span>
                    Hourly Drift
                    {controlDetail.control.driftTrackingIssueKey
                      ? ` · ${controlDetail.control.driftTrackingIssueKey}`
                      : ''}
                  </span>
                </span>
              )}
            </div>
            <p className="ct-muted ct-small ct-mt-4">{controlDetail.control.statement}</p>
          </div>

          <div className="ct-btn-row">
            <button
              type="button"
              className="ct-btn ct-btn-primary"
              disabled={isEvaluating}
              onClick={() => void onRunEvaluation(controlDetail.control.id)}
            >
              {isEvaluating ? <Spinner size="xs" light /> : <Icon name="play" size={13} />}
              <span>{isEvaluating ? 'Evaluating...' : 'Run Live Recheck'}</span>
            </button>
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              onClick={() => onEditControl(controlDetail.control)}
            >
              <Icon name="sliders" size={13} />
              <span>Edit</span>
            </button>
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              disabled={!ev}
              onClick={() => {
                setShowAllSections(false);
                setActiveSection('remediation');
              }}
            >
              <Icon name="wrench" size={13} />
              <span>Repair Plan</span>
            </button>
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              disabled={loadingToolParity || !ev}
              onClick={() => void handleVerifyToolParity(controlDetail.control.id)}
            >
              {loadingToolParity ? (
                <Spinner size="xs" />
              ) : (
                <Icon name="sparkles" size={13} />
              )}
              <span>{loadingToolParity ? 'Checking...' : 'Verify MCP/Rovo'}</span>
            </button>
            {confirmDeleteId === controlDetail.control.id ? (
              <>
                <button
                  type="button"
                  className="ct-btn ct-btn-danger ct-btn-xs"
                  onClick={() => {
                    setConfirmDeleteId(null);
                    void onDeleteControl(controlDetail.control.id);
                  }}
                >
                  Confirm Delete
                </button>
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary ct-btn-xs"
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

        {/* Live 6-Stage Interactive Control Trace Stepper */}
        <ControlLifecycleBar
          controlVersion={controlDetail.control.version}
          hasEvaluation={Boolean(ev)}
          state={ev?.state}
          confidence={ev?.confidence}
          sourcesCount={ev?.scopeSummary.sources.length ?? 0}
          evidenceCount={controlDetail.evidence.length}
          findingsCount={findingsCount}
          triagedOrExceptedCount={triagedOrExceptedCount}
          hasEvidencePage={Boolean(controlDetail.evidencePageLink)}
          hasDiff={Boolean(controlDetail.diff)}
          isStale={Boolean(controlDetail.staleMarker)}
          driftEnabled={controlDetail.control.scheduledDriftEnabled}
          onJumpStage={handleLifecycleJump}
        />
      </div>

      {/* 2-Column Split: Sticky Inner Section Sidebar + Focused Section Panel */}
      <div className="ct-dt-layout">
        <aside className="ct-dt-sidebar" aria-label="Control detail sections">
          <div className="ct-dt-side-kicker">Jump To Section</div>
          <div className="ct-dt-side-list">
            {sectionItems.map((sec) => {
              const isSelected = !showAllSections && activeSection === sec.key;
              return (
                <button
                  key={sec.key}
                  type="button"
                  className={`ct-dt-side-btn ${isSelected ? 'ct-dt-side-active' : ''}`}
                  onClick={() => {
                    setShowAllSections(false);
                    setActiveSection(sec.key);
                  }}
                >
                  <span className="ct-dt-side-left">
                    <Icon name={sec.icon} size={14} />
                    <span>{sec.label}</span>
                  </span>
                  {sec.count !== undefined && (
                    <span
                      className={`ct-dt-side-count ${
                        sec.alert ? 'ct-dt-side-count-alert' : ''
                      }`}
                    >
                      {sec.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="ct-dt-side-divider" />

          <button
            type="button"
            className={`ct-dt-mode-toggle ${showAllSections ? 'ct-dt-mode-all' : ''}`}
            onClick={() => setShowAllSections((prev) => !prev)}
          >
            <Icon name="layers" size={13} />
            <span>{showAllSections ? 'Focused View (No Scroll)' : 'Show All Stacked'}</span>
          </button>
        </aside>

        <div className="ct-dt-content">
          {/* SECTION 1: OVERVIEW, STATE/CONFIDENCE, DIFF & MCP PARITY */}
          {isVisible('overview') && (
            <>
              <div className="ct-card">
                <div className="ct-card-head">
                  <div>
                    <h3>Assurance Summary &amp; Plain-Language Rules</h3>
                    <p className="ct-small ct-muted">
                      Deterministic state, separate evidence confidence, priority band, and
                      compiled rule tree.
                    </p>
                  </div>
                  {ev && (
                    <span className="ct-small ct-muted">
                      Evaluated {formatDateTime(ev.evaluatedAt)} by <strong>{ev.evaluatedBy}</strong>
                    </span>
                  )}
                </div>

                {ev ? (
                  <>
                    <div className="ct-detail-grid">
                      <div className="ct-subbox">
                        <span className="ct-kpi-label">Control State</span>
                        <div className="ct-mt-4">
                          <span className={`ct-pill ct-state-${ev.state}`}>
                            {STATE_LABELS[ev.state]}
                          </span>
                        </div>
                        <div className="ct-mt-8">
                          <OutcomeMeter
                            passed={ev.counts.passed}
                            failed={ev.counts.failed}
                            unknown={ev.counts.unknown}
                            notApplicable={ev.counts.notApplicable}
                          />
                        </div>
                      </div>

                      <div className="ct-subbox">
                        <span className="ct-kpi-label">Evidence Confidence (Separate)</span>
                        <div className="ct-mt-4">
                          <span className={`ct-pill ct-conf-${ev.confidence}`}>
                            {CONFIDENCE_LABELS[ev.confidence]}
                          </span>
                        </div>
                        <ul className="ct-list ct-small ct-mt-8">
                          {ev.confidenceReasons.map((r, i) => (
                            <li key={i}>{r}</li>
                          ))}
                        </ul>
                      </div>

                      <div className="ct-subbox">
                        <span className="ct-kpi-label">Priority &amp; Scope Accounting</span>
                        <div className="ct-mt-4">
                          <span className={`ct-pill ct-sev-${ev.priority}`}>
                            Priority: {ev.priority}
                          </span>
                        </div>
                        <p className="ct-small ct-muted ct-mt-8">
                          Matched: <strong>{ev.scopeSummary.matched}</strong> · Evaluated:{' '}
                          <strong>{ev.scopeSummary.evaluated}</strong> · Omitted:{' '}
                          <strong>{ev.scopeSummary.omitted}</strong>
                          {ev.scopeSummary.truncated ? ' (Truncated)' : ''}
                        </p>
                        {ev.scopeSummary.permissionNote && (
                          <p className="ct-small ct-muted">{ev.scopeSummary.permissionNote}</p>
                        )}
                      </div>
                    </div>
                  </>
                ) : (
                  <p className="ct-muted">No evaluation run yet. Click Run Live Recheck above.</p>
                )}

                <div className="ct-subbox ct-mt-12">
                  <span className="ct-kpi-label">Plain-Language Rule Definition</span>
                  <pre className="ct-pre">{controlDetail.ruleDescription}</pre>
                </div>
              </div>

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
                    <Icon name="arrowRight" size={14} />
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
            </>
          )}

          {/* SECTION 2: SCOPE MAPPING & RULE CHECKLIST (F05 / WP19) */}
          {isVisible('rules') && (
            <RuleChecklist
              control={controlDetail.control}
              evaluation={ev}
              onInspectRecord={(recordId) => setInspectedRecordId(recordId)}
            />
          )}

          {/* SECTION 3: FINDINGS, INLINE TRIAGE (F07) & BULK TRIAGE (WP27) */}
          {isVisible('findings') && (
            <div className="ct-card">
              <div className="ct-card-head">
                <div>
                  <h3>Findings &amp; Human Triage ({findingsCount})</h3>
                  <p className="ct-small ct-muted">
                    Triage individual findings or apply Bulk Triage by rule before drafting Jira
                    remediation.
                  </p>
                </div>
                {ev && findingsCount > 0 && (
                  <div className="ct-btn-row">
                    <button
                      type="button"
                      className="ct-btn ct-btn-secondary"
                      onClick={() => {
                        setBulkOwner((prev) => prev || workspace?.actor.displayName || '');
                        setShowBulkTriage((prev) => !prev);
                      }}
                    >
                      <Icon name="sliders" size={13} />
                      <span>{showBulkTriage ? 'Hide Bulk Triage' : 'Bulk Triage by Rule'}</span>
                    </button>
                    <button
                      type="button"
                      className="ct-btn ct-btn-primary"
                      onClick={() => {
                        setShowAllSections(false);
                        setActiveSection('remediation');
                      }}
                    >
                      <Icon name="wrench" size={13} />
                      <span>Open Repair Studio</span>
                    </button>
                  </div>
                )}
              </div>

              {showBulkTriage && ev && findingsCount > 0 && (
                <div className="ct-inline-panel ct-mt-8" style={{ marginBottom: 14 }}>
                  <div className="ct-bold">Bulk Triage Findings (WP27)</div>
                  <p className="ct-small ct-muted ct-mt-4">
                    Apply a single human triage decision across all findings for a specific rule
                    (or every finding in this evaluation). Each finding records its own evidence
                    hash and audit event.
                  </p>
                  <div className="ct-form-grid ct-mt-8">
                    <label className="ct-field">
                      <span>Target Rule</span>
                      <select
                        value={bulkRuleId}
                        onChange={(e) => setBulkRuleId(e.target.value)}
                      >
                        <option value="">All findings ({findingsCount})</option>
                        {distinctFindingRules.map((r) => (
                          <option key={r.ruleId} value={r.ruleId}>
                            {r.ruleId} ({r.ruleType}) — {r.count} finding
                            {r.count === 1 ? '' : 's'}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="ct-field">
                      <span>Triage Decision</span>
                      <select
                        value={bulkDecision}
                        onChange={(e) =>
                          setBulkDecision(e.target.value as TriageDecisionKind)
                        }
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
                      {bulkBusy && <Spinner size="xs" light />}
                      <span>{bulkBusy ? 'Applying...' : 'Apply Bulk Triage & Recheck'}</span>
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

              {!ev ? (
                <p className="ct-muted">Run an evaluation first to generate findings.</p>
              ) : findingsCount === 0 ? (
                <div className="ct-empty">
                  <h3>No open findings</h3>
                  <p className="ct-muted">
                    Every evaluated check passed in the latest evaluation.
                  </p>
                </div>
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
                      {ev.findings.map((f) => {
                        const savedTriage = controlDetail.triage?.[f.key];
                        const isEditing = triageTargetKey === f.key;
                        return (
                          <React.Fragment key={f.key}>
                            <tr>
                              <td>
                                <span className={`ct-pill ct-sev-${f.severity}`}>
                                  {f.severity}
                                </span>
                              </td>
                              <td>
                                <div className="ct-bold">{f.title}</div>
                                <div className="ct-small ct-muted">{f.explanation}</div>
                                {f.uncertaintyNote && (
                                  <div className="ct-small ct-text-warn">
                                    {f.uncertaintyNote}
                                  </div>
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
                                    {savedTriage.expiresAt
                                      ? ` (exp ${savedTriage.expiresAt})`
                                      : ''}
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
                                        {triageBusy && <Spinner size="xs" light />}
                                        <span>
                                          {triageBusy ? 'Saving...' : 'Save & Recheck Now'}
                                        </span>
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

          {/* SECTION 4: EXCEPTIONS LIFECYCLE (F13) */}
          {isVisible('exceptions') && (
            <div className="ct-card">
              <div className="ct-card-head">
                <div>
                  <h3>Exceptions Lifecycle ({exceptionsCount})</h3>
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
                  className="ct-btn ct-btn-primary"
                  disabled={controlDetail.control.exceptionPolicy?.allowExceptions === false}
                  onClick={() =>
                    showExceptionForm
                      ? setShowExceptionForm(false)
                      : openExceptionFormPrefilled()
                  }
                >
                  <Icon name={showExceptionForm ? 'x' : 'plus'} size={13} />
                  <span>{showExceptionForm ? 'Hide Form' : 'Request Exception'}</span>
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
                      {exBusyId === 'create' && <Spinner size="xs" light />}
                      <span>
                        {exBusyId === 'create' ? 'Submitting...' : 'Submit Exception Request'}
                      </span>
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

              {exceptionsCount === 0 ? (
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
                                      onClick={() =>
                                        void handleExceptionAction('approve', ex.id)
                                      }
                                    >
                                      {isBusy ? <Spinner size="xs" light /> : 'Approve'}
                                    </button>
                                    <button
                                      type="button"
                                      className="ct-btn ct-btn-secondary ct-btn-xs"
                                      disabled={isBusy}
                                      onClick={() =>
                                        void handleExceptionAction('reject', ex.id)
                                      }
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
                                    onClick={() =>
                                      void handleExceptionAction('close', ex.id)
                                    }
                                  >
                                    {isBusy ? <Spinner size="xs" /> : 'Close'}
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
          )}

          {/* SECTION 5: TWO-STEP CONFIRMED REMEDIATION STUDIO (F08 + F15 GUARD) */}
          {isVisible('remediation') && (
            <div className="ct-card ct-plan-box">
              <div className="ct-card-head">
                <div>
                  <h3>Two-Step Confirmed Remediation Studio (Preview → Confirm)</h3>
                  <p className="ct-small ct-muted">
                    Step 1 drafts a minimal root-cause plan without modifying Jira or Confluence.
                    Step 2 executes idempotently only after explicit human confirmation.
                  </p>
                </div>
                <span className="ct-pill ct-pill-neutral">Human-Confirmed Writes Only</span>
              </div>

              {!ev ? (
                <p className="ct-muted">
                  Run an evaluation first before drafting a remediation plan.
                </p>
              ) : (
                <>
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
                      {repairBusy === 'draft' ? (
                        <Spinner size="xs" light />
                      ) : (
                        <Icon name="wrench" size={14} />
                      )}
                      <span>
                        {repairBusy === 'draft'
                          ? 'Drafting Plan...'
                          : 'Step 1: Generate Draft Plan (Read-Only)'}
                      </span>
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
                          No actionable remediation items are needed for this evaluation (all
                          checks are passing, excepted, or triaged).
                        </p>
                      ) : (
                        <>
                          <div className="ct-rule-list ct-mt-8">
                            {draftPlan.actions.map((act) => (
                              <div key={act.idemKey} className="ct-plan-action">
                                <div className="ct-control-title-row">
                                  <span className="ct-pill ct-pill-neutral">
                                    {act.actionType}
                                  </span>
                                  <strong>{act.title}</strong>
                                </div>
                                <div className="ct-small ct-muted ct-mt-4">
                                  {act.description}
                                </div>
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
                              <strong>Create Issues permission missing:</strong> Your Jira account
                              does not have <code>CREATE_ISSUES</code> permission in this project.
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
                              {repairBusy === 'confirm' ? (
                                <Spinner size="xs" light />
                              ) : (
                                <Icon name="check" size={14} />
                              )}
                              <span>
                                {repairBusy === 'confirm'
                                  ? 'Executing Plan...'
                                  : 'Step 2: Confirm & Execute'}
                              </span>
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
                            · {confirmResult.completedCount} created ·{' '}
                            {confirmResult.failedCount} failed · Authorized by{' '}
                            {confirmResult.authorizedBy}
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
                </>
              )}
            </div>
          )}

          {/* SECTION 6: EVIDENCE PACKAGE — CONFLUENCE & OFFLINE MARKDOWN / PRINT (F09) */}
          {isVisible('package') && (
            <div className="ct-card">
              <div className="ct-card-head">
                <div>
                  <h3>Evidence Package — Confluence &amp; Offline Export (F09)</h3>
                  <p className="ct-small ct-muted">
                    Publish an audit-ready Confluence page with dated Recheck History, or export
                    an offline Markdown / printable dossier anytime.
                  </p>
                </div>
                {ev && (
                  <div className="ct-btn-row">
                    {controlDetail.evidencePageLink && (
                      <button
                        type="button"
                        className="ct-btn ct-btn-secondary"
                        onClick={() =>
                          void openExternalUrl(controlDetail.evidencePageLink?.url)
                        }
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
                      {exportingMarkdown ? (
                        <Spinner size="xs" />
                      ) : (
                        <Icon name="file" size={13} />
                      )}
                      <span>
                        {exportingMarkdown ? 'Generating...' : 'Download Markdown (.md)'}
                      </span>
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
                )}
              </div>

              {!ev ? (
                <p className="ct-muted">
                  Run an evaluation first before publishing or exporting an Evidence Package.
                </p>
              ) : (
                <>
                  {controlDetail.evidencePageLink && (
                    <div className="ct-subbox ct-mt-4">
                      <div className="ct-small">
                        <strong>Bound Confluence Page:</strong>{' '}
                        {controlDetail.evidencePageLink.title} (Space{' '}
                        <strong>{controlDetail.evidencePageLink.spaceKey}</strong> · Page ID{' '}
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
                      <strong>Download Markdown (.md)</strong> or <strong>Printable View</strong>{' '}
                      above so you are never blocked.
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
                            {publishingConfluence ? (
                              <Spinner size="xs" light />
                            ) : (
                              <Icon name="file" size={14} />
                            )}
                            <span>
                              {publishingConfluence
                                ? 'Publishing to Confluence...'
                                : controlDetail.evidencePageLink
                                  ? 'Update Confluence Evidence Report'
                                  : 'Publish Confluence Evidence Report'}
                            </span>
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
                </>
              )}
            </div>
          )}

          {/* SECTION 7: COLLECTED EVIDENCE RECORDS */}
          {isVisible('evidence') && (
            <div className="ct-card">
              <div className="ct-card-head">
                <div>
                  <h3>Collected Evidence ({controlDetail.evidence.length})</h3>
                  <p className="ct-small ct-muted">
                    Click <strong>Inspect</strong> on any record to open the slide-over Evidence
                    Inspection Drawer with per-rule comparisons, timestamps, and missing-data
                    diagnostics.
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
                                {rec.key ??
                                  rec.changeId ??
                                  rec.pageId ??
                                  rec.provenance.sourceId}{' '}
                                ↗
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
                              (rec.lastUpdatedAt
                                ? formatDateTime(rec.lastUpdatedAt)
                                : undefined) ??
                              (rec.mergedAt ? formatDateTime(rec.mergedAt) : undefined) ??
                              (rec.occurredAt ? formatDateTime(rec.occurredAt) : undefined) ??
                              '—'}
                          </td>
                          <td>
                            <div className="ct-badge-row" style={{ marginTop: 0 }}>
                              <span
                                className={`ct-pill ${
                                  rec.provenance.mode === 'live'
                                    ? 'ct-pill-pass'
                                    : 'ct-pill-warn'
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
                              <Icon name="eye" size={12} />
                              <span>Inspect</span>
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

          {/* SECTION 8: EVALUATION HISTORY (F10) */}
          {isVisible('history') && (
            <div className="ct-card">
              <div className="ct-card-head">
                <div>
                  <h3>Evaluation History ({controlDetail.history.length})</h3>
                  <p className="ct-small ct-muted">
                    Recheck evaluates current evidence. It does not rewrite history. Full
                    snapshots are kept for the latest 20 evaluations.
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
                        const isSelected = ev?.id === item.id;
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
          )}
        </div>
      </div>
    </section>
  );
}

// ============================================================================
// Scoped Inner Section Sidebar Styles
// ============================================================================

const DETAIL_SIDEBAR_STYLES = `
  .ct-dt-hero {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .ct-dt-layout {
    display: grid;
    grid-template-columns: 224px minmax(0, 1fr);
    gap: 16px;
    align-items: start;
  }
  @media (max-width: 980px) {
    .ct-dt-layout {
      grid-template-columns: 1fr;
    }
    .ct-dt-sidebar {
      position: static !important;
    }
    .ct-dt-side-list {
      flex-direction: row !important;
      flex-wrap: wrap;
    }
    .ct-dt-side-btn {
      flex: 0 1 auto;
    }
  }
  .ct-dt-sidebar {
    position: sticky;
    top: 76px;
    background: #FFFFFF;
    border: 1px solid #E1E6EE;
    border-radius: 14px;
    padding: 12px 10px;
    box-shadow: 0 2px 10px rgba(9, 30, 66, 0.035);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .ct-dt-side-kicker {
    font-size: 10px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: #626F86;
    padding: 2px 8px;
  }
  .ct-dt-side-list {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .ct-dt-side-btn {
    border: 1px solid transparent;
    background: transparent;
    color: #44546F;
    border-radius: 9px;
    padding: 8px 10px;
    font-size: 12.5px;
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    cursor: pointer;
    font-family: inherit;
    text-align: left;
    transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
  }
  .ct-dt-side-btn:hover {
    background: #F4F7FC;
    color: #091E42;
  }
  .ct-dt-side-active {
    background: #E9F2FF !important;
    border-color: #BCD6FF;
    color: #0055CC !important;
  }
  .ct-dt-side-left {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .ct-dt-side-count {
    font-size: 10.5px;
    font-weight: 700;
    padding: 1px 7px;
    border-radius: 999px;
    background: #EEF1F6;
    color: #44546F;
  }
  .ct-dt-side-active .ct-dt-side-count {
    background: #0C66E4;
    color: #FFFFFF;
  }
  .ct-dt-side-count-alert {
    background: #FFECEB;
    color: #AE2E24;
  }
  .ct-dt-side-divider {
    height: 1px;
    background: #ECEFF5;
    margin: 2px 6px;
  }
  .ct-dt-mode-toggle {
    border: 1px dashed #C6D0DE;
    background: #FAFBFC;
    color: #44546F;
    border-radius: 8px;
    padding: 7px 9px;
    font-size: 11.5px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    cursor: pointer;
    font-family: inherit;
  }
  .ct-dt-mode-toggle:hover {
    background: #F0F4FA;
    color: #091E42;
  }
  .ct-dt-mode-all {
    background: #EEF5FF;
    border-style: solid;
    border-color: #85B8FF;
    color: #0055CC;
  }
  .ct-dt-content {
    display: flex;
    flex-direction: column;
    gap: 16px;
    min-width: 0;
  }
`;

export default ControlDetailTab;