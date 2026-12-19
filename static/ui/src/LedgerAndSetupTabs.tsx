/**
 * ControlTrace v3 — Start & Setup, Evidence Ledger & Audit Trail Tabs (WP15D-3)
 *
 * Exports three focused, self-contained tabs cleanly separated from `App.tsx`:
 * 1. `SetupTab`  — F01 three-path onboarding router + F12 declarative Sample Pack
 *                  installer, health check, golden verification & manifest reset.
 * 2. `LedgerTab` — F11 & WP27 user-owned Evidence Ledger JSON + CSV batch importer,
 *                  manual PR / change editor (preserving four-outcome approval/check
 *                  fidelity), and record/ledger deletion.
 * 3. `AuditTab`  — F14 monthly-partitioned tenant audit trail with control filter
 *                  and JSON download/inline export.
 */

import React, { useEffect, useState } from 'react';
import {
  callResolver,
  formatDateTime,
  triggerFileDownload,
  type ActiveTab,
  type ApprovalFormMode,
  type AuditEvent,
  type BannerMessage,
  type BuilderMode,
  type CheckFormMode,
  type ControlOverviewItem,
  type LedgerImportResult,
  type LedgerRecordEnvelope,
  type LedgerSummary,
  type PackHealthReport,
  type PackInstallResult,
  type PackResetResult,
  type WorkspaceContextData,
} from './types';

// ============================================================================
// 1. SetupTab (F01 Start Screen & F12 Declarative Sample Pack)
// ============================================================================

export interface SetupTabProps {
  workspace: WorkspaceContextData | null;
  controlsCount: number;
  packHealth: PackHealthReport | null;
  onRefreshPackHealth: () => Promise<void>;
  onPackChanged: (deletedControlIds?: string[]) => Promise<void>;
  onOpenControl: (controlId: string) => void;
  onNavigateTab: (tab: ActiveTab, builderMode?: BuilderMode) => void;
  onBanner: (banner: BannerMessage) => void;
}

export function SetupTab({
  workspace,
  controlsCount,
  packHealth,
  onRefreshPackHealth,
  onPackChanged,
  onOpenControl,
  onNavigateTab,
  onBanner,
}: SetupTabProps): React.ReactElement {
  const [packProjectKey, setPackProjectKey] = useState('');
  const [packSpaceKey, setPackSpaceKey] = useState('');
  const [packInstallResult, setPackInstallResult] = useState<PackInstallResult | null>(null);
  const [packResetResult, setPackResetResult] = useState<PackResetResult | null>(null);
  const [packBusy, setPackBusy] = useState<'health' | 'install' | 'reset' | null>(null);
  const [confirmResetPack, setConfirmResetPack] = useState(false);

  useEffect(() => {
    const manifestProj = packHealth?.manifest?.projectKey;
    const defaultProj =
      manifestProj || workspace?.extensionProjectKey || workspace?.projects[0]?.key || '';
    if (defaultProj) {
      setPackProjectKey((prev) => prev || defaultProj);
    }
    const manifestSpace = packHealth?.manifest?.confluenceSpaceKey;
    const defaultSpace = manifestSpace || workspace?.confluenceSpaces[0]?.key || '';
    if (defaultSpace) {
      setPackSpaceKey((prev) => prev || defaultSpace);
    }
  }, [packHealth, workspace]);

  const handleCheckHealth = async () => {
    setPackBusy('health');
    await onRefreshPackHealth();
    setPackBusy(null);
  };

  const handleInstallSamplePack = async () => {
    if (!packProjectKey.trim()) {
      onBanner({
        tone: 'warning',
        text: 'Select a target Jira project before loading the Sample Pack.',
      });
      return;
    }

    setPackBusy('install');
    setPackResetResult(null);
    setConfirmResetPack(false);
    onBanner({
      tone: 'info',
      text: `Installing Sample Pack into Jira project ${packProjectKey}${
        packSpaceKey ? ` & Confluence space ${packSpaceKey}` : ''
      } through public services (creating real issues, links, policies, ledger PRs, and evaluating C1–C4)...`,
    });

    const payload: Record<string, unknown> = {
      projectKey: packProjectKey.trim().toUpperCase(),
    };
    if (packSpaceKey.trim()) {
      payload.confluenceSpaceKey = packSpaceKey.trim();
    }

    const res = await callResolver<PackInstallResult>('installSamplePack', payload);
    setPackBusy(null);

    if (!res.ok) {
      onBanner({
        tone: 'error',
        text: `Sample Pack install failed: ${res.error.message}`,
      });
      return;
    }

    setPackInstallResult(res.data);
    await onPackChanged();

    if (res.data.verified && res.data.overallStatus === 'completed') {
      onBanner({
        tone: 'success',
        text: `Sample Pack installed and verified (${res.data.manifest.jiraIssueKeys.length} Jira issues, ${res.data.manifest.confluencePageIds.length} Confluence pages, ${res.data.manifest.controlIds.length} controls matched golden expectations).`,
      });
    } else {
      onBanner({
        tone: 'warning',
        text: 'Sample pack verification failed or completed with warnings. Review the checklist and golden verification details below.',
      });
    }
  };

  const handleResetSamplePack = async () => {
    setPackBusy('reset');
    onBanner({
      tone: 'info',
      text: 'Removing only Sample Pack manifest objects (user-owned data will not be touched)...',
    });

    const res = await callResolver<PackResetResult>('resetSamplePack');
    setPackBusy(null);
    setConfirmResetPack(false);

    if (!res.ok) {
      onBanner({
        tone: 'error',
        text: `Sample Pack reset failed: ${res.error.message}`,
      });
      return;
    }

    setPackInstallResult(null);
    setPackResetResult(res.data);
    await onPackChanged(res.data.controlsDeleted);

    const retiredNote =
      res.data.jiraRetiredFallback.length > 0
        ? `, ${res.data.jiraRetiredFallback.length} Jira issue(s) retired with ct-pack-retired`
        : '';
    onBanner({
      tone:
        res.data.jiraFailed.length > 0 || res.data.confluenceFailed.length > 0
          ? 'warning'
          : 'success',
      text: `Sample Pack reset complete: removed ${res.data.jiraDeleted.length} Jira issue(s)${retiredNote}, ${res.data.confluenceDeleted.length} Confluence page(s), ${res.data.ledgerRecordsDeleted} ledger record(s), and ${res.data.controlsDeleted.length} control(s).`,
    });
  };

  return (
    <section className="ct-section">
      {/* F01 Three-Path Onboarding Router */}
      <div className="ct-card">
        <div className="ct-card-head">
          <div>
            <h2>Welcome to ControlTrace</h2>
            <p className="ct-small ct-muted">
              A security control turns a written policy into explicit, testable rules evaluated
              deterministically against live Jira, live Confluence, and user-owned evidence.
              Choose how you want to start:
            </p>
          </div>
          {controlsCount > 0 && (
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              onClick={() => onNavigateTab('overview')}
            >
              View {controlsCount} Active Control{controlsCount === 1 ? '' : 's'} →
            </button>
          )}
        </div>

        <div className="ct-path-grid">
          <div className="ct-path-card">
            <span className="ct-pill ct-pill-neutral">Fast Path · ~3 mins</span>
            <h3>1. Load Sample Pack</h3>
            <p className="ct-small ct-muted">
              Install real Jira issues, Confluence policy pages, Evidence Ledger PRs, and
              controls C1–C4 through the public services. Idempotent and cleanly resettable.
            </p>
            <button
              type="button"
              className="ct-btn ct-btn-primary ct-btn-xs ct-mt-8"
              disabled={packBusy !== null || !packProjectKey}
              onClick={() => void handleInstallSamplePack()}
            >
              {packBusy === 'install'
                ? 'Installing Pack...'
                : packHealth?.installed
                  ? 'Verify / Repair Sample Pack'
                  : 'Load Sample Pack Below'}
            </button>
          </div>

          <div className="ct-path-card">
            <span className="ct-pill ct-pill-pass">Engine Path · Live Jira</span>
            <h3>2. Evaluate My Jira Project</h3>
            <p className="ct-small ct-muted">
              Pick any Jira project on this site, preview exact matched issue counts, dry-run
              your declarative rules, and run live verification without any sample data.
            </p>
            <button
              type="button"
              className="ct-btn ct-btn-secondary ct-btn-xs ct-mt-8"
              onClick={() => onNavigateTab('create', 'jira')}
            >
              Create Control on My Project →
            </button>
          </div>

          <div className="ct-path-card">
            <span className="ct-pill ct-pill-warn">Cross-System · Evidence Ledger</span>
            <h3>3. Import Evidence</h3>
            <p className="ct-small ct-muted">
              Paste or upload pull-request or access-review JSON/CSV bundles (or connect live
              Bitbucket Cloud) to cross-verify against live Jira tickets.
            </p>
            <button
              type="button"
              className="ct-btn ct-btn-secondary ct-btn-xs ct-mt-8"
              onClick={() => onNavigateTab('ledger')}
            >
              Open Evidence Ledger →
            </button>
          </div>
        </div>
      </div>

      {/* F12 Declarative Sample Pack Installer, Health Check & Clean Reset */}
      <div className="ct-card ct-plan-box">
        <div className="ct-card-head">
          <div>
            <div className="ct-control-title-row">
              <h2>Identity &amp; Security Sample Pack v1</h2>
              {packHealth?.installed ? (
                <span
                  className={`ct-pill ${packHealth.healthy ? 'ct-pill-pass' : 'ct-pill-warn'}`}
                >
                  {packHealth.healthy ? 'Installed & Healthy' : 'Installed — Repair Available'}
                </span>
              ) : (
                <span className="ct-pill ct-pill-neutral">Not Installed</span>
              )}
            </div>
            <p className="ct-small ct-muted ct-mt-4">
              Sample data: these records are created by the Sample Pack through public services
              (labeled <code>ct-pack-v1</code>). They are evaluated by the exact same engine as
              your own data.
            </p>
          </div>
          <button
            type="button"
            className="ct-btn ct-btn-secondary ct-btn-xs"
            disabled={packBusy !== null}
            onClick={() => void handleCheckHealth()}
          >
            {packBusy === 'health' ? 'Checking...' : 'Check Pack Health'}
          </button>
        </div>

        <div className="ct-form-grid">
          <label className="ct-field">
            <span>Target Jira Project (existing project; empty project recommended)</span>
            <select
              value={packProjectKey}
              disabled={packBusy !== null}
              onChange={(e) => setPackProjectKey(e.target.value)}
            >
              <option value="">Select a Jira project...</option>
              {(workspace?.projects ?? []).map((p) => (
                <option key={p.key} value={p.key}>
                  {p.key} — {p.name}
                </option>
              ))}
            </select>
          </label>

          <label className="ct-field">
            <span>Target Confluence Space (for C3 policy pages, optional)</span>
            <select
              value={packSpaceKey}
              disabled={packBusy !== null || !workspace?.confluenceConnected}
              onChange={(e) => setPackSpaceKey(e.target.value)}
            >
              <option value="">
                {workspace?.confluenceConnected
                  ? 'Auto-select first accessible space'
                  : 'Confluence unavailable (C1, C2 & C4 still install)'}
              </option>
              {(workspace?.confluenceSpaces ?? []).map((sp) => (
                <option key={sp.id} value={sp.key}>
                  {sp.key} — {sp.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="ct-btn-row ct-mt-12">
          <button
            type="button"
            className="ct-btn ct-btn-primary"
            disabled={packBusy !== null || !packProjectKey}
            onClick={() => void handleInstallSamplePack()}
          >
            {packBusy === 'install'
              ? 'Installing & Verifying...'
              : packHealth?.installed
                ? packHealth.healthy
                  ? 'Re-Verify Sample Pack (Idempotent)'
                  : 'Repair Missing Pack Objects'
                : 'Load Sample Pack (1-Click)'}
          </button>

          {packHealth?.installed && !confirmResetPack && (
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              disabled={packBusy !== null}
              onClick={() => setConfirmResetPack(true)}
            >
              Reset Sample Pack
            </button>
          )}
        </div>

        {/* Confirmed Manifest-Scoped Reset Prompt (Section 14.4 Copy Deck) */}
        {confirmResetPack && packHealth?.manifest && (
          <div className="ct-inline-panel ct-mt-12">
            <div className="ct-bold">Confirm Sample Pack Reset</div>
            <p className="ct-small ct-muted ct-mt-4">
              This removes{' '}
              <strong>{packHealth.manifest.jiraIssueKeys.length} Jira issues</strong> and{' '}
              <strong>{packHealth.manifest.confluencePageIds.length} Confluence pages</strong>{' '}
              created by the Sample Pack (plus {packHealth.manifest.controlIds.length} pack
              controls and {packHealth.ledgerRecordCount} pack ledger records). Your own data is
              not touched.
            </p>
            <div className="ct-btn-row ct-mt-8">
              <button
                type="button"
                className="ct-btn ct-btn-danger ct-btn-xs"
                disabled={packBusy !== null}
                onClick={() => void handleResetSamplePack()}
              >
                {packBusy === 'reset' ? 'Resetting...' : 'Yes, Remove Pack Objects Only'}
              </button>
              <button
                type="button"
                className="ct-btn ct-btn-secondary ct-btn-xs"
                disabled={packBusy !== null}
                onClick={() => setConfirmResetPack(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Manifest & Health Summary */}
        {packHealth?.installed && packHealth.manifest && (
          <div className="ct-subbox ct-mt-12">
            <div className="ct-small">
              <strong>
                Manifest ({packHealth.manifest.packId} v{packHealth.manifest.packVersion}):
              </strong>{' '}
              Project <strong>{packHealth.manifest.projectKey}</strong>
              {packHealth.manifest.confluenceSpaceKey
                ? ` · Space ${packHealth.manifest.confluenceSpaceKey}`
                : ''}{' '}
              · {packHealth.manifest.jiraIssueKeys.length} Jira issues ·{' '}
              {packHealth.manifest.confluencePageIds.length} Confluence pages ·{' '}
              {packHealth.ledgerRecordCount} ledger PRs ·{' '}
              {packHealth.manifest.controlIds.length} controls · Installed{' '}
              {formatDateTime(packHealth.manifest.installedAt)} by{' '}
              {packHealth.manifest.installedBy}
            </div>
            {packHealth.notes.length > 0 && (
              <ul className="ct-list ct-small ct-muted ct-mt-4">
                {packHealth.notes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            )}
            {packHealth.missingJiraKeys.length > 0 && (
              <div className="ct-small ct-text-fail ct-mt-4">
                Missing Jira issue(s): {packHealth.missingJiraKeys.join(', ')}
              </div>
            )}
            {packHealth.missingConfluencePageIds.length > 0 && (
              <div className="ct-small ct-text-fail ct-mt-4">
                Missing Confluence page(s): {packHealth.missingConfluencePageIds.join(', ')}
              </div>
            )}
            {packHealth.missingControlIds.length > 0 && (
              <div className="ct-small ct-text-fail ct-mt-4">
                Missing control(s): {packHealth.missingControlIds.join(', ')}
              </div>
            )}
          </div>
        )}

        {/* Install Step Checklist & Golden Verification Report */}
        {packInstallResult && (
          <div className="ct-mt-12">
            <div className="ct-card-head">
              <h3>Installation Checklist &amp; Golden Verification</h3>
              <span
                className={`ct-pill ${
                  packInstallResult.verified ? 'ct-pill-pass' : 'ct-pill-fail'
                }`}
              >
                {packInstallResult.verified
                  ? 'Golden Verification Passed'
                  : 'Sample Pack Verification Failed'}
              </span>
            </div>

            {packInstallResult.usesLabelCriticalityFallback && (
              <div className="ct-banner ct-banner-info">
                Project {packInstallResult.projectKey} does not expose a &ldquo;Critical&rdquo;
                priority on its create screen — C1 automatically adapted to use the{' '}
                <code>sev-critical</code> label filter.
              </div>
            )}

            <div className="ct-table-wrap">
              <table className="ct-table">
                <thead>
                  <tr>
                    <th>Step</th>
                    <th>Status</th>
                    <th>Details</th>
                  </tr>
                </thead>
                <tbody>
                  {packInstallResult.steps.map((st) => (
                    <tr key={st.id}>
                      <td className="ct-bold">{st.label}</td>
                      <td>
                        <span
                          className={`ct-pill ${
                            st.status === 'done'
                              ? 'ct-pill-pass'
                              : st.status === 'failed'
                                ? 'ct-pill-fail'
                                : st.status === 'reused'
                                  ? 'ct-pill-neutral'
                                  : 'ct-pill-warn'
                          }`}
                        >
                          {st.status}
                        </span>
                      </td>
                      <td className="ct-small ct-muted">{st.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {packInstallResult.verifications.length > 0 && (
              <div className="ct-table-wrap ct-mt-12">
                <table className="ct-table">
                  <thead>
                    <tr>
                      <th>Control</th>
                      <th>Golden Match</th>
                      <th>Actual Evaluation</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {packInstallResult.verifications.map((v) => (
                      <tr key={v.controlId}>
                        <td className="ct-bold">{v.controlName}</td>
                        <td>
                          <span
                            className={`ct-pill ${v.matched ? 'ct-pill-pass' : 'ct-pill-fail'}`}
                          >
                            {v.matched ? 'Verified' : 'Mismatch'}
                          </span>
                        </td>
                        <td className="ct-small">
                          <div>{v.actualSummary}</div>
                          {!v.matched && (
                            <div className="ct-text-fail ct-mt-4">
                              Expected: {v.expectedSummary} ({v.mismatchReasons.join(' ')})
                            </div>
                          )}
                        </td>
                        <td>
                          <button
                            type="button"
                            className="ct-btn ct-btn-secondary ct-btn-xs"
                            onClick={() => onOpenControl(v.controlId)}
                          >
                            Inspect →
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

        {/* Reset Summary */}
        {packResetResult && packResetResult.hadManifest && (
          <div className="ct-subbox ct-mt-12">
            <strong>Reset Summary:</strong> Deleted {packResetResult.jiraDeleted.length} Jira
            issue(s)
            {packResetResult.jiraRetiredFallback.length > 0
              ? ` (retired ${packResetResult.jiraRetiredFallback.length} with ct-pack-retired)`
              : ''}
            , {packResetResult.confluenceDeleted.length} Confluence page(s),{' '}
            {packResetResult.ledgerRecordsDeleted} ledger record(s), and{' '}
            {packResetResult.controlsDeleted.length} control(s).
          </div>
        )}
      </div>
    </section>
  );
}

// ============================================================================
// 2. LedgerTab (F11 & WP27 User-Owned Evidence Ledger — JSON & CSV)
// ============================================================================

export interface LedgerTabProps {
  workspace: WorkspaceContextData | null;
  ledgers: LedgerSummary[];
  ledgerRecords: LedgerRecordEnvelope[];
  selectedLedgerFilter: string;
  loadingLedger: boolean;
  onSelectLedgerFilter: (ledgerId: string) => void;
  onReloadLedger: (ledgerId?: string) => Promise<void>;
  onBanner: (banner: BannerMessage) => void;
}

export function LedgerTab({
  workspace,
  ledgers,
  ledgerRecords,
  selectedLedgerFilter,
  loadingLedger,
  onSelectLedgerFilter,
  onReloadLedger,
  onBanner,
}: LedgerTabProps): React.ReactElement {
  const [ledgerBusy, setLedgerBusy] = useState<'import' | 'manual' | 'delete' | null>(null);
  const [confirmDeleteLedgerId, setConfirmDeleteLedgerId] = useState<string | null>(null);
  const [importFormat, setImportFormat] = useState<'json' | 'csv'>('json');
  const [importLedgerId, setImportLedgerId] = useState('auth-changes');
  const [importJsonText, setImportJsonText] = useState('');
  const [importCsvText, setImportCsvText] = useState('');

  const [showManualForm, setShowManualForm] = useState(false);
  const [manualLedgerId, setManualLedgerId] = useState('auth-changes');
  const [manualChangeId, setManualChangeId] = useState('');
  const [manualRepo, setManualRepo] = useState('identity-service');
  const [manualTitle, setManualTitle] = useState('');
  const [manualPaths, setManualPaths] = useState('auth/login.ts');
  const [manualJiraKeys, setManualJiraKeys] = useState('');
  const [manualMergedAt, setManualMergedAt] = useState(
    () => new Date().toISOString().slice(0, 19) + 'Z'
  );
  const [manualExceptionId, setManualExceptionId] = useState('');
  const [manualSourceUrl, setManualSourceUrl] = useState('');
  const [manualApprovalMode, setManualApprovalMode] = useState<ApprovalFormMode>('approved');
  const [manualApprovalBy, setManualApprovalBy] = useState('priya-sec');
  const [manualApprovalGroup, setManualApprovalGroup] = useState('security-reviewers');
  const [manualApprovalAt, setManualApprovalAt] = useState(() => {
    const earlier = new Date(Date.now() - 60 * 60 * 1000);
    return earlier.toISOString().slice(0, 19) + 'Z';
  });
  const [manualCheckMode, setManualCheckMode] = useState<CheckFormMode>('pass');
  const [manualCheckName, setManualCheckName] = useState('ci-security');

  const handleInsertExamplePrBatch = () => {
    const projKey = workspace?.extensionProjectKey || workspace?.projects[0]?.key || 'KAN';
    const now = new Date();
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
    const example = [
      {
        changeId: 'PR-101',
        repository: 'identity-service',
        title: 'Harden OAuth callback token validation',
        author: workspace?.actor.displayName || 'dev-alice',
        changedPaths: ['auth/oauth/callback.ts'],
        linkedJiraKeys: [`${projKey}-1`],
        approvals: [
          {
            by: 'priya-sec',
            group: 'security-reviewers',
            at: twoHoursAgo,
          },
        ],
        checks: [{ name: 'ci-security', status: 'pass' }],
        mergedAt: oneHourAgo,
      },
      {
        changeId: 'PR-102',
        repository: 'identity-service',
        title: 'Emergency login fallback patch (missing link & approval)',
        author: 'dev-bob',
        changedPaths: ['auth/login/fallback.ts'],
        linkedJiraKeys: [],
        approvals: [],
        checks: [{ name: 'ci-security', status: 'fail' }],
        mergedAt: oneHourAgo,
      },
    ];
    setImportJsonText(JSON.stringify(example, null, 2));
  };

  const handleInsertExamplePrCsv = () => {
    const projKey = workspace?.extensionProjectKey || workspace?.projects[0]?.key || 'KAN';
    const now = new Date();
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
    setImportLedgerId('auth-changes-csv');
    setImportCsvText(
      [
        'changeId,repository,title,changedPaths,linkedJiraKeys,approvals,checks,mergedAt',
        `PR-301,identity-service,"Harden OAuth callback",auth/oauth/callback.ts,${projKey}-1,"priya-sec|security-reviewers|${twoHoursAgo}",ci-security:pass,${oneHourAgo}`,
        `PR-302,identity-service,"Emergency fallback (0 approvals)",auth/login.ts,,none,ci-security:fail,${oneHourAgo}`,
        `PR-303,identity-service,"Missing approval metadata (unknown)",auth/token.ts,${projKey}-1,,,${oneHourAgo}`,
      ].join('\n')
    );
  };

  const handleInsertExampleAccessReviewCsv = () => {
    const recentIso = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    const staleIso = new Date(Date.now() - 140 * 24 * 60 * 60 * 1000).toISOString();
    setImportLedgerId('quarterly-access-reviews');
    setImportCsvText(
      [
        'kind,recordId,recordType,subject,occurredAt,reviewer,status',
        `ledger,ar-prod-aws,access_review,prod-aws,${recentIso},secops-lead,completed`,
        `ledger,ar-prod-db,access_review,prod-postgres,${staleIso},secops-lead,completed`,
        `ledger,ar-okta-idp,access_review,okta-idp,${recentIso},,completed`,
      ].join('\n')
    );
  };

  const handleUploadLedgerFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      if (file.name.toLowerCase().endsWith('.csv')) {
        setImportFormat('csv');
        setImportCsvText(text);
      } else {
        setImportFormat('json');
        setImportJsonText(text);
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleImportLedgerBatch = async (e: React.FormEvent) => {
    e.preventDefault();
    const rawText = importFormat === 'csv' ? importCsvText : importJsonText;
    if (!importLedgerId.trim() || !rawText.trim()) {
      onBanner({
        tone: 'warning',
        text: `Provide both a ledger ID and ${importFormat.toUpperCase()} payload.`,
      });
      return;
    }
    setLedgerBusy('import');
    const res =
      importFormat === 'csv'
        ? await callResolver<LedgerImportResult>('importLedgerCsv', {
            ledgerId: importLedgerId.trim(),
            csvText: importCsvText,
            mode: 'imported',
          })
        : await callResolver<LedgerImportResult>('importLedgerJson', {
            ledgerId: importLedgerId.trim(),
            jsonText: importJsonText,
            mode: 'imported',
          });
    setLedgerBusy(null);
    if (!res.ok) {
      onBanner({
        tone: 'error',
        text: `Ledger ${importFormat.toUpperCase()} import failed: ${res.error.message}`,
      });
      return;
    }
    onBanner({
      tone: 'success',
      text: `Imported ${importFormat.toUpperCase()} into "${res.data.ledgerId}": ${res.data.importedCount} created, ${res.data.updatedCount} updated (mode: imported).`,
    });
    await onReloadLedger(selectedLedgerFilter || undefined);
  };

  const openManualEditorForRecord = (env?: LedgerRecordEnvelope) => {
    if (!env) {
      const projKey = workspace?.extensionProjectKey || workspace?.projects[0]?.key || 'KAN';
      setManualLedgerId(selectedLedgerFilter || importLedgerId || 'auth-changes');
      setManualChangeId(`PR-${Math.floor(200 + Math.random() * 700)}`);
      setManualRepo('identity-service');
      setManualTitle('');
      setManualPaths('auth/session.ts');
      setManualJiraKeys(`${projKey}-1`);
      const nowIso = new Date().toISOString().slice(0, 19) + 'Z';
      const earlierIso = new Date(Date.now() - 60 * 60 * 1000).toISOString().slice(0, 19) + 'Z';
      setManualMergedAt(nowIso);
      setManualExceptionId('');
      setManualSourceUrl('');
      setManualApprovalMode('approved');
      setManualApprovalBy('priya-sec');
      setManualApprovalGroup('security-reviewers');
      setManualApprovalAt(earlierIso);
      setManualCheckMode('pass');
      setManualCheckName('ci-security');
      setShowManualForm(true);
      return;
    }

    const rec = env.record;
    setManualLedgerId(env.ledgerId);
    setManualChangeId(rec.changeId || env.recordId);
    setManualRepo(rec.repository || 'identity-service');
    setManualTitle(rec.title || '');
    setManualPaths((rec.changedPaths || []).join(', '));
    setManualJiraKeys((rec.linkedJiraKeys || []).join(', '));
    setManualMergedAt(rec.mergedAt || new Date().toISOString().slice(0, 19) + 'Z');
    setManualExceptionId(rec.exceptionId || '');
    setManualSourceUrl(rec.provenance.sourceUrl || '');

    if (rec.approvals === undefined) {
      setManualApprovalMode('omit');
    } else if (rec.approvals.length === 0) {
      setManualApprovalMode('none');
    } else {
      setManualApprovalMode('approved');
      setManualApprovalBy(rec.approvals[0]?.by || 'priya-sec');
      setManualApprovalGroup(rec.approvals[0]?.group || 'security-reviewers');
      setManualApprovalAt(rec.approvals[0]?.at || '');
    }

    if (!rec.checks || rec.checks.length === 0) {
      setManualCheckMode('omit');
      setManualCheckName('ci-security');
    } else {
      setManualCheckMode(rec.checks[0]?.status || 'pass');
      setManualCheckName(rec.checks[0]?.name || 'ci-security');
    }

    setShowManualForm(true);
  };

  const handleSaveManualRecord = async (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !manualLedgerId.trim() ||
      !manualChangeId.trim() ||
      !manualRepo.trim() ||
      !manualTitle.trim()
    ) {
      onBanner({
        tone: 'warning',
        text: 'Ledger ID, Change ID, Repository, and Title are required.',
      });
      return;
    }

    const changedPaths = manualPaths
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    const linkedJiraKeys = manualJiraKeys
      .split(',')
      .map((k) => k.trim().toUpperCase())
      .filter(Boolean);

    const recordPayload: Record<string, unknown> = {
      kind: 'change',
      changeId: manualChangeId.trim(),
      repository: manualRepo.trim(),
      title: manualTitle.trim(),
      changedPaths,
      linkedJiraKeys,
    };

    if (manualMergedAt.trim()) recordPayload.mergedAt = manualMergedAt.trim();
    if (manualExceptionId.trim()) recordPayload.exceptionId = manualExceptionId.trim();
    if (manualSourceUrl.trim()) recordPayload.sourceUrl = manualSourceUrl.trim();

    if (manualApprovalMode === 'none') {
      recordPayload.approvals = [];
    } else if (manualApprovalMode === 'approved') {
      recordPayload.approvals = [
        {
          by: manualApprovalBy.trim() || 'sec-reviewer',
          group: manualApprovalGroup.trim() || undefined,
          at: manualApprovalAt.trim() || undefined,
        },
      ];
    }

    if (manualCheckMode !== 'omit') {
      recordPayload.checks = [
        {
          name: manualCheckName.trim() || 'ci-security',
          status: manualCheckMode,
        },
      ];
    }

    setLedgerBusy('manual');
    const res = await callResolver<LedgerRecordEnvelope>('upsertManualLedgerRecord', {
      ledgerId: manualLedgerId.trim(),
      record: recordPayload,
    });
    setLedgerBusy(null);

    if (!res.ok) {
      onBanner({
        tone: 'error',
        text: `Could not save manual record: ${res.error.message}`,
      });
      return;
    }

    setShowManualForm(false);
    onBanner({
      tone: 'success',
      text: `Saved "${res.data.recordId}" in "${res.data.ledgerId}" (mode: manual, edited by ${res.data.record.provenance.editedBy ?? 'you'}). Run Live Recheck on C2 controls to see the diff.`,
    });
    await onReloadLedger(selectedLedgerFilter || undefined);
  };

  const handleDeleteLedgerRecord = async (ledgerId: string, recordId: string) => {
    setLedgerBusy('delete');
    const res = await callResolver<{ deleted: boolean }>('deleteLedgerRecord', {
      ledgerId,
      recordId,
    });
    setLedgerBusy(null);
    if (!res.ok) {
      onBanner({ tone: 'error', text: `Delete failed: ${res.error.message}` });
      return;
    }
    onBanner({
      tone: 'success',
      text: `Deleted "${recordId}" from ledger "${ledgerId}".`,
    });
    await onReloadLedger(selectedLedgerFilter || undefined);
  };

  const handleDeleteLedger = async (ledgerId: string) => {
    setLedgerBusy('delete');
    const res = await callResolver<{ deletedCount: number }>('deleteLedger', { ledgerId });
    setLedgerBusy(null);
    setConfirmDeleteLedgerId(null);
    if (!res.ok) {
      onBanner({ tone: 'error', text: `Delete ledger failed: ${res.error.message}` });
      return;
    }
    if (selectedLedgerFilter === ledgerId) {
      onSelectLedgerFilter('');
    }
    onBanner({
      tone: 'success',
      text: `Deleted ledger "${ledgerId}" (${res.data.deletedCount} record(s)).`,
    });
    await onReloadLedger();
  };

  return (
    <section className="ct-section">
      {/* Ledger Summaries */}
      <div className="ct-card">
        <div className="ct-card-head">
          <div>
            <h2>User-Owned Evidence Ledger</h2>
            <p className="ct-small ct-muted">
              Import PR / code change or quarterly access-review JSON/CSV bundles, or enter records
              manually. Imported and manual evidence caps control confidence at{' '}
              <strong>Moderate</strong> transparently.
            </p>
          </div>
          <div className="ct-btn-row">
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              onClick={() => void onReloadLedger(selectedLedgerFilter || undefined)}
            >
              Refresh
            </button>
            <button
              type="button"
              className="ct-btn ct-btn-primary"
              onClick={() => openManualEditorForRecord()}
            >
              + Add Manual PR / Change
            </button>
          </div>
        </div>

        {loadingLedger ? (
          <p className="ct-muted">Loading evidence ledgers...</p>
        ) : ledgers.length === 0 ? (
          <p className="ct-muted ct-small">
            No evidence ledgers yet. Import a JSON/CSV batch or add a manual change record below.
          </p>
        ) : (
          <div className="ct-chip-row">
            <button
              type="button"
              className={`ct-btn ct-btn-xs ${
                selectedLedgerFilter === '' ? 'ct-btn-primary' : 'ct-btn-secondary'
              }`}
              onClick={() => {
                onSelectLedgerFilter('');
                void onReloadLedger();
              }}
            >
              All Ledgers ({ledgers.reduce((s, l) => s + l.recordCount, 0)})
            </button>
            {ledgers.map((l) => (
              <div key={l.ledgerId} className="ct-ledger-chip">
                <button
                  type="button"
                  className={`ct-btn ct-btn-xs ${
                    selectedLedgerFilter === l.ledgerId
                      ? 'ct-btn-primary'
                      : 'ct-btn-secondary'
                  }`}
                  onClick={() => {
                    onSelectLedgerFilter(l.ledgerId);
                    void onReloadLedger(l.ledgerId);
                  }}
                >
                  {l.ledgerId} ({l.recordCount}) · {l.modes.join('/')}
                </button>
                {confirmDeleteLedgerId === l.ledgerId ? (
                  <>
                    <button
                      type="button"
                      className="ct-btn ct-btn-danger ct-btn-xs"
                      disabled={ledgerBusy === 'delete'}
                      onClick={() => void handleDeleteLedger(l.ledgerId)}
                    >
                      Confirm
                    </button>
                    <button
                      type="button"
                      className="ct-btn-link"
                      onClick={() => setConfirmDeleteLedgerId(null)}
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="ct-btn-link"
                    onClick={() => setConfirmDeleteLedgerId(l.ledgerId)}
                  >
                    Delete
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Manual PR / Change Editor Form */}
      {showManualForm && (
        <form
          className="ct-card ct-plan-box"
          onSubmit={(e) => void handleSaveManualRecord(e)}
        >
          <div className="ct-card-head">
            <div>
              <h3>Manual PR / Change Evidence Editor</h3>
              <p className="ct-small ct-muted">
                Saving stamps <code>provenance.mode = manual</code> with your name and
                timestamp.
              </p>
            </div>
            <button
              type="button"
              className="ct-btn-link"
              onClick={() => setShowManualForm(false)}
            >
              Close
            </button>
          </div>

          <div className="ct-form-grid">
            <label className="ct-field">
              <span>Ledger ID</span>
              <input
                type="text"
                required
                value={manualLedgerId}
                onChange={(e) => setManualLedgerId(e.target.value)}
                placeholder="auth-changes"
              />
            </label>

            <label className="ct-field">
              <span>Change / PR ID</span>
              <input
                type="text"
                required
                value={manualChangeId}
                onChange={(e) => setManualChangeId(e.target.value)}
                placeholder="PR-102"
              />
            </label>

            <label className="ct-field">
              <span>Repository</span>
              <input
                type="text"
                required
                value={manualRepo}
                onChange={(e) => setManualRepo(e.target.value)}
                placeholder="identity-service"
              />
            </label>

            <label className="ct-field">
              <span>Merged At (ISO-8601)</span>
              <input
                type="text"
                value={manualMergedAt}
                onChange={(e) => setManualMergedAt(e.target.value)}
                placeholder="2026-12-17T10:00:00Z"
              />
            </label>

            <label className="ct-field ct-field-full">
              <span>Change Title</span>
              <input
                type="text"
                required
                value={manualTitle}
                onChange={(e) => setManualTitle(e.target.value)}
                placeholder="e.g. Harden OAuth session cookie verification"
              />
            </label>

            <label className="ct-field">
              <span>Changed Paths (comma-separated)</span>
              <input
                type="text"
                value={manualPaths}
                onChange={(e) => setManualPaths(e.target.value)}
                placeholder="auth/login.ts, identity/token.ts"
              />
            </label>

            <label className="ct-field">
              <span>Linked Jira Issue Keys (comma-separated)</span>
              <input
                type="text"
                value={manualJiraKeys}
                onChange={(e) => setManualJiraKeys(e.target.value)}
                placeholder="KAN-1, KAN-2"
              />
            </label>

            <label className="ct-field">
              <span>Approval Evidence (Four-Outcome Fidelity)</span>
              <select
                value={manualApprovalMode}
                onChange={(e) =>
                  setManualApprovalMode(e.target.value as ApprovalFormMode)
                }
              >
                <option value="approved">Approved by reviewer (pass / timing check)</option>
                <option value="none">Explicitly 0 approvals (fail R10)</option>
                <option value="omit">Approval evidence absent (unknown R10/R11)</option>
              </select>
            </label>

            <label className="ct-field">
              <span>CI Security Check Status</span>
              <select
                value={manualCheckMode}
                onChange={(e) => setManualCheckMode(e.target.value as CheckFormMode)}
              >
                <option value="pass">Passed</option>
                <option value="fail">Failed</option>
                <option value="pending">Pending (unknown)</option>
                <option value="omit">Absent (unknown)</option>
              </select>
            </label>

            {manualApprovalMode === 'approved' && (
              <>
                <label className="ct-field">
                  <span>Reviewer Name</span>
                  <input
                    type="text"
                    value={manualApprovalBy}
                    onChange={(e) => setManualApprovalBy(e.target.value)}
                    placeholder="priya-sec"
                  />
                </label>
                <label className="ct-field">
                  <span>Reviewer Group</span>
                  <input
                    type="text"
                    value={manualApprovalGroup}
                    onChange={(e) => setManualApprovalGroup(e.target.value)}
                    placeholder="security-reviewers"
                  />
                </label>
                <label className="ct-field">
                  <span>Approved At (ISO-8601)</span>
                  <input
                    type="text"
                    value={manualApprovalAt}
                    onChange={(e) => setManualApprovalAt(e.target.value)}
                    placeholder="2026-12-17T09:00:00Z"
                  />
                </label>
              </>
            )}

            {manualCheckMode !== 'omit' && (
              <label className="ct-field">
                <span>CI Check Name</span>
                <input
                  type="text"
                  value={manualCheckName}
                  onChange={(e) => setManualCheckName(e.target.value)}
                  placeholder="ci-security"
                />
              </label>
            )}

            <label className="ct-field">
              <span>Referenced Exception ID (optional)</span>
              <input
                type="text"
                value={manualExceptionId}
                onChange={(e) => setManualExceptionId(e.target.value)}
                placeholder="EXC-..."
              />
            </label>

            <label className="ct-field">
              <span>Source URL (optional, https://...)</span>
              <input
                type="url"
                value={manualSourceUrl}
                onChange={(e) => setManualSourceUrl(e.target.value)}
                placeholder="https://bitbucket.org/org/repo/pull-requests/101"
              />
            </label>
          </div>

          <div className="ct-btn-row ct-mt-12">
            <button
              type="submit"
              className="ct-btn ct-btn-primary"
              disabled={ledgerBusy !== null}
            >
              {ledgerBusy === 'manual' ? 'Saving...' : 'Save Manual Evidence Record'}
            </button>
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              onClick={() => setShowManualForm(false)}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* JSON / CSV Batch Importer (F11 / WP27) */}
      <form className="ct-card" onSubmit={(e) => void handleImportLedgerBatch(e)}>
        <div className="ct-card-head">
          <div>
            <h3>Import Evidence Batch (JSON or CSV)</h3>
            <p className="ct-small ct-muted">
              Paste or upload a JSON array or RFC-4180 CSV of pull requests (C2) or system access
              reviews (C5). Invalid batches are rejected atomically with row-level errors before
              writing.
            </p>
          </div>
          <div className="ct-btn-row">
            <button
              type="button"
              className={`ct-btn ct-btn-xs ${
                importFormat === 'json' ? 'ct-btn-primary' : 'ct-btn-secondary'
              }`}
              onClick={() => setImportFormat('json')}
            >
              JSON Format
            </button>
            <button
              type="button"
              className={`ct-btn ct-btn-xs ${
                importFormat === 'csv' ? 'ct-btn-primary' : 'ct-btn-secondary'
              }`}
              onClick={() => setImportFormat('csv')}
            >
              CSV Format
            </button>
            {importFormat === 'json' ? (
              <button
                type="button"
                className="ct-btn ct-btn-secondary ct-btn-xs"
                onClick={handleInsertExamplePrBatch}
              >
                Insert Example PR JSON
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary ct-btn-xs"
                  onClick={handleInsertExamplePrCsv}
                >
                  Insert PR CSV
                </button>
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary ct-btn-xs"
                  onClick={handleInsertExampleAccessReviewCsv}
                >
                  Insert C5 Access Review CSV
                </button>
              </>
            )}
          </div>
        </div>

        <div className="ct-form-grid">
          <label className="ct-field">
            <span>Target Ledger ID</span>
            <input
              type="text"
              required
              value={importLedgerId}
              onChange={(e) => setImportLedgerId(e.target.value)}
              placeholder={
                importFormat === 'csv' ? 'quarterly-access-reviews' : 'auth-changes'
              }
            />
          </label>

          <label className="ct-field">
            <span>Upload .json or .csv File (optional)</span>
            <input
              type="file"
              accept=".json,.csv,.txt,application/json,text/csv"
              onChange={handleUploadLedgerFile}
            />
          </label>

          {importFormat === 'json' ? (
            <label className="ct-field ct-field-full">
              <span>JSON Payload</span>
              <textarea
                rows={7}
                value={importJsonText}
                onChange={(e) => setImportJsonText(e.target.value)}
                placeholder='[{"changeId":"PR-101","repository":"identity-service","title":"...","changedPaths":["auth/login.ts"],"linkedJiraKeys":["KAN-1"],"approvals":[]}]'
              />
            </label>
          ) : (
            <label className="ct-field ct-field-full">
              <span>
                CSV Payload (approvals: blank = unknown, <code>none</code> = 0 approvals, or{' '}
                <code>user|group|isoTime</code>)
              </span>
              <textarea
                rows={7}
                value={importCsvText}
                onChange={(e) => setImportCsvText(e.target.value)}
                placeholder="kind,recordId,recordType,subject,occurredAt,reviewer,status"
              />
            </label>
          )}
        </div>

        <div className="ct-btn-row ct-mt-12">
          <button
            type="submit"
            className="ct-btn ct-btn-primary"
            disabled={
              ledgerBusy !== null ||
              !(importFormat === 'csv' ? importCsvText.trim() : importJsonText.trim())
            }
          >
            {ledgerBusy === 'import'
              ? 'Importing...'
              : `Validate & Import ${importFormat.toUpperCase()}`}
          </button>
        </div>
      </form>

      {/* Stored Ledger Records Table */}
      <div className="ct-card">
        <h3>
          Stored Ledger Records ({ledgerRecords.length})
          {selectedLedgerFilter ? ` — ${selectedLedgerFilter}` : ''}
        </h3>
        {ledgerRecords.length === 0 ? (
          <p className="ct-muted ct-small">No records in this view yet.</p>
        ) : (
          <div className="ct-table-wrap">
            <table className="ct-table">
              <thead>
                <tr>
                  <th>Record</th>
                  <th>Repository &amp; Paths</th>
                  <th>Linked Jira Keys</th>
                  <th>Approvals &amp; Checks</th>
                  <th>Provenance</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {ledgerRecords.map((env) => {
                  const rec = env.record;
                  return (
                    <tr key={`${env.ledgerId}:${env.recordId}`}>
                      <td>
                        <div className="ct-bold">{env.recordId}</div>
                        <div className="ct-small ct-muted">
                          {rec.title ?? rec.subject ?? '—'}
                        </div>
                        <div className="ct-small ct-muted">Ledger: {env.ledgerId}</div>
                      </td>
                      <td className="ct-small">
                        <div>
                          <strong>{rec.repository ?? rec.recordType ?? '—'}</strong>
                        </div>
                        {rec.changedPaths && rec.changedPaths.length > 0 && (
                          <div className="ct-muted">{rec.changedPaths.join(', ')}</div>
                        )}
                      </td>
                      <td className="ct-small">
                        {rec.linkedJiraKeys && rec.linkedJiraKeys.length > 0 ? (
                          rec.linkedJiraKeys.join(', ')
                        ) : (
                          <span className="ct-text-fail">None</span>
                        )}
                      </td>
                      <td className="ct-small">
                        {rec.kind === 'change' ? (
                          <>
                            <div>
                              Approvals:{' '}
                              {rec.approvals === undefined ? (
                                <span className="ct-text-warn">Absent (unknown)</span>
                              ) : rec.approvals.length === 0 ? (
                                <span className="ct-text-fail">0 (fail)</span>
                              ) : (
                                rec.approvals
                                  .map((a) => `${a.by}${a.group ? ` (${a.group})` : ''}`)
                                  .join(', ')
                              )}
                            </div>
                            <div className="ct-muted">
                              Checks:{' '}
                              {rec.checks && rec.checks.length > 0
                                ? rec.checks.map((c) => `${c.name}:${c.status}`).join(', ')
                                : 'Absent (unknown)'}
                            </div>
                          </>
                        ) : (
                          <span>{rec.occurredAt ? formatDateTime(rec.occurredAt) : '—'}</span>
                        )}
                      </td>
                      <td>
                        <div className="ct-badge-row" style={{ marginTop: 0 }}>
                          <span
                            className={`ct-pill ${
                              rec.provenance.mode === 'manual'
                                ? 'ct-pill-warn'
                                : 'ct-pill-neutral'
                            }`}
                          >
                            {rec.provenance.mode}
                          </span>
                          {(rec.provenance.displayTags ?? []).map((tag) => (
                            <span key={tag} className="ct-pill ct-state-blocked">
                              {tag}
                            </span>
                          ))}
                        </div>
                        {rec.provenance.editedBy && (
                          <div className="ct-small ct-muted ct-mt-4">
                            By {rec.provenance.editedBy}
                          </div>
                        )}
                        <div className="ct-small ct-muted">
                          {formatDateTime(
                            rec.provenance.lastEditedAt ?? rec.provenance.capturedAt
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="ct-btn-row">
                          {rec.kind === 'change' && (
                            <button
                              type="button"
                              className="ct-btn ct-btn-secondary ct-btn-xs"
                              onClick={() => openManualEditorForRecord(env)}
                            >
                              Edit
                            </button>
                          )}
                          <button
                            type="button"
                            className="ct-btn-link"
                            disabled={ledgerBusy === 'delete'}
                            onClick={() =>
                              void handleDeleteLedgerRecord(env.ledgerId, env.recordId)
                            }
                          >
                            Delete
                          </button>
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
    </section>
  );
}

// ============================================================================
// 3. AuditTab (F14 Monthly-Partitioned Tenant Audit Trail)
// ============================================================================

export interface AuditTabProps {
  controls: ControlOverviewItem[];
  auditEvents: AuditEvent[];
  auditControlFilter: string;
  onChangeControlFilter: (controlId: string) => void;
  onReloadAudit: (controlId?: string) => Promise<void>;
  onBanner: (banner: BannerMessage) => void;
}

export function AuditTab({
  controls,
  auditEvents,
  auditControlFilter,
  onChangeControlFilter,
  onReloadAudit,
  onBanner,
}: AuditTabProps): React.ReactElement {
  const [exportedAuditJson, setExportedAuditJson] = useState<string | null>(null);

  const handleExportAudit = async () => {
    const res = await callResolver<{ filename: string; json: string }>(
      'exportAuditJson',
      auditControlFilter ? { controlId: auditControlFilter } : {}
    );
    if (!res.ok) {
      onBanner({ tone: 'error', text: `Audit export failed: ${res.error.message}` });
      return;
    }
    setExportedAuditJson(res.data.json);
    triggerFileDownload(res.data.filename, res.data.json, 'application/json');
  };

  return (
    <section className="ct-section">
      <div className="ct-card">
        <div className="ct-card-head">
          <h2>Tenant Audit Trail</h2>
          <div className="ct-btn-row">
            <select
              value={auditControlFilter}
              onChange={(e) => {
                const val = e.target.value;
                onChangeControlFilter(val);
                void onReloadAudit(val || undefined);
              }}
            >
              <option value="">All controls</option>
              {controls.map((c) => (
                <option key={c.control.id} value={c.control.id}>
                  {c.control.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              onClick={() => void onReloadAudit(auditControlFilter || undefined)}
            >
              Refresh
            </button>
            <button
              type="button"
              className="ct-btn ct-btn-primary"
              onClick={() => void handleExportAudit()}
            >
              Export JSON
            </button>
          </div>
        </div>

        {auditEvents.length === 0 ? (
          <p className="ct-muted">No audit events recorded yet.</p>
        ) : (
          <div className="ct-table-wrap">
            <table className="ct-table">
              <thead>
                <tr>
                  <th>Timestamp</th>
                  <th>Event</th>
                  <th>Actor</th>
                  <th>Control</th>
                  <th>Target</th>
                </tr>
              </thead>
              <tbody>
                {auditEvents.map((ev) => (
                  <tr key={ev.id}>
                    <td className="ct-small">{formatDateTime(ev.at)}</td>
                    <td>
                      <span className="ct-pill ct-pill-neutral">{ev.type}</span>
                    </td>
                    <td className="ct-small">{ev.actor}</td>
                    <td className="ct-small">{ev.controlId ?? '—'}</td>
                    <td className="ct-small">{ev.target ?? ev.evaluationId ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {exportedAuditJson && (
          <div className="ct-mt-12">
            <div className="ct-card-head">
              <h3>Exported Audit JSON</h3>
              <button
                type="button"
                className="ct-btn-link"
                onClick={() => setExportedAuditJson(null)}
              >
                Hide
              </button>
            </div>
            <pre className="ct-pre ct-pre-scroll">{exportedAuditJson}</pre>
          </div>
        )}
      </div>
    </section>
  );
}