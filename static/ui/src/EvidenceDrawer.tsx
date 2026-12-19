/**
 * ControlTrace v3 — Evidence Inspection Drawer (WP13C2 / F06)
 *
 * Slide-over inspection drawer opened from any record row or finding on the
 * Control Detail screen. Satisfies Section 10 (F06) & Section 14.3–14.5:
 * - Provenance mode chip (Live / Imported / Manual), system & sourceId,
 *   display-only tags (e.g., "Sample data"), captured/edited timestamps,
 *   editor identity, and clickable source URL via `@forge/bridge` router.
 * - Normalized record fields tailored per evidence kind (`jira_issue`,
 *   `confluence_page`, `change`, `ledger`), including compared values such as
 *   approval timestamp vs. merge timestamp and Jira issue links.
 * - Per-rule CheckResult breakdown with Pass / Fail / Unknown / N/A / Excepted
 *   labels (icon + text, never color alone) and deterministic reason sentences.
 * - Dedicated "Missing or Contradictory Evidence" callout explaining `unknown`
 *   checks, unreadable fields (`fieldsReadable === false`), absent approval
 *   metadata, or `source_consistency` conflicts from the drawer alone.
 * - Accessible modal dialog with `Escape` key & backdrop dismissal.
 */

import React, { useEffect, useMemo } from 'react';
import { router } from '@forge/bridge';

// ============================================================================
// 1. Exported Structural Contracts (Compatible with App.tsx & Domain Types)
// ============================================================================

export type DrawerOutcome = 'pass' | 'fail' | 'unknown' | 'not_applicable';
export type DrawerSeverity = 'low' | 'medium' | 'high' | 'critical';

export interface DrawerSourceLink {
  label: string;
  url?: string;
  system: string;
  sourceId: string;
}

export interface DrawerCheckResult {
  ruleId: string;
  ruleType: string;
  recordId: string;
  status: DrawerOutcome;
  severity: DrawerSeverity;
  reason: string;
  excepted?: boolean;
  exceptionId?: string;
  refs: DrawerSourceLink[];
}

export interface DrawerFinding {
  key: string;
  ruleId: string;
  ruleType: string;
  recordId: string;
  severity: DrawerSeverity;
  title: string;
  explanation: string;
  status: string;
  refs: DrawerSourceLink[];
  humanReviewRequired: boolean;
  uncertaintyNote?: string;
  excepted?: boolean;
  reopenedReason?: string;
}

export interface DrawerTriageDecision {
  findingKey: string;
  decision: string;
  reason?: string;
  expiresAt?: string;
  owner?: string;
  decidedBy: string;
  decidedAt: string;
}

export interface DrawerJiraLink {
  type: string;
  direction: 'in' | 'out';
  key: string;
  issueType?: string;
  createdAt?: string;
  statusCategory?: string;
}

export interface DrawerChangeApproval {
  by: string;
  group?: string;
  at?: string;
}

export interface DrawerChangeCheck {
  name: string;
  status: 'pass' | 'fail' | 'pending';
  at?: string;
}

export interface DrawerEvidenceRecord {
  id: string;
  kind: string;
  // Jira issue fields
  key?: string;
  projectKey?: string;
  issueType?: string;
  summary?: string;
  status?: string;
  statusCategory?: string;
  priority?: string;
  labels?: string[];
  components?: string[];
  assignee?: string;
  reporter?: string;
  dueDate?: string;
  createdAt?: string;
  resolvedAt?: string;
  updatedAt?: string;
  links?: DrawerJiraLink[];
  fields?: Record<string, string | number | boolean | string[] | null | undefined>;
  fieldsReadable?: Record<string, boolean>;
  // Confluence page fields
  pageId?: string;
  title?: string;
  spaceKey?: string;
  ownerAccountId?: string;
  ownerLabel?: string;
  lastUpdatedAt?: string;
  versionNumber?: number;
  excerpt?: string;
  // Change / PR fields
  repository?: string;
  changeId?: string;
  author?: string;
  changedPaths?: string[];
  linkedJiraKeys?: string[];
  approvals?: DrawerChangeApproval[];
  checks?: DrawerChangeCheck[];
  mergedAt?: string;
  exceptionId?: string;
  // Generic ledger fields
  recordType?: string;
  subject?: string;
  occurredAt?: string;
  attributes?: Record<string, string | number | boolean | string[]>;
  // Provenance
  provenance: {
    mode: 'live' | 'imported' | 'manual';
    system: string;
    sourceId: string;
    sourceUrl?: string;
    capturedAt: string;
    lastEditedAt?: string;
    editedBy?: string;
    displayTags?: string[];
  };
}

export interface EvidenceDrawerProps {
  /** Selected evidence record to inspect (null keeps drawer closed). */
  record: DrawerEvidenceRecord | null;
  /** All CheckResults from the active evaluation; drawer filters to this record. */
  checks: DrawerCheckResult[];
  /** All Findings from the active evaluation; drawer filters to this record. */
  findings: DrawerFinding[];
  /** Saved triage decisions keyed by `findingKey`. */
  triage: Record<string, DrawerTriageDecision>;
  /** Close handler. */
  onClose: () => void;
  /** Optional handoff to open inline triage for a finding on Control Detail. */
  onSelectFindingForTriage?: (finding: DrawerFinding) => void;
}

// ============================================================================
// 2. Formatting & Outcome Helpers
// ============================================================================

const OUTCOME_BADGE: Record<DrawerOutcome, { icon: string; label: string }> = {
  pass: { icon: '✓', label: 'Pass' },
  fail: { icon: '✕', label: 'Fail' },
  unknown: { icon: '?', label: 'Unknown' },
  not_applicable: { icon: '—', label: 'N/A' },
};

function formatDateTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}

function formatTimingComparison(approvalAt?: string, mergedAt?: string): string {
  if (!approvalAt && !mergedAt) return 'Both approval and merge timestamps missing';
  if (!approvalAt) return 'Approval timestamp missing (unknown)';
  if (!mergedAt) return 'Merge timestamp missing (unknown)';
  const aMs = Date.parse(approvalAt);
  const mMs = Date.parse(mergedAt);
  if (Number.isNaN(aMs) || Number.isNaN(mMs)) return 'Unparseable timestamp';
  const diffMinutes = Math.round((mMs - aMs) / 60000);
  if (diffMinutes >= 0) {
    return `Approved ${diffMinutes} min before merge`;
  }
  return `Approved ${Math.abs(diffMinutes)} min AFTER merge`;
}

async function openExternalUrl(url?: string): Promise<void> {
  if (!url) return;
  try {
    await router.open(url);
  } catch {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

function recordDisplayTitle(rec: DrawerEvidenceRecord): string {
  return (
    rec.key ||
    rec.changeId ||
    rec.pageId ||
    rec.provenance.sourceId ||
    rec.id
  );
}

function recordSubtitle(rec: DrawerEvidenceRecord): string {
  return rec.summary || rec.title || rec.subject || rec.kind;
}

// ============================================================================
// 3. EvidenceDrawer Component
// ============================================================================

export function EvidenceDrawer({
  record,
  checks,
  findings,
  triage,
  onClose,
  onSelectFindingForTriage,
}: EvidenceDrawerProps): React.ReactElement | null {
  // Close on Escape key for keyboard accessibility
  useEffect(() => {
    if (!record) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [record, onClose]);

  const recordChecks = useMemo(() => {
    if (!record) return [];
    const targetId = record.id.toUpperCase();
    return checks.filter((c) => c.recordId.toUpperCase() === targetId);
  }, [checks, record]);

  const recordFindings = useMemo(() => {
    if (!record) return [];
    const targetId = record.id.toUpperCase();
    return findings.filter((f) => f.recordId.toUpperCase() === targetId);
  }, [findings, record]);

  const missingOrContradictoryNotes = useMemo(() => {
    if (!record) return [];
    const notes: string[] = [];

    // 1. Unreadable fields explicitly flagged by adapters
    if (record.fieldsReadable) {
      const unreadable = Object.entries(record.fieldsReadable)
        .filter(([, readable]) => readable === false)
        .map(([field]) => field);
      if (unreadable.length > 0) {
        notes.push(
          `Unreadable field(s) in source system (${unreadable.join(', ')}): evaluated as Unknown rather than Fail or Pass.`
        );
      }
    }

    // 2. Absent change approval / check structures
    if (record.kind === 'change') {
      if (record.approvals === undefined) {
        notes.push(
          'Approval metadata was absent from this change record; reviewer approval rules return Unknown, never Pass.'
        );
      } else if (record.approvals.some((a) => !a.at)) {
        notes.push(
          'One or more approvals lack a timestamp, so approval-before-merge timing cannot be proven.'
        );
      }
      if (!record.checks || record.checks.length === 0) {
        notes.push('Automated CI check statuses were not present on this record.');
      }
    }

    // 3. Unknown checks and consistency conflicts
    for (const chk of recordChecks) {
      if (chk.status === 'unknown') {
        notes.push(`Rule ${chk.ruleId} (${chk.ruleType}) returned Unknown: ${chk.reason}`);
      } else if (chk.status === 'fail' && chk.ruleType === 'source_consistency') {
        notes.push(`Contradictory sources detected (${chk.ruleId}): ${chk.reason}`);
      }
    }

    return notes;
  }, [record, recordChecks]);

  if (!record) return null;

  const displayTags = record.provenance.displayTags ?? [];
  const hasSampleTag = displayTags.some((t) => t.toLowerCase().includes('sample'));
  const passCount = recordChecks.filter((c) => c.status === 'pass').length;
  const failCount = recordChecks.filter((c) => c.status === 'fail' && !c.excepted).length;
  const unknownCount = recordChecks.filter((c) => c.status === 'unknown').length;
  const exceptedCount = recordChecks.filter((c) => Boolean(c.excepted)).length;

  return (
    <div
      className="ct-dr-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <style>{DRAWER_STYLES}</style>
      <aside
        className="ct-dr-panel"
        role="dialog"
        aria-modal="true"
        aria-label={`Evidence details for ${recordDisplayTitle(record)}`}
      >
        {/* Sticky Drawer Header */}
        <div className="ct-dr-header">
          <div className="ct-dr-header-main">
            <div className="ct-dr-kicker">
              Evidence Inspection · {record.kind.replace('_', ' ')}
            </div>
            <h2 className="ct-dr-title">{recordDisplayTitle(record)}</h2>
            <p className="ct-dr-subtitle">{recordSubtitle(record)}</p>

            <div className="ct-dr-badge-row">
              <span className={`ct-dr-pill ct-dr-mode-${record.provenance.mode}`}>
                {record.provenance.mode === 'live'
                  ? '● Live'
                  : record.provenance.mode === 'imported'
                    ? '◆ Imported'
                    : '✎ Manual'}{' '}
                · {record.provenance.system}
              </span>
              {displayTags.map((tag) => (
                <span key={tag} className="ct-dr-pill ct-dr-tag-sample">
                  {tag}
                </span>
              ))}
              {record.provenance.sourceUrl && (
                <button
                  type="button"
                  className="ct-dr-link"
                  onClick={() => void openExternalUrl(record.provenance.sourceUrl)}
                >
                  Open in {record.provenance.system} ↗
                </button>
              )}
            </div>
          </div>

          <button
            type="button"
            className="ct-dr-close"
            aria-label="Close evidence drawer"
            onClick={onClose}
          >
            ✕ Close
          </button>
        </div>

        {/* Scrollable Drawer Body */}
        <div className="ct-dr-body">
          {/* Honest Provenance Callouts (Section 14.4 Copy Deck) */}
          {record.provenance.mode === 'imported' && (
            <div className="ct-dr-callout ct-dr-callout-info">
              Imported evidence: not read live from the source system. Confidence is capped at
              moderate.
            </div>
          )}
          {record.provenance.mode === 'manual' && (
            <div className="ct-dr-callout ct-dr-callout-warn">
              Manually entered by{' '}
              <strong>{record.provenance.editedBy || 'a workspace user'}</strong> on{' '}
              <strong>
                {formatDateTime(record.provenance.lastEditedAt || record.provenance.capturedAt)}
              </strong>
              . Not read from the source system.
            </div>
          )}
          {hasSampleTag && (
            <div className="ct-dr-callout ct-dr-callout-purple">
              Sample data: these records were created by the Sample Pack. They are evaluated by the
              same engine as your own data.
            </div>
          )}

          {/* Missing or Contradictory Evidence Section */}
          {missingOrContradictoryNotes.length > 0 && (
            <section className="ct-dr-section ct-dr-section-warn">
              <h3 className="ct-dr-section-title">Missing or Contradictory Evidence</h3>
              <ul className="ct-dr-list">
                {missingOrContradictoryNotes.map((note, idx) => (
                  <li key={idx}>{note}</li>
                ))}
              </ul>
            </section>
          )}

          {/* Per-Rule Evaluation Results */}
          <section className="ct-dr-section">
            <div className="ct-dr-section-head">
              <h3 className="ct-dr-section-title">
                Rule Evaluation Breakdown ({recordChecks.length})
              </h3>
              <div className="ct-dr-counts">
                <span className="ct-dr-text-pass">{passCount} pass</span> ·{' '}
                <span className="ct-dr-text-fail">{failCount} fail</span> ·{' '}
                <span className="ct-dr-text-warn">{unknownCount} unknown</span>
                {exceptedCount > 0 ? ` · ${exceptedCount} excepted` : ''}
              </div>
            </div>

            {recordChecks.length === 0 ? (
              <p className="ct-dr-muted ct-dr-small">
                This record was collected in scope but did not trigger individual rule checks
                (e.g., filtered out of the control population or resolved solely as a cross-system
                reference).
              </p>
            ) : (
              <div className="ct-dr-check-list">
                {recordChecks.map((chk, idx) => {
                  const badge = OUTCOME_BADGE[chk.status];
                  const matchedFinding = recordFindings.find(
                    (f) => f.ruleId === chk.ruleId && f.recordId === chk.recordId
                  );
                  const savedTriage = matchedFinding ? triage[matchedFinding.key] : undefined;

                  return (
                    <div key={`${chk.ruleId}-${idx}`} className="ct-dr-check-card">
                      <div className="ct-dr-badge-row">
                        <span
                          className={`ct-dr-pill ${
                            chk.excepted ? 'ct-dr-out-pass' : `ct-dr-out-${chk.status}`
                          }`}
                        >
                          {chk.excepted ? '✓ Excepted' : `${badge.icon} ${badge.label}`}
                        </span>
                        <span className={`ct-dr-pill ct-dr-sev-${chk.severity}`}>
                          {chk.severity}
                        </span>
                        <strong className="ct-dr-small">{chk.ruleType}</strong>
                        <code className="ct-dr-code">{chk.ruleId}</code>
                      </div>

                      <p className="ct-dr-reason">{chk.reason}</p>

                      {chk.exceptionId && (
                        <div className="ct-dr-small ct-dr-text-pass">
                          Exception ID: <code>{chk.exceptionId}</code>
                        </div>
                      )}

                      {matchedFinding && (
                        <div className="ct-dr-finding-bar">
                          <span className="ct-dr-small ct-dr-muted">
                            Finding status: <strong>{matchedFinding.status}</strong>
                            {savedTriage
                              ? ` · Triage: ${savedTriage.decision}${
                                  savedTriage.expiresAt ? ` (exp ${savedTriage.expiresAt})` : ''
                                }`
                              : ''}
                          </span>
                          {onSelectFindingForTriage && (
                            <button
                              type="button"
                              className="ct-dr-link"
                              onClick={() => {
                                onClose();
                                onSelectFindingForTriage(matchedFinding);
                              }}
                            >
                              Triage Finding →
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Normalized Record Fields & Compared Values */}
          <section className="ct-dr-section">
            <h3 className="ct-dr-section-title">Normalized Evidence Fields</h3>

            {record.kind === 'jira_issue' && (
              <div className="ct-dr-kv-grid">
                <KvRow label="Issue Key" value={record.key} />
                <KvRow label="Project" value={record.projectKey} />
                <KvRow label="Issue Type" value={record.issueType} />
                <KvRow
                  label="Status"
                  value={
                    record.status
                      ? `${record.status}${
                          record.statusCategory ? ` (${record.statusCategory})` : ''
                        }`
                      : undefined
                  }
                />
                <KvRow label="Priority" value={record.priority ?? 'None'} />
                <KvRow label="Assignee" value={record.assignee ?? 'Unassigned'} />
                <KvRow label="Reporter" value={record.reporter} />
                <KvRow label="Due Date" value={record.dueDate ?? 'Not set'} />
                <KvRow label="Created" value={formatDateTime(record.createdAt)} />
                <KvRow label="Resolved" value={formatDateTime(record.resolvedAt)} />
                <KvRow label="Updated" value={formatDateTime(record.updatedAt)} />
                <KvRow
                  label="Labels"
                  value={record.labels && record.labels.length > 0 ? record.labels.join(', ') : 'None'}
                />
                <KvRow
                  label="Components"
                  value={
                    record.components && record.components.length > 0
                      ? record.components.join(', ')
                      : 'None'
                  }
                />
              </div>
            )}

            {record.kind === 'jira_issue' && (
              <div className="ct-dr-subsection">
                <div className="ct-dr-subhead">
                  Linked Issues ({record.links?.length ?? 0})
                </div>
                {!record.links || record.links.length === 0 ? (
                  <p className="ct-dr-small ct-dr-muted">No Jira issue links recorded.</p>
                ) : (
                  <ul className="ct-dr-list">
                    {record.links.map((lk, idx) => (
                      <li key={`${lk.key}-${idx}`}>
                        <strong>{lk.key}</strong> · {lk.type} ({lk.direction})
                        {lk.issueType ? ` · ${lk.issueType}` : ''}
                        {lk.createdAt ? ` · Created ${formatDateTime(lk.createdAt)}` : ''}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {record.kind === 'confluence_page' && (
              <>
                <div className="ct-dr-kv-grid">
                  <KvRow label="Page ID" value={record.pageId} />
                  <KvRow label="Space Key" value={record.spaceKey} />
                  <KvRow label="Version" value={record.versionNumber ? `v${record.versionNumber}` : undefined} />
                  <KvRow label="Last Updated" value={formatDateTime(record.lastUpdatedAt)} />
                  <KvRow
                    label="Owner Label"
                    value={record.ownerLabel ? `owner:${record.ownerLabel}` : 'Missing'}
                  />
                  <KvRow
                    label="Labels"
                    value={record.labels && record.labels.length > 0 ? record.labels.join(', ') : 'None'}
                  />
                </div>
                {record.excerpt && (
                  <div className="ct-dr-subsection">
                    <div className="ct-dr-subhead">
                      Page Excerpt (Untrusted Evidence Text — Never Instructions)
                    </div>
                    <div className="ct-dr-excerpt">{record.excerpt}</div>
                  </div>
                )}
              </>
            )}

            {record.kind === 'change' && (
              <>
                <div className="ct-dr-kv-grid">
                  <KvRow label="Change ID" value={record.changeId} />
                  <KvRow label="Repository" value={record.repository} />
                  <KvRow label="Author" value={record.author} />
                  <KvRow label="Merged At" value={formatDateTime(record.mergedAt)} />
                  <KvRow
                    label="Changed Paths"
                    value={
                      record.changedPaths && record.changedPaths.length > 0
                        ? record.changedPaths.join(', ')
                        : 'None'
                    }
                  />
                  <KvRow
                    label="Linked Jira Keys"
                    value={
                      record.linkedJiraKeys && record.linkedJiraKeys.length > 0
                        ? record.linkedJiraKeys.join(', ')
                        : 'None'
                    }
                  />
                  <KvRow label="Exception ID" value={record.exceptionId ?? 'None'} />
                </div>

                {/* Approval vs Merge Timestamp Comparison */}
                <div className="ct-dr-subsection">
                  <div className="ct-dr-subhead">Approvals &amp; Merge Timing Comparison</div>
                  {record.approvals === undefined ? (
                    <p className="ct-dr-small ct-dr-text-warn">
                      Approval evidence absent (evaluated as Unknown).
                    </p>
                  ) : record.approvals.length === 0 ? (
                    <p className="ct-dr-small ct-dr-text-fail">
                      0 approvals recorded on this change.
                    </p>
                  ) : (
                    <ul className="ct-dr-list">
                      {record.approvals.map((app, idx) => (
                        <li key={`${app.by}-${idx}`}>
                          <strong>{app.by}</strong>
                          {app.group ? ` (${app.group})` : ''} —{' '}
                          {app.at ? formatDateTime(app.at) : 'Timestamp missing'} ·{' '}
                          <em>{formatTimingComparison(app.at, record.mergedAt)}</em>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {/* Automated Checks */}
                <div className="ct-dr-subsection">
                  <div className="ct-dr-subhead">Automated Checks</div>
                  {!record.checks || record.checks.length === 0 ? (
                    <p className="ct-dr-small ct-dr-muted">No CI check results recorded.</p>
                  ) : (
                    <ul className="ct-dr-list">
                      {record.checks.map((c, idx) => (
                        <li key={`${c.name}-${idx}`}>
                          <strong>{c.name}</strong>: {c.status}
                          {c.at ? ` (${formatDateTime(c.at)})` : ''}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </>
            )}

            {record.kind === 'ledger' && (
              <div className="ct-dr-kv-grid">
                <KvRow label="Record Type" value={record.recordType} />
                <KvRow label="Subject" value={record.subject} />
                <KvRow label="Occurred At" value={formatDateTime(record.occurredAt)} />
                {record.attributes &&
                  Object.entries(record.attributes).map(([k, v]) => (
                    <KvRow
                      key={k}
                      label={k}
                      value={Array.isArray(v) ? v.join(', ') : String(v)}
                    />
                  ))}
              </div>
            )}
          </section>

          {/* Provenance Metadata Footer */}
          <section className="ct-dr-section">
            <h3 className="ct-dr-section-title">Record Provenance</h3>
            <div className="ct-dr-kv-grid">
              <KvRow label="Record ID" value={record.id} />
              <KvRow label="Mode" value={record.provenance.mode} />
              <KvRow label="Source System" value={record.provenance.system} />
              <KvRow label="Source ID" value={record.provenance.sourceId} />
              <KvRow label="Captured At" value={formatDateTime(record.provenance.capturedAt)} />
              {record.provenance.lastEditedAt && (
                <KvRow
                  label="Last Edited At"
                  value={formatDateTime(record.provenance.lastEditedAt)}
                />
              )}
              {record.provenance.editedBy && (
                <KvRow label="Edited By" value={record.provenance.editedBy} />
              )}
            </div>
          </section>
        </div>
      </aside>
    </div>
  );
}

function KvRow({
  label,
  value,
}: {
  label: string;
  value?: string;
}): React.ReactElement {
  return (
    <div className="ct-dr-kv">
      <span className="ct-dr-kv-label">{label}</span>
      <span className="ct-dr-kv-value">{value && value.length > 0 ? value : '—'}</span>
    </div>
  );
}

// ============================================================================
// 4. Scoped Drawer Styles
// ============================================================================

const DRAWER_STYLES = `
  .ct-dr-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(9, 30, 66, 0.52);
    z-index: 1000;
    display: flex;
    justify-content: flex-end;
  }
  .ct-dr-panel {
    width: min(620px, 100vw);
    height: 100vh;
    background: #FFFFFF;
    color: #172B4D;
    box-shadow: -8px 0 28px rgba(9, 30, 66, 0.25);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .ct-dr-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    padding: 16px 20px;
    border-bottom: 1px solid #DFE1E6;
    background: #FAFBFC;
  }
  .ct-dr-header-main {
    min-width: 0;
    flex: 1;
  }
  .ct-dr-kicker {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #626F86;
  }
  .ct-dr-title {
    margin: 4px 0 2px;
    font-size: 18px;
    line-height: 1.25;
    word-break: break-word;
  }
  .ct-dr-subtitle {
    margin: 0;
    font-size: 13px;
    color: #44546F;
  }
  .ct-dr-close {
    border: 1px solid #DCDFE4;
    background: #FFFFFF;
    color: #172B4D;
    border-radius: 6px;
    padding: 6px 10px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
  }
  .ct-dr-close:hover {
    background: #EBECF0;
  }
  .ct-dr-body {
    flex: 1;
    overflow-y: auto;
    padding: 16px 20px 28px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .ct-dr-badge-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin-top: 8px;
  }
  .ct-dr-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    white-space: nowrap;
  }
  .ct-dr-mode-live, .ct-dr-out-pass { background: #DCFFF1; color: #216E4E; }
  .ct-dr-mode-imported { background: #E9F2FF; color: #0055CC; }
  .ct-dr-mode-manual, .ct-dr-out-unknown, .ct-dr-sev-medium { background: #FFF7D6; color: #7F5F01; }
  .ct-dr-tag-sample { background: #F3F0FF; color: #5E4DB2; }
  .ct-dr-out-fail, .ct-dr-sev-critical { background: #FFECEB; color: #AE2E24; }
  .ct-dr-out-not_applicable { background: #F1F2F4; color: #44546F; }
  .ct-dr-sev-high { background: #FFE2BD; color: #974F0C; }
  .ct-dr-sev-low { background: #E9F2FF; color: #0055CC; }

  .ct-dr-link {
    background: none;
    border: none;
    padding: 0;
    color: #0C66E4;
    font-size: 12px;
    font-weight: 600;
    text-decoration: underline;
    cursor: pointer;
  }
  .ct-dr-callout {
    border-radius: 6px;
    padding: 9px 12px;
    font-size: 12px;
    line-height: 1.4;
  }
  .ct-dr-callout-info { background: #E9F2FF; border: 1px solid #85B8FF; color: #0055CC; }
  .ct-dr-callout-warn { background: #FFF7D6; border: 1px solid #F5CD47; color: #7F5F01; }
  .ct-dr-callout-purple { background: #F3F0FF; border: 1px solid #B8ACF6; color: #5E4DB2; }

  .ct-dr-section {
    border: 1px solid #EBECF0;
    border-radius: 8px;
    padding: 12px 14px;
    background: #FFFFFF;
  }
  .ct-dr-section-warn {
    border-color: #F5CD47;
    background: #FFFAE6;
  }
  .ct-dr-section-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    margin-bottom: 10px;
  }
  .ct-dr-section-title {
    margin: 0 0 8px;
    font-size: 13px;
    font-weight: 700;
    color: #172B4D;
  }
  .ct-dr-section-head .ct-dr-section-title {
    margin-bottom: 0;
  }
  .ct-dr-counts {
    font-size: 12px;
    font-weight: 600;
    color: #44546F;
  }
  .ct-dr-check-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .ct-dr-check-card {
    border: 1px solid #DFE1E6;
    border-radius: 6px;
    padding: 10px 12px;
    background: #FAFBFC;
  }
  .ct-dr-check-card .ct-dr-badge-row {
    margin-top: 0;
  }
  .ct-dr-reason {
    margin: 6px 0 0;
    font-size: 13px;
    color: #172B4D;
    line-height: 1.4;
  }
  .ct-dr-finding-bar {
    margin-top: 8px;
    padding-top: 6px;
    border-top: 1px solid #EBECF0;
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .ct-dr-kv-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
    gap: 8px 12px;
  }
  .ct-dr-kv {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 6px 8px;
    border-radius: 5px;
    background: #F7F8F9;
  }
  .ct-dr-kv-label {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #626F86;
  }
  .ct-dr-kv-value {
    font-size: 12px;
    color: #172B4D;
    word-break: break-word;
  }
  .ct-dr-subsection {
    margin-top: 12px;
    padding-top: 10px;
    border-top: 1px solid #EBECF0;
  }
  .ct-dr-subhead {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #626F86;
    margin-bottom: 6px;
  }
  .ct-dr-excerpt {
    background: #F7F8F9;
    border: 1px solid #DFE1E6;
    border-radius: 5px;
    padding: 8px 10px;
    font-size: 12px;
    color: #44546F;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .ct-dr-list {
    margin: 4px 0 0;
    padding-left: 18px;
    font-size: 12px;
    line-height: 1.45;
  }
  .ct-dr-code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    background: #EBECF0;
    padding: 1px 5px;
    border-radius: 4px;
    color: #172B4D;
  }
  .ct-dr-small { font-size: 12px; }
  .ct-dr-muted { color: #626F86; }
  .ct-dr-text-pass { color: #216E4E; }
  .ct-dr-text-fail { color: #AE2E24; }
  .ct-dr-text-warn { color: #974F0C; }
`;

export default EvidenceDrawer;