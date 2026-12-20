/**
 * ControlTrace v3 — Scope Mapping, Evidence Quality & Rule Checklist (UI Batch 3)
 *
 * Implements Section 10 (F05) and WP19 with upgraded visual clarity:
 * 1. Scope Mapping & Evidence Quality Panel:
 *    - Policy source link, configured Jira / Confluence / Ledger scopes,
 *      population filters, sensitive path patterns, and record cap.
 *    - Collected source mode chips, confidence factors, priority reasons,
 *      and incomplete/truncation callouts.
 * 2. Expandable Rule-by-Rule Evidence Checklist:
 *    - Flattens arbitrarily nested `ALL` / `ANY` / `AT_LEAST` rule trees while
 *      preserving group path badges and `when` predicates.
 *    - Compact visual Pass/Fail/Unknown health meter on every rule row.
 *    - Expand All / Collapse All toggle + status filter pills + direct
 *      "Inspect Drawer" button on every evaluated record.
 */

import React, { useMemo, useState } from 'react';
import { router } from '@forge/bridge';
import { Icon, OutcomeMeter } from './UiPrimitives';

// ============================================================================
// 1. Structural Contracts (Compatible with ControlDetailTab & Domain Types)
// ============================================================================

type Outcome = 'pass' | 'fail' | 'unknown' | 'not_applicable';
type Severity = 'low' | 'medium' | 'high' | 'critical';
type Confidence = 'high' | 'moderate' | 'low' | 'unknown';

interface SourceLink {
  label: string;
  url?: string;
  system: string;
  sourceId: string;
}

interface PredicateLike {
  field: string;
  op: string;
  value?: unknown;
}

interface LeafRuleLike {
  id: string;
  type: string;
  label: string;
  severity: Severity;
  appliesTo: string;
  when?: PredicateLike[];
  params: Record<string, unknown>;
}

interface RuleGroupLike {
  op: 'all' | 'any' | 'at_least';
  min?: number;
  label?: string;
  children: (LeafRuleLike | RuleGroupLike)[];
}

export interface ChecklistCheckResult {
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

export interface ChecklistControl {
  id: string;
  name: string;
  owner?: string;
  reviewWindowDays: number;
  version: number;
  policy?: {
    pageId: string;
    url: string;
    title?: string;
    section?: string;
    excerpt?: string;
  };
  scope: {
    jira?: {
      projects: string[];
      issueTypes?: string[];
      jql?: string;
      dateField?: string;
      from?: string;
      to?: string;
    };
    confluence?: {
      spaceKeys: string[];
      labels?: string[];
    };
    ledger?: {
      recordTypes: string[];
      subjects?: string[];
      repositories?: string[];
    };
    populationFilter?: PredicateLike[];
    pathPatterns?: string[];
    maxRecords: number;
  };
  rules: unknown;
}

export interface ChecklistEvaluation {
  id: string;
  evaluatedAt: string;
  evaluatedBy: string;
  confidence: Confidence;
  confidenceReasons: string[];
  priority: Severity;
  priorityReasons: string[];
  scopeSummary: {
    matched: number;
    evaluated: number;
    omitted: number;
    truncated: boolean;
    sources: { system: string; mode: string; count: number; capturedAt: string }[];
    permissionNote?: string;
  };
  checks: ChecklistCheckResult[];
  incompleteReasons: string[];
}

export interface RuleChecklistProps {
  control: ChecklistControl;
  evaluation: ChecklistEvaluation | null;
  onInspectRecord: (recordId: string) => void;
}

interface FlattenedRuleRow {
  id: string;
  type: string;
  label: string;
  severity: Severity;
  appliesTo?: string;
  groupPath: string[];
  when?: PredicateLike[];
  checks: ChecklistCheckResult[];
}

// ============================================================================
// 2. Helpers
// ============================================================================

const OUTCOME_BADGE: Record<Outcome, { icon: string; label: string }> = {
  pass: { icon: '✓', label: 'Pass' },
  fail: { icon: '✕', label: 'Fail' },
  unknown: { icon: '?', label: 'Unknown' },
  not_applicable: { icon: '—', label: 'N/A' },
};

function isRuleGroup(node: unknown): node is RuleGroupLike {
  return (
    Boolean(node) &&
    typeof node === 'object' &&
    'op' in (node as Record<string, unknown>) &&
    Array.isArray((node as Record<string, unknown>).children)
  );
}

function isLeafRule(node: unknown): node is LeafRuleLike {
  return (
    Boolean(node) &&
    typeof node === 'object' &&
    typeof (node as Record<string, unknown>).id === 'string' &&
    typeof (node as Record<string, unknown>).type === 'string'
  );
}

function flattenRuleTree(
  node: unknown,
  path: string[] = []
): Omit<FlattenedRuleRow, 'checks'>[] {
  if (isRuleGroup(node)) {
    const groupTag =
      node.op === 'at_least'
        ? `AT LEAST ${node.min ?? 1}`
        : node.op.toUpperCase();
    const label = node.label ? `${node.label} (${groupTag})` : groupTag;
    const nextPath = [...path, label];
    return node.children.flatMap((child) => flattenRuleTree(child, nextPath));
  }
  if (isLeafRule(node)) {
    return [
      {
        id: node.id,
        type: node.type,
        label: node.label,
        severity: node.severity,
        appliesTo: node.appliesTo,
        groupPath: path,
        when: node.when,
      },
    ];
  }
  return [];
}

function formatPredicate(pred: PredicateLike): string {
  if (pred.op === 'exists') return `${pred.field} exists`;
  const val =
    pred.value === undefined
      ? ''
      : Array.isArray(pred.value)
        ? pred.value.join(', ')
        : String(pred.value);
  return `${pred.field} ${pred.op} ${val}`;
}

function formatDateTime(iso?: string): string {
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
// 3. RuleChecklist Component
// ============================================================================

export function RuleChecklist({
  control,
  evaluation,
  onInspectRecord,
}: RuleChecklistProps): React.ReactElement {
  const [expandedRuleIds, setExpandedRuleIds] = useState<Record<string, boolean>>({});
  const [statusFilter, setStatusFilter] = useState<'all' | 'fail' | 'unknown' | 'pass'>('all');

  const ruleRows = useMemo<FlattenedRuleRow[]>(() => {
    const defined = flattenRuleTree(control.rules);
    const checksByRule = new Map<string, ChecklistCheckResult[]>();

    for (const chk of evaluation?.checks ?? []) {
      const list = checksByRule.get(chk.ruleId) ?? [];
      list.push(chk);
      checksByRule.set(chk.ruleId, list);
    }

    const seen = new Set<string>();
    const rows: FlattenedRuleRow[] = defined.map((rule) => {
      seen.add(rule.id);
      return {
        ...rule,
        checks: checksByRule.get(rule.id) ?? [],
      };
    });

    // Include any historical check ruleIds if the control was edited after the evaluation.
    for (const [ruleId, checks] of checksByRule.entries()) {
      if (seen.has(ruleId)) continue;
      const sample = checks[0];
      rows.push({
        id: ruleId,
        type: sample?.ruleType ?? 'rule',
        label: `${ruleId} (prior control version)`,
        severity: sample?.severity ?? 'medium',
        groupPath: ['Historical'],
        checks,
      });
    }

    return rows;
  }, [control.rules, evaluation?.checks]);

  const toggleRule = (ruleId: string) => {
    setExpandedRuleIds((prev) => ({ ...prev, [ruleId]: !prev[ruleId] }));
  };

  const allExpanded =
    ruleRows.length > 0 && ruleRows.every((r) => Boolean(expandedRuleIds[r.id]));

  const toggleExpandAll = () => {
    if (allExpanded) {
      setExpandedRuleIds({});
    } else {
      const next: Record<string, boolean> = {};
      for (const r of ruleRows) next[r.id] = true;
      setExpandedRuleIds(next);
    }
  };

  return (
    <div className="ct-rc-stack">
      <style>{CHECKLIST_STYLES}</style>

      {/* 1. Scope Mapping & Evidence Quality Panel (WP19 / F05) */}
      <div className="ct-rc-card">
        <div className="ct-rc-head">
          <div>
            <h3 className="ct-rc-title">
              <Icon name="compass" size={15} />
              <span>Scope Mapping &amp; Evidence Quality</span>
            </h3>
            <p className="ct-rc-sub">
              Exact configured boundaries, live/imported source mix, and every deterministic reason
              affecting evidence confidence or priority.
            </p>
          </div>
          {control.policy?.url ? (
            <button
              type="button"
              className="ct-rc-policy-btn"
              onClick={() => void openExternalUrl(control.policy?.url)}
            >
              <Icon name="file" size={13} />
              <span>
                Policy: {control.policy.title || control.policy.pageId}
                {control.policy.section ? ` (${control.policy.section})` : ''} ↗
              </span>
            </button>
          ) : (
            <span className="ct-rc-pill ct-rc-pill-neutral">No Confluence policy linked</span>
          )}
        </div>

        <div className="ct-rc-scope-grid">
          <div className="ct-rc-box">
            <span className="ct-rc-kicker">Configured Scope</span>
            <ul className="ct-rc-list">
              {control.scope.jira && (
                <li>
                  <strong>Jira:</strong> Projects{' '}
                  <code className="ct-rc-code">
                    {control.scope.jira.projects.join(', ') || '—'}
                  </code>
                  {control.scope.jira.issueTypes?.length
                    ? ` · Types: ${control.scope.jira.issueTypes.join(', ')}`
                    : ''}
                  {control.scope.jira.jql ? (
                    <>
                      {' '}
                      · JQL: <code className="ct-rc-code">{control.scope.jira.jql}</code>
                    </>
                  ) : null}
                </li>
              )}
              {control.scope.confluence && (
                <li>
                  <strong>Confluence:</strong> Spaces{' '}
                  <code className="ct-rc-code">
                    {control.scope.confluence.spaceKeys.join(', ') || '—'}
                  </code>
                  {control.scope.confluence.labels?.length
                    ? ` · Labels: ${control.scope.confluence.labels.join(', ')}`
                    : ''}
                </li>
              )}
              {control.scope.ledger && (
                <li>
                  <strong>Evidence Ledger:</strong> Types{' '}
                  <code className="ct-rc-code">
                    {control.scope.ledger.recordTypes.join(', ')}
                  </code>
                  {control.scope.ledger.repositories?.length
                    ? ` · Repos: ${control.scope.ledger.repositories.join(', ')}`
                    : ''}
                </li>
              )}
              {control.scope.populationFilter && control.scope.populationFilter.length > 0 && (
                <li>
                  <strong>Population Filter:</strong>{' '}
                  {control.scope.populationFilter.map(formatPredicate).join(' AND ')}
                </li>
              )}
              {control.scope.pathPatterns && control.scope.pathPatterns.length > 0 && (
                <li>
                  <strong>Sensitive Path Patterns:</strong>{' '}
                  <code className="ct-rc-code">{control.scope.pathPatterns.join(', ')}</code>
                </li>
              )}
              <li>
                <strong>Record Cap:</strong> {control.scope.maxRecords} records ·{' '}
                <strong>Review Window:</strong> {control.reviewWindowDays} days
              </li>
            </ul>
          </div>

          <div className="ct-rc-box">
            <span className="ct-rc-kicker">Evidence Quality &amp; Provenance Mix</span>
            {!evaluation ? (
              <p className="ct-rc-muted ct-rc-small">
                Run an evaluation to measure source coverage, freshness, and confidence caps.
              </p>
            ) : (
              <>
                <div className="ct-rc-source-chips">
                  {evaluation.scopeSummary.sources.length === 0 ? (
                    <span className="ct-rc-pill ct-rc-pill-warn">No evidence sources collected</span>
                  ) : (
                    evaluation.scopeSummary.sources.map((src, idx) => (
                      <span
                        key={`${src.system}-${src.mode}-${idx}`}
                        className={`ct-rc-pill ct-rc-mode-${src.mode}`}
                        title={`Captured at ${src.capturedAt}`}
                      >
                        {src.mode === 'live'
                          ? '● Live'
                          : src.mode === 'imported'
                            ? '◆ Imported'
                            : '✎ Manual'}{' '}
                        · {src.system} ({src.count}) · {formatDateTime(src.capturedAt)}
                      </span>
                    ))
                  )}
                </div>

                {evaluation.confidenceReasons.length > 0 && (
                  <div className="ct-rc-mt-8">
                    <div className="ct-rc-subkicker">Confidence Factors</div>
                    <ul className="ct-rc-list">
                      {evaluation.confidenceReasons.map((r, idx) => (
                        <li key={idx}>{r}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {evaluation.priorityReasons.length > 0 && (
                  <div className="ct-rc-mt-8">
                    <div className="ct-rc-subkicker">Priority Band Reasons</div>
                    <ul className="ct-rc-list">
                      {evaluation.priorityReasons.map((r, idx) => (
                        <li key={idx}>{r}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {evaluation.incompleteReasons.length > 0 && (
                  <div className="ct-rc-mt-8 ct-rc-warn-note">
                    <strong>Incomplete / Attention Notes:</strong>{' '}
                    {evaluation.incompleteReasons.join(' • ')}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* 2. Expandable Rule-by-Rule Evidence Checklist (F05) */}
      <div className="ct-rc-card">
        <div className="ct-rc-head">
          <div>
            <h3 className="ct-rc-title">
              <Icon name="listChecks" size={15} />
              <span>Evidence Checklist by Rule ({ruleRows.length})</span>
            </h3>
            <p className="ct-rc-sub">
              Click any rule row to drill down into the exact evaluated records and open the
              Evidence Inspection Drawer.
            </p>
          </div>
          <div className="ct-rc-filter-row" role="group" aria-label="Filter expanded checks">
            {ruleRows.length > 0 && (
              <button
                type="button"
                className="ct-rc-chip"
                onClick={toggleExpandAll}
              >
                {allExpanded ? 'Collapse All' : 'Expand All'}
              </button>
            )}
            {(['all', 'fail', 'unknown', 'pass'] as const).map((f) => (
              <button
                key={f}
                type="button"
                className={`ct-rc-chip ${statusFilter === f ? 'ct-rc-chip-active' : ''}`}
                onClick={() => setStatusFilter(f)}
              >
                {f === 'all'
                  ? 'All Records'
                  : f === 'fail'
                    ? 'Failures Only'
                    : f === 'unknown'
                      ? 'Unknowns Only'
                      : 'Passes Only'}
              </button>
            ))}
          </div>
        </div>

        {ruleRows.length === 0 ? (
          <p className="ct-rc-muted ct-rc-small">No rules defined on this control.</p>
        ) : (
          <div className="ct-rc-rule-list">
            {ruleRows.map((row) => {
              const passed = row.checks.filter((c) => c.status === 'pass').length;
              const failed = row.checks.filter((c) => c.status === 'fail' && !c.excepted).length;
              const excepted = row.checks.filter((c) => Boolean(c.excepted)).length;
              const unknown = row.checks.filter((c) => c.status === 'unknown').length;
              const na = row.checks.filter((c) => c.status === 'not_applicable').length;
              const isExpanded = Boolean(expandedRuleIds[row.id]);

              const visibleChecks = row.checks.filter((chk) => {
                if (statusFilter === 'all') return true;
                return chk.status === statusFilter;
              });

              const rowAccent =
                failed > 0
                  ? 'ct-rc-accent-fail'
                  : unknown > 0
                    ? 'ct-rc-accent-warn'
                    : passed > 0
                      ? 'ct-rc-accent-pass'
                      : 'ct-rc-accent-idle';

              return (
                <div key={row.id} className={`ct-rc-rule-card ${rowAccent}`}>
                  <button
                    type="button"
                    className="ct-rc-rule-toggle"
                    aria-expanded={isExpanded}
                    onClick={() => toggleRule(row.id)}
                  >
                    <div className="ct-rc-rule-left">
                      <span
                        className={`ct-rc-chevron ${isExpanded ? 'ct-rc-chevron-open' : ''}`}
                        aria-hidden="true"
                      >
                        <Icon name="chevronRight" size={14} />
                      </span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="ct-rc-rule-label-row">
                          <strong className="ct-rc-rule-label">{row.label}</strong>
                          <span className={`ct-rc-pill ct-rc-sev-${row.severity}`}>
                            {row.severity}
                          </span>
                          <code className="ct-rc-code">{row.type}</code>
                          {row.groupPath.length > 0 && (
                            <span className="ct-rc-group-tag">{row.groupPath.join(' › ')}</span>
                          )}
                        </div>
                        {row.when && row.when.length > 0 && (
                          <div className="ct-rc-when">
                            Applies when:{' '}
                            <code className="ct-rc-code">
                              {row.when.map(formatPredicate).join(' AND ')}
                            </code>
                          </div>
                        )}
                        {row.checks.length > 0 && (
                          <div className="ct-rc-mini-meter">
                            <OutcomeMeter
                              passed={passed + excepted}
                              failed={failed}
                              unknown={unknown}
                              notApplicable={na}
                              compact
                            />
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="ct-rc-counts">
                      <span className="ct-rc-pill ct-rc-out-pass">✓ {passed} Pass</span>
                      <span
                        className={`ct-rc-pill ${
                          failed > 0 ? 'ct-rc-out-fail' : 'ct-rc-pill-neutral'
                        }`}
                      >
                        ✕ {failed} Fail
                      </span>
                      {unknown > 0 && (
                        <span className="ct-rc-pill ct-rc-out-unknown">? {unknown} Unknown</span>
                      )}
                      {excepted > 0 && (
                        <span className="ct-rc-pill ct-rc-out-pass">✓ {excepted} Excepted</span>
                      )}
                      {na > 0 && (
                        <span className="ct-rc-pill ct-rc-pill-neutral">— {na} N/A</span>
                      )}
                    </div>
                  </button>

                  {isExpanded && (
                    <div className="ct-rc-expanded">
                      {!evaluation ? (
                        <p className="ct-rc-muted ct-rc-small">
                          No evaluation run yet for this rule.
                        </p>
                      ) : visibleChecks.length === 0 ? (
                        <p className="ct-rc-muted ct-rc-small">
                          No checks matching &ldquo;{statusFilter}&rdquo; for this rule.
                        </p>
                      ) : (
                        <div className="ct-rc-table-wrap">
                          <table className="ct-rc-table">
                            <thead>
                              <tr>
                                <th>Record</th>
                                <th>Outcome</th>
                                <th>Deterministic Reason</th>
                                <th>Actions</th>
                              </tr>
                            </thead>
                            <tbody>
                              {visibleChecks.map((chk, idx) => {
                                const badge = OUTCOME_BADGE[chk.status];
                                const firstRef = chk.refs[0];
                                return (
                                  <tr key={`${chk.recordId}-${idx}`}>
                                    <td>
                                      <div className="ct-rc-bold">
                                        {firstRef?.sourceId ?? chk.recordId}
                                      </div>
                                      <div className="ct-rc-muted">{chk.recordId}</div>
                                    </td>
                                    <td>
                                      <span
                                        className={`ct-rc-pill ${
                                          chk.excepted
                                            ? 'ct-rc-out-pass'
                                            : `ct-rc-out-${chk.status}`
                                        }`}
                                      >
                                        {chk.excepted
                                          ? '✓ Excepted'
                                          : `${badge.icon} ${badge.label}`}
                                      </span>
                                    </td>
                                    <td className="ct-rc-small">{chk.reason}</td>
                                    <td>
                                      <div className="ct-rc-row-actions">
                                        <button
                                          type="button"
                                          className="ct-rc-btn-xs"
                                          onClick={() => onInspectRecord(chk.recordId)}
                                        >
                                          <Icon name="eye" size={12} />
                                          <span>Inspect Drawer</span>
                                        </button>
                                        {firstRef?.url && (
                                          <button
                                            type="button"
                                            className="ct-rc-link"
                                            onClick={() => void openExternalUrl(firstRef.url)}
                                          >
                                            Source ↗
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
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// 4. Scoped Modern Styles
// ============================================================================

const CHECKLIST_STYLES = `
  .ct-rc-stack {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .ct-rc-card {
    background: #FFFFFF;
    border: 1px solid #E1E6EE;
    border-radius: 14px;
    padding: 18px 20px;
    box-shadow: 0 2px 10px rgba(9, 30, 66, 0.035);
  }
  .ct-rc-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 10px;
    margin-bottom: 14px;
  }
  .ct-rc-title {
    margin: 0;
    font-size: 15px;
    color: #091E42;
    display: inline-flex;
    align-items: center;
    gap: 7px;
  }
  .ct-rc-sub {
    margin: 3px 0 0;
    font-size: 12px;
    color: #626F86;
  }
  .ct-rc-policy-btn {
    border: 1px solid #BCD6FF;
    background: #EEF5FF;
    color: #0055CC;
    border-radius: 8px;
    padding: 6px 11px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    font-family: inherit;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .ct-rc-policy-btn:hover {
    background: #DCEBFF;
  }
  .ct-rc-scope-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: 12px;
  }
  .ct-rc-box {
    background: #F7F9FC;
    border: 1px solid #E5EAF2;
    border-radius: 10px;
    padding: 13px 14px;
  }
  .ct-rc-kicker {
    display: block;
    font-size: 10.5px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #626F86;
    margin-bottom: 7px;
  }
  .ct-rc-subkicker {
    font-size: 11px;
    font-weight: 700;
    color: #44546F;
    margin-bottom: 4px;
  }
  .ct-rc-list {
    margin: 0;
    padding-left: 16px;
    font-size: 12px;
    color: #172B4D;
    line-height: 1.55;
  }
  .ct-rc-source-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .ct-rc-warn-note {
    background: #FFF7D6;
    border: 1px solid #F5CD47;
    color: #7F5F01;
    border-radius: 8px;
    padding: 8px 10px;
    font-size: 12px;
  }
  .ct-rc-filter-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .ct-rc-chip {
    border: 1px solid #D5DCE6;
    background: #F7F9FC;
    color: #44546F;
    border-radius: 999px;
    padding: 5px 11px;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    font-family: inherit;
    transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
  }
  .ct-rc-chip:hover {
    background: #EBEEF4;
  }
  .ct-rc-chip-active {
    background: #0C66E4;
    border-color: #0C66E4;
    color: #FFFFFF;
  }
  .ct-rc-rule-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .ct-rc-rule-card {
    border: 1px solid #DCE3EE;
    border-left: 4px solid #C1C7D0;
    border-radius: 11px;
    overflow: hidden;
    background: #FFFFFF;
    transition: box-shadow 0.14s ease, border-color 0.14s ease;
  }
  .ct-rc-rule-card:hover {
    box-shadow: 0 4px 14px rgba(9, 30, 66, 0.05);
  }
  .ct-rc-accent-pass { border-left-color: #1F845A; }
  .ct-rc-accent-fail { border-left-color: #C9372C; }
  .ct-rc-accent-warn { border-left-color: #D97706; }
  .ct-rc-accent-idle { border-left-color: #B3BAC5; }

  .ct-rc-rule-toggle {
    width: 100%;
    text-align: left;
    border: none;
    background: #FAFCFF;
    padding: 12px 14px;
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    cursor: pointer;
    font-family: inherit;
    transition: background 0.14s ease;
  }
  .ct-rc-rule-toggle:hover {
    background: #F1F6FF;
  }
  .ct-rc-rule-left {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    flex: 1 1 310px;
    min-width: 0;
  }
  .ct-rc-chevron {
    color: #44546F;
    margin-top: 2px;
    transition: transform 0.16s ease;
    display: inline-flex;
  }
  .ct-rc-chevron-open {
    transform: rotate(90deg);
    color: #0C66E4;
  }
  .ct-rc-rule-label-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .ct-rc-rule-label {
    font-size: 13.5px;
    color: #091E42;
  }
  .ct-rc-when {
    margin-top: 4px;
    font-size: 11px;
    color: #626F86;
  }
  .ct-rc-mini-meter {
    margin-top: 7px;
    max-width: 240px;
  }
  .ct-rc-group-tag {
    font-size: 10px;
    font-weight: 700;
    background: #E9F2FF;
    color: #0055CC;
    padding: 2px 7px;
    border-radius: 5px;
  }
  .ct-rc-counts {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .ct-rc-expanded {
    border-top: 1px solid #E3E7ED;
    padding: 12px 14px;
    background: #FFFFFF;
  }
  .ct-rc-table-wrap { overflow-x: auto; }
  .ct-rc-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
  }
  .ct-rc-table th {
    text-align: left;
    padding: 7px 9px;
    border-bottom: 2px solid #E1E6EE;
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #626F86;
  }
  .ct-rc-table td {
    padding: 9px;
    border-bottom: 1px solid #EEF1F6;
    vertical-align: top;
  }
  .ct-rc-table tbody tr:hover td {
    background: #FAFBFD;
  }
  .ct-rc-row-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    white-space: nowrap;
  }
  .ct-rc-btn-xs {
    border: 1px solid #D5DCE6;
    background: #FFFFFF;
    color: #172B4D;
    border-radius: 7px;
    padding: 4px 9px;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    font-family: inherit;
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .ct-rc-btn-xs:hover {
    background: #EEF5FF;
    border-color: #85B8FF;
    color: #0055CC;
  }
  .ct-rc-link {
    background: none;
    border: none;
    padding: 0;
    color: #0C66E4;
    font-size: 12px;
    font-weight: 600;
    text-decoration: underline;
    cursor: pointer;
    font-family: inherit;
  }
  .ct-rc-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    white-space: nowrap;
  }
  .ct-rc-pill-neutral, .ct-rc-out-not_applicable { background: #F1F2F4; color: #44546F; }
  .ct-rc-out-pass, .ct-rc-mode-live { background: #DCFFF1; color: #216E4E; }
  .ct-rc-out-fail, .ct-rc-sev-critical { background: #FFECEB; color: #AE2E24; }
  .ct-rc-out-unknown, .ct-rc-pill-warn, .ct-rc-mode-manual, .ct-rc-sev-medium {
    background: #FFF7D6;
    color: #7F5F01;
  }
  .ct-rc-mode-imported, .ct-rc-sev-low { background: #E9F2FF; color: #0055CC; }
  .ct-rc-sev-high { background: #FFE2BD; color: #974F0C; }
  .ct-rc-code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    background: #EFF2F7;
    padding: 1px 6px;
    border-radius: 5px;
    color: #172B4D;
  }
  .ct-rc-bold { font-weight: 600; color: #172B4D; }
  .ct-rc-muted { color: #626F86; font-size: 11px; }
  .ct-rc-small { font-size: 12px; }
  .ct-rc-mt-8 { margin-top: 8px; }
`;

export default RuleChecklist;