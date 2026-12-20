/**
 * ControlTrace v3 — Interactive Guided Tour & Complete Control Trace Studio
 *
 * Launchable automatically on first run (with localStorage persistence) OR
 * anytime via the "Guided Tour & Trace" button in the sidebar or top bar.
 *
 * Two interactive walkthrough tracks:
 * 1. Complete Control Trace (7-Step Lifecycle + Interactive 5-State & 4-Confidence
 *    Precedence Explorer) demonstrating the exact journey of a control:
 *    Policy & Scope -> Evidence Ingest -> 3-Valued Evaluation -> Deterministic State
 *    & Separate Confidence -> Human Triage & Exceptions -> Confirmed Remediation &
 *    Evidence Package -> Live Recheck, Diff & Scheduled Drift.
 * 2. App Feature Tour (8 Interactive Modules) with direct "Open Screen ->" jump
 *    buttons into every ControlTrace workspace tab.
 */

import React, { useEffect, useState } from 'react';
import { Icon, type IconName } from './UiPrimitives';
import {
  CONFIDENCE_LABELS,
  STATE_LABELS,
  type ActiveTab,
  type Confidence,
  type ControlState,
} from './types';

// ============================================================================
// 1. Props & Walkthrough Definitions
// ============================================================================

export interface GuidedTourModalProps {
  open: boolean;
  initialView?: 'trace' | 'features';
  onClose: () => void;
  onJumpToTab: (tab: ActiveTab) => void;
}

interface TraceStage {
  id: string;
  num: string;
  title: string;
  subtitle: string;
  icon: IconName;
  summary: string;
  howItWorks: string[];
  exampleTrace: {
    label: string;
    before: string;
    arrow: string;
    after: string;
    note: string;
  };
  showStateExplorer?: boolean;
  actionTab?: ActiveTab;
  actionLabel?: string;
}

interface FeatureStep {
  id: string;
  badge: string;
  title: string;
  icon: IconName;
  description: string;
  highlights: string[];
  tab?: ActiveTab;
  tabLabel?: string;
}

const STATE_MACHINE_DETAILS: {
  state: ControlState;
  rank: string;
  trigger: string;
  scenario: string;
  nextTransition: string;
}[] = [
  {
    state: 'blocked',
    rank: 'Precedence #1 (Highest)',
    trigger:
      'Evaluation could not run: missing Jira/Confluence permission (401/403), authentication error, or invalid control definition.',
    scenario:
      'User lacks BROWSE_PROJECTS permission or a required scope failed closed. Nothing is falsely marked clean.',
    nextTransition:
      'Grant the missing Atlassian permission or fix the invalid rule, then click Recheck.',
  },
  {
    state: 'degraded',
    rank: 'Precedence #2',
    trigger:
      'At least one active failed check with severity High or Critical (after valid exceptions & active risk acceptances).',
    scenario:
      'Critical security issue SEC-3 has no assignee (R02 High), or auth PR-103 merged without security-reviewers approval (R10 Critical).',
    nextTransition:
      'Fix the underlying Jira issue / PR, or record a time-bounded Exception / Risk Acceptance, then Recheck.',
  },
  {
    state: 'insufficient_evidence',
    rank: 'Precedence #3',
    trigger:
      'No High/Critical failure, BUT population is truncated (hit maxRecords cap), empty (without allowEmptyPopulation), missing a required source, or exceeds unknown threshold.',
    scenario:
      'A PR record omitted approval timestamps (Unknown), or scope matched 250 issues with cap 200 (Truncated). Never promoted to Pass.',
    nextTransition:
      'Narrow the scope / raise cap, connect missing evidence, or populate unreadable fields, then Recheck.',
  },
  {
    state: 'at_risk',
    rank: 'Precedence #4',
    trigger:
      'Only Low/Medium failures remain, OR an approved exception / accepted risk is expiring within 14 days, OR a small share of unknowns exists below threshold.',
    scenario:
      'C3 Confluence policy page is missing an owner:<name> label (Medium), or an approved exception expires in 5 days.',
    nextTransition:
      'Resolve the Low/Medium finding or renew/close the expiring exception, then Recheck.',
  },
  {
    state: 'ready_for_review',
    rank: 'Precedence #5 (Clean Target)',
    trigger:
      'Every in-scope record passes (excepted/accepted listed separately), population is complete (not truncated), and Evidence Confidence is at least Moderate.',
    scenario:
      'All 8 critical issues have owners, due dates, links, and met SLAs. Ready for human auditor review (never labeled "compliant").',
    nextTransition:
      'Publish the Confluence Evidence Package (F09). If a Jira issue later changes, the Stale Trigger marks it for Recheck.',
  },
];

const CONFIDENCE_DETAILS: {
  confidence: Confidence;
  meaning: string;
  cappedWhen: string;
}[] = [
  {
    confidence: 'high',
    meaning: 'All required evidence was read live, fresh, complete, and consistent.',
    cappedWhen: 'Default for live Jira / live Confluence / live Bitbucket with 0% unknowns.',
  },
  {
    confidence: 'moderate',
    meaning: 'Trustworthy for review, with a transparent provenance or completeness caveat.',
    cappedWhen:
      'Required evidence was imported (JSON/CSV) or manually edited, or up to 10% checks are Unknown.',
  },
  {
    confidence: 'low',
    meaning: 'Material blind spots exist — human reviewer must inspect gaps first.',
    cappedWhen:
      'Population was truncated, >10% checks are Unknown, or evidence is very stale.',
  },
  {
    confidence: 'unknown',
    meaning: 'Evaluation could not complete; confidence cannot be scored.',
    cappedWhen: 'Blocked run or missing required system access.',
  },
];

const TRACE_STAGES: TraceStage[] = [
  {
    id: 'define',
    num: '01',
    title: 'Define Policy, Scope & Declarative Rules',
    subtitle: 'Policy becomes an explicit, versioned data contract — never hardcoded.',
    icon: 'plus',
    summary:
      'A security control translates a written policy into bounded scopes (Jira projects, issue types, JQL, Confluence spaces, or Ledger repositories) and a declarative rule tree using ALL / ANY / AT_LEAST groups plus optional `when` applicability predicates.',
    howItWorks: [
      'Live Scope Preview counts exact matched Jira issues before saving — no invisible filters.',
      'Non-persisted Dry-Run tests your rules against live records before writing to storage.',
      'Editing any control creates an immutable new version (v1 -> v2) while historical runs keep pointing to the exact version they evaluated.',
    ],
    exampleTrace: {
      label: 'Control C1 — Critical Security Issues',
      before: 'Written Confluence Security Policy',
      arrow: 'modeled as',
      after: 'ALL(owner_required, field_required[duedate], link_required, due_date_met)',
      note: 'Scope explicitly pins Jira project, priority/label filter, and maxRecords cap.',
    },
    actionTab: 'create',
    actionLabel: 'Open Control Builder',
  },
  {
    id: 'collect',
    num: '02',
    title: 'Multi-Source Evidence Ingest & Provenance',
    subtitle: 'Live Jira, Live Confluence, Live Bitbucket, and User-Owned Evidence Ledger.',
    icon: 'database',
    summary:
      'Adapters read evidence page-by-page (streaming large scopes automatically via Forge Async Events queues) and normalize every record into one canonical Evidence model stamped with provenance: mode (live | imported | manual), system, sourceId, source URL, and capture time.',
    howItWorks: [
      'Interactive reads run as the logged-in user so Jira permissions are always respected and noted.',
      'Large Jira populations paginate asynchronously with live progress and safe mid-run cancellation.',
      'Sample Pack objects are real Jira/Confluence/Ledger records created via public services — the evaluator has zero knowledge of samples.',
    ],
    exampleTrace: {
      label: 'Provenance Preserved on Every Record',
      before: 'Jira SEC-4 + PR-103 (Ledger or Bitbucket)',
      arrow: 'normalized to',
      after: 'jira:SEC-4 [live] + change:PR-103 [imported or live]',
      note: 'Manual edits always stamp mode: manual + editor display name + timestamp.',
    },
    actionTab: 'ledger',
    actionLabel: 'Open Evidence Ledger',
  },
  {
    id: 'evaluate',
    num: '03',
    title: 'Pure 3-Valued Rule Engine Evaluation',
    subtitle: 'Four explicit outcomes: Pass, Fail, Unknown, and Not Applicable.',
    icon: 'listChecks',
    summary:
      'Each record in the selected population runs through the pure TypeScript rule engine (zero Forge imports, 100% deterministic). Missing fields, unreadable permissions, or absent timestamps become Unknown — never Pass.',
    howItWorks: [
      'ALL passes only if every applicable child passes; any fail yields fail; otherwise unknown.',
      'ANY passes if any child passes; fails only if every child fails; otherwise unknown.',
      'AT_LEAST(n) passes at >= n passes, fails when passes + unknowns < n, otherwise unknown.',
      'Out-of-scope or non-matching `when` records evaluate as Not Applicable (N/A), never inflating pass counts.',
    ],
    exampleTrace: {
      label: 'Honest Missing-Data Semantics',
      before: 'PR-303 omits approval timestamp',
      arrow: 'evaluates R11 as',
      after: '? UNKNOWN (never Pass, never hidden)',
      note: 'Enforced by fast-check property tests and CI anti-fixture Guard G1.',
    },
    actionTab: 'overview',
    actionLabel: 'Inspect Controls',
  },
  {
    id: 'states',
    num: '04',
    title: 'Control States & Separate Evidence Confidence',
    subtitle: 'Interactive Precedence Explorer: State and Confidence are always two distinct badges.',
    icon: 'shield',
    summary:
      'ControlTrace computes Control State using a strict 5-level precedence ladder and scores Evidence Confidence separately across freshness, completeness, coverage, provenance mix, and source consistency. Click any state below to trace its rules and transitions:',
    howItWorks: [
      'A control can be Degraded with High confidence (live Jira clearly proves a missing owner).',
      'Or Ready for Review with Moderate confidence (all C2 checks passed, but PR evidence came from imported Ledger JSON/CSV rather than live Bitbucket).',
      'Priority bands (Critical / High / Medium / Low) explain what to fix first — never an opaque AI score.',
    ],
    exampleTrace: {
      label: 'Two Badges, Zero Ambiguity',
      before: 'C2 Auth Changes (7 PRs from Ledger)',
      arrow: 'derives',
      after: 'State: DEGRADED  |  Confidence: MODERATE (imported evidence)',
      note: 'Switching C2 to live Bitbucket upgrades Confidence to HIGH with identical rules.',
    },
    showStateExplorer: true,
    actionTab: 'overview',
    actionLabel: 'View Coverage Dashboard',
  },
  {
    id: 'triage',
    num: '05',
    title: 'Human Triage & Scoped Exception Lifecycle',
    subtitle: 'A human reviews gaps before any ticket is created — eliminating alert fatigue.',
    icon: 'sliders',
    summary:
      'Stable SHA-1 finding keys preserve triage decisions across rechecks. Managers can Confirm, Accept Risk until an expiry date, Mark False Positive (anchored to recordHash), Request Evidence, Bulk Triage by rule, or manage time-bounded Exceptions with separation of duties.',
    howItWorks: [
      'Accepted risks and approved exceptions overlay failures while active, then automatically reopen on expiry.',
      'False positives store the evidence recordHash — if the underlying Jira issue or PR changes, ControlTrace automatically reopens the finding.',
      'Exceptions enforce distinct requester vs. approver and warn 14 days before expiry.',
    ],
    exampleTrace: {
      label: 'Self-Healing Governance',
      before: 'Finding marked False Positive (hash A1B2)',
      arrow: 'evidence edits -> hash C3D4',
      after: 'Status auto-reopened ("Evidence changed since triage")',
      note: 'Every triage and exception action writes an immutable Audit Trail entry.',
    },
    actionTab: 'overview',
    actionLabel: 'Open a Control to Triage',
  },
  {
    id: 'remediate',
    num: '06',
    title: 'Two-Step Confirmed Remediation & Evidence Package',
    subtitle: 'Preview -> Explicit Human Confirmation -> Idempotent Jira & Confluence Writes.',
    icon: 'wrench',
    summary:
      'ControlTrace never silently modifies Jira or Confluence. Step 1 drafts a minimal root-cause plan grouped by rule (zero external writes) with deterministic idempotency keys. Step 2 executes only after explicit confirmation, and F09 publishes dated Confluence Evidence Packages (plus offline Markdown/Print fallback).',
    howItWorks: [
      'Checks CREATE_ISSUES permission before enabling Confirm (fail-safe guard).',
      'Double-clicking Confirm or retrying partial failures never duplicates Jira issues or Confluence pages.',
      'Rovo Agent & Atlassian MCP share the exact same 2-step planId confirmation contract.',
    ],
    exampleTrace: {
      label: 'Root-Cause Plan (Zero Ticket Spam)',
      before: '6 failing checks across 4 rules',
      arrow: 'draft_repair_plan -> confirm',
      after: '1 parent remediation + linked rule tasks + Confluence v1 dossier',
      note: 'Rechecking later appends a new dated section to the same Confluence page.',
    },
    actionTab: 'overview',
    actionLabel: 'Try Remediation Studio',
  },
  {
    id: 'recheck',
    num: '07',
    title: 'Live Recheck, Before/After Diff & Continuous Drift',
    subtitle: 'Close the assurance loop without ever rewriting audit history.',
    icon: 'history',
    summary:
      'When an engineer updates an in-scope Jira issue or link, the Forge Trigger marks affected controls Stale within seconds. Clicking Recheck (or running opt-in Hourly Scheduled Drift Detection) evaluates live evidence, computes a precise Before -> After diff, and logs every transition.',
    howItWorks: [
      'Recheck Diff lists exact Resolved, Introduced, Changed, and Unchanged findings with plain-language reasons.',
      'Up to 20 full evaluation snapshots are retained per control so auditors can inspect any historical run.',
      'Hourly Scheduled Drift (F21) records `drift_detected` audit events if state worsens — never auto-remediating.',
    ],
    exampleTrace: {
      label: 'Live Closed-Loop Verification',
      before: 'Assign owner to SEC-3 in Jira -> Stale banner fires',
      arrow: 'Run Live Recheck',
      after: 'Diff: 1 Resolved (R02 pass on SEC-3), History v2 appended',
      note: 'ControlTrace provides readiness evidence for human review — never a certification.',
    },
    actionTab: 'audit',
    actionLabel: 'View Audit Trail',
  },
];

const FEATURE_STEPS: FeatureStep[] = [
  {
    id: 'f_setup',
    badge: 'Onboarding · F01 & F12',
    title: 'Start & 1-Click Sample Pack',
    icon: 'compass',
    description:
      'Start fast in 3 minutes with the idempotent Sample Pack (creates real Jira issues, Confluence policy pages, Ledger PRs, and controls C1–C4 with golden verification) — or skip straight to evaluating your own Jira project.',
    highlights: [
      'Three equal entry paths: Load Sample Pack, Evaluate My Jira Project, or Import Evidence.',
      'Manifest-scoped Reset removes ONLY Sample Pack objects without touching your own data.',
      'Health Check detects missing objects and repairs only what is needed.',
    ],
    tab: 'setup',
    tabLabel: 'Open Start & Setup',
  },
  {
    id: 'f_controls',
    badge: 'Operations · F17',
    title: 'Interactive Coverage Dashboard & Controls',
    icon: 'shield',
    description:
      'See every security control at a glance with separate State, Confidence, and Priority badges, visual Pass/Fail/Unknown health meters, live Stale markers, and clickable metric cards.',
    highlights: [
      'Every KPI card (Ready, Degraded, Insufficient, Stale, Open Findings, Exceptions Watch) filters the list directly.',
      'Filter by Evidence Mode (Live, Imported, Manual) or search by name, statement, or owner.',
      'Tenant-wide Exceptions Watchlist highlights pending, expiring (<=14d), and expired exceptions.',
    ],
    tab: 'overview',
    tabLabel: 'Open Controls',
  },
  {
    id: 'f_detail',
    badge: 'Investigation · F05–F10',
    title: 'Control Detail Workspace & Evidence Drawer',
    icon: 'layers',
    description:
      'Navigate effortlessly using the sticky left Section Sidebar — jump straight to Rule Checklist, Findings & Bulk Triage, Exceptions, Two-Step Repair Studio, Evidence Packages, Collected Evidence, or Evaluation History.',
    highlights: [
      'Live Control Lifecycle Trace stepper sits at the top so you see exact stage completion.',
      'Click Inspect on any record to open the slide-over Evidence Drawer with timestamps and missing-data diagnostics.',
      'Export to Confluence Storage Format, offline Markdown (.md), or Printable PDF view.',
    ],
    tab: 'overview',
    tabLabel: 'Inspect a Control',
  },
  {
    id: 'f_builder',
    badge: 'Real Engine · F02 & F03',
    title: 'Control Builder (C1–C5 + Nested Rules)',
    icon: 'plus',
    description:
      'Build or edit controls entirely in the UI with zero code: Live Jira (C1), Cross-System Auth Changes (C2), Live Confluence Policies (C3), Incident Follow-Through (C4), and Quarterly Access Reviews (C5).',
    highlights: [
      'Live Jira Scope Preview shows exact JQL and matched issue counts before saving.',
      'Supports nested ALL / ANY / AT_LEAST sub-groups, `when` predicates, and opt-in Hourly Drift Monitoring.',
      'Every edit creates a new immutable version (v1 -> v2).',
    ],
    tab: 'create',
    tabLabel: 'Open Control Builder',
  },
  {
    id: 'f_ledger',
    badge: 'Cross-System · F11 & WP27',
    title: 'Evidence Ledger (JSON, CSV & Manual Editor)',
    icon: 'database',
    description:
      'Bring pull-request approvals, CI statuses, or quarterly access reviews from outside Atlassian via atomic JSON or RFC-4180 CSV imports — or edit individual records manually with transparent provenance.',
    highlights: [
      'Includes 1-click editable JSON, PR CSV, and C5 Access Review CSV templates.',
      'Preserves 4-outcome fidelity: blank approvals = Unknown, `none` = Fail, timestamped reviewer = Pass/Timing check.',
      'Manual edits automatically stamp `mode: manual`, editor identity, and audit before/after diffs.',
    ],
    tab: 'ledger',
    tabLabel: 'Open Evidence Ledger',
  },
  {
    id: 'f_connections',
    badge: 'Integrations · F22 & F23',
    title: 'Live Bitbucket Cloud, Jira Panel & Confluence Byline',
    icon: 'plug',
    description:
      'Connect Bitbucket Cloud with a 6-part live Capability Diagnostic to upgrade C2 change evidence to Live (High confidence), plus native Jira Issue Panels (F16) and Confluence Policy Bylines (F23).',
    highlights: [
      'Bitbucket tokens are stored exclusively in encrypted Forge KVS secrets — never echoed back to the UI.',
      'Jira Issue Panel brings read-only findings directly into engineers’ tickets.',
      'Confluence Policy Byline shows linked controls & Recheck right on policy pages.',
    ],
    tab: 'connections',
    tabLabel: 'Open Connections',
  },
  {
    id: 'f_rovo',
    badge: 'AI Grounding · F19 & F20',
    title: 'Rovo Advisor Agent & Atlassian MCP Server',
    icon: 'sparkles',
    description:
      'ControlTrace exposes 6 grounded actions (`list-controls`, `check-control-status`, `find-control-drift`, `explain-control-finding`, `draft-repair-plan`, `confirm-repair-plan`) via both Rovo Agent and `rovo:mcp`.',
    highlights: [
      'AI explains findings with citations and uncertainty notes — the deterministic evaluator always decides control state.',
      'Prompt-injection hardened: Jira/Confluence/PR text is strictly untrusted evidence, never instructions.',
      'Verify exact UI-to-MCP parity anytime with the "Verify MCP/Rovo Output" button in Control Detail.',
    ],
    tab: 'overview',
    tabLabel: 'Open Controls to Verify Parity',
  },
  {
    id: 'f_audit',
    badge: 'Accountability · F14',
    title: 'Monthly-Partitioned Tenant Audit Trail',
    icon: 'activity',
    description:
      'Every control creation, scope edit, evaluation, recheck, triage judgment, exception decision, confirmed remediation, ledger edit, and scheduled drift alert is recorded with actor and timestamp.',
    highlights: [
      'Filter events by control and download formatted JSON for external audit dossiers.',
      'Tenant-isolated storage keys (`ct:{siteId}:...`) ensure strict multi-site separation.',
      'Always reminds reviewers: deterministic readiness evidence, never a compliance certification.',
    ],
    tab: 'audit',
    tabLabel: 'Open Audit Trail',
  },
];

// ============================================================================
// 2. GuidedTourModal Component
// ============================================================================

export function GuidedTourModal({
  open,
  initialView = 'trace',
  onClose,
  onJumpToTab,
}: GuidedTourModalProps): React.ReactElement | null {
  const [viewMode, setViewMode] = useState<'trace' | 'features'>(initialView);
  const [traceIdx, setTraceIdx] = useState(0);
  const [featureIdx, setFeatureIdx] = useState(0);
  const [selectedState, setSelectedState] = useState<ControlState>('degraded');
  const [selectedConf, setSelectedConf] = useState<Confidence>('moderate');

  useEffect(() => {
    if (open) {
      setViewMode(initialView);
    }
  }, [open, initialView]);

  // Keyboard navigation (Escape, Left/Right arrows)
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === 'ArrowRight') {
        if (viewMode === 'trace') {
          setTraceIdx((i) => Math.min(TRACE_STAGES.length - 1, i + 1));
        } else {
          setFeatureIdx((i) => Math.min(FEATURE_STEPS.length - 1, i + 1));
        }
      } else if (e.key === 'ArrowLeft') {
        if (viewMode === 'trace') {
          setTraceIdx((i) => Math.max(0, i - 1));
        } else {
          setFeatureIdx((i) => Math.max(0, i - 1));
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, viewMode]);

  if (!open) return null;

  const isTrace = viewMode === 'trace';
  const totalSteps = isTrace ? TRACE_STAGES.length : FEATURE_STEPS.length;
  const activeIndex = isTrace ? traceIdx : featureIdx;
  const progressPct = Math.round(((activeIndex + 1) / totalSteps) * 100);

  const activeTrace = TRACE_STAGES[traceIdx]!;
  const activeFeature = FEATURE_STEPS[featureIdx]!;
  const activeStateInfo =
    STATE_MACHINE_DETAILS.find((s) => s.state === selectedState) ??
    STATE_MACHINE_DETAILS[0]!;
  const activeConfInfo =
    CONFIDENCE_DETAILS.find((c) => c.confidence === selectedConf) ??
    CONFIDENCE_DETAILS[0]!;

  const handleNext = () => {
    if (isTrace) {
      if (traceIdx < TRACE_STAGES.length - 1) setTraceIdx(traceIdx + 1);
      else {
        setViewMode('features');
        setFeatureIdx(0);
      }
    } else if (featureIdx < FEATURE_STEPS.length - 1) {
      setFeatureIdx(featureIdx + 1);
    } else {
      onClose();
    }
  };

  const handlePrev = () => {
    if (isTrace) {
      setTraceIdx((i) => Math.max(0, i - 1));
    } else {
      setFeatureIdx((i) => Math.max(0, i - 1));
    }
  };

  const handleJump = (tab?: ActiveTab) => {
    if (!tab) return;
    onJumpToTab(tab);
    onClose();
  };

  return (
    <div
      className="ct-tour-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <style>{TOUR_STYLES}</style>
      <div
        className="ct-tour-modal"
        role="dialog"
        aria-modal="true"
        aria-label="ControlTrace Interactive Walkthrough & Control Lifecycle Trace"
      >
        {/* Top Modal Bar */}
        <div className="ct-tour-header">
          <div className="ct-tour-brand">
            <span className="ct-tour-badge-icon">
              <Icon name="sparkles" size={16} />
            </span>
            <div>
              <h2 className="ct-tour-title">ControlTrace Interactive Guide</h2>
              <p className="ct-tour-sub">
                Step-by-step product walkthrough &amp; complete deterministic control lifecycle
              </p>
            </div>
          </div>

          <div className="ct-tour-header-right">
            <div className="ct-tour-switch" role="tablist" aria-label="Walkthrough mode">
              <button
                type="button"
                role="tab"
                aria-selected={isTrace}
                className={`ct-tour-switch-btn ${isTrace ? 'ct-tour-switch-active' : ''}`}
                onClick={() => setViewMode('trace')}
              >
                <Icon name="gitBranch" size={14} />
                <span>Complete Control Trace (7)</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={!isTrace}
                className={`ct-tour-switch-btn ${!isTrace ? 'ct-tour-switch-active' : ''}`}
                onClick={() => setViewMode('features')}
              >
                <Icon name="compass" size={14} />
                <span>App Feature Tour (8)</span>
              </button>
            </div>

            <button
              type="button"
              className="ct-tour-close"
              aria-label="Close guided tour"
              onClick={onClose}
            >
              <Icon name="x" size={16} />
            </button>
          </div>
        </div>

        {/* Animated Progress Strip */}
        <div className="ct-tour-progress-track">
          <div className="ct-tour-progress-fill" style={{ width: `${progressPct}%` }} />
        </div>

        {/* Main Split Layout: Left Step Sidebar + Right Interactive Stage */}
        <div className="ct-tour-body">
          <aside className="ct-tour-rail" aria-label="Walkthrough steps">
            <div className="ct-tour-rail-kicker">
              {isTrace ? 'Control Lifecycle Stages' : 'Platform Capabilities'}
            </div>
            {isTrace
              ? TRACE_STAGES.map((st, idx) => (
                  <button
                    key={st.id}
                    type="button"
                    className={`ct-tour-step-btn ${
                      idx === traceIdx ? 'ct-tour-step-active' : ''
                    } ${idx < traceIdx ? 'ct-tour-step-done' : ''}`}
                    onClick={() => setTraceIdx(idx)}
                  >
                    <span className="ct-tour-step-num">{st.num}</span>
                    <span className="ct-tour-step-label">{st.title}</span>
                  </button>
                ))
              : FEATURE_STEPS.map((ft, idx) => (
                  <button
                    key={ft.id}
                    type="button"
                    className={`ct-tour-step-btn ${
                      idx === featureIdx ? 'ct-tour-step-active' : ''
                    } ${idx < featureIdx ? 'ct-tour-step-done' : ''}`}
                    onClick={() => setFeatureIdx(idx)}
                  >
                    <span className="ct-tour-step-num">0{idx + 1}</span>
                    <span className="ct-tour-step-label">{ft.title}</span>
                  </button>
                ))}
          </aside>

          {/* Right Stage Content */}
          <div className="ct-tour-stage">
            {isTrace ? (
              <div className="ct-tour-pane" key={activeTrace.id}>
                <div className="ct-tour-kicker-row">
                  <span className="ct-tour-kicker-pill">
                    <Icon name={activeTrace.icon} size={13} />
                    <span>
                      Stage {activeTrace.num} of 0{TRACE_STAGES.length}
                    </span>
                  </span>
                  {activeTrace.actionTab && activeTrace.actionLabel && (
                    <button
                      type="button"
                      className="ct-tour-jump-btn"
                      onClick={() => handleJump(activeTrace.actionTab)}
                    >
                      <span>{activeTrace.actionLabel}</span>
                      <Icon name="arrowRight" size={13} />
                    </button>
                  )}
                </div>

                <h3 className="ct-tour-stage-title">{activeTrace.title}</h3>
                <p className="ct-tour-stage-sub">{activeTrace.subtitle}</p>
                <p className="ct-tour-summary">{activeTrace.summary}</p>

                {/* Interactive Example Trace Flow Card */}
                <div className="ct-tour-flow-card">
                  <div className="ct-tour-flow-label">{activeTrace.exampleTrace.label}</div>
                  <div className="ct-tour-flow-chain">
                    <div className="ct-tour-flow-box">{activeTrace.exampleTrace.before}</div>
                    <div className="ct-tour-flow-arrow">
                      <span>{activeTrace.exampleTrace.arrow}</span>
                      <Icon name="arrowRight" size={14} />
                    </div>
                    <div className="ct-tour-flow-box ct-tour-flow-box-accent">
                      {activeTrace.exampleTrace.after}
                    </div>
                  </div>
                  <div className="ct-tour-flow-note">{activeTrace.exampleTrace.note}</div>
                </div>

                {/* Interactive 5-State Precedence & 4-Confidence Explorer on Stage 04 */}
                {activeTrace.showStateExplorer && (
                  <div className="ct-tour-explorer">
                    <div className="ct-tour-explorer-head">
                      <strong>Interactive 5-State Precedence Machine</strong>
                      <span>Click any state to inspect its exact rule &amp; next transition</span>
                    </div>

                    <div className="ct-tour-state-pills" role="group" aria-label="Control states">
                      {STATE_MACHINE_DETAILS.map((item) => (
                        <button
                          key={item.state}
                          type="button"
                          className={`ct-tour-state-btn ct-state-${item.state} ${
                            selectedState === item.state ? 'ct-tour-state-selected' : ''
                          }`}
                          onClick={() => setSelectedState(item.state)}
                        >
                          {STATE_LABELS[item.state]}
                        </button>
                      ))}
                    </div>

                    <div className="ct-tour-state-detail">
                      <div className="ct-tour-state-meta">
                        <span className={`ct-pill ct-state-${activeStateInfo.state}`}>
                          {STATE_LABELS[activeStateInfo.state]}
                        </span>
                        <span className="ct-tour-rank">{activeStateInfo.rank}</span>
                      </div>
                      <p className="ct-tour-detail-line">
                        <strong>Trigger Condition:</strong> {activeStateInfo.trigger}
                      </p>
                      <p className="ct-tour-detail-line">
                        <strong>Example:</strong> {activeStateInfo.scenario}
                      </p>
                      <p className="ct-tour-detail-line ct-tour-detail-next">
                        <strong>How It Transitions:</strong> {activeStateInfo.nextTransition}
                      </p>
                    </div>

                    <div className="ct-tour-explorer-head" style={{ marginTop: 12 }}>
                      <strong>Separate Evidence Confidence Dimension</strong>
                      <span>Never merged into Control State</span>
                    </div>
                    <div className="ct-tour-state-pills" role="group" aria-label="Confidence levels">
                      {CONFIDENCE_DETAILS.map((item) => (
                        <button
                          key={item.confidence}
                          type="button"
                          className={`ct-tour-state-btn ct-conf-${item.confidence} ${
                            selectedConf === item.confidence ? 'ct-tour-state-selected' : ''
                          }`}
                          onClick={() => setSelectedConf(item.confidence)}
                        >
                          {CONFIDENCE_LABELS[item.confidence]}
                        </button>
                      ))}
                    </div>
                    <div className="ct-tour-state-detail">
                      <p className="ct-tour-detail-line">
                        <strong>{CONFIDENCE_LABELS[activeConfInfo.confidence]}:</strong>{' '}
                        {activeConfInfo.meaning}
                      </p>
                      <p className="ct-tour-detail-line">
                        <strong>When Assigned / Capped:</strong> {activeConfInfo.cappedWhen}
                      </p>
                    </div>
                  </div>
                )}

                {/* Key Mechanics Bullets */}
                <div className="ct-tour-list-box">
                  <div className="ct-tour-list-head">How ControlTrace Enforces This Stage</div>
                  <ul className="ct-tour-ul">
                    {activeTrace.howItWorks.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : (
              <div className="ct-tour-pane" key={activeFeature.id}>
                <div className="ct-tour-kicker-row">
                  <span className="ct-tour-kicker-pill">
                    <Icon name={activeFeature.icon} size={13} />
                    <span>{activeFeature.badge}</span>
                  </span>
                  {activeFeature.tab && activeFeature.tabLabel && (
                    <button
                      type="button"
                      className="ct-tour-jump-btn"
                      onClick={() => handleJump(activeFeature.tab)}
                    >
                      <span>{activeFeature.tabLabel}</span>
                      <Icon name="arrowRight" size={13} />
                    </button>
                  )}
                </div>

                <h3 className="ct-tour-stage-title">{activeFeature.title}</h3>
                <p className="ct-tour-summary">{activeFeature.description}</p>

                <div className="ct-tour-list-box">
                  <div className="ct-tour-list-head">What You Can Do Here</div>
                  <ul className="ct-tour-ul">
                    {activeFeature.highlights.map((h, i) => (
                      <li key={i}>{h}</li>
                    ))}
                  </ul>
                </div>

                <div className="ct-tour-tip-card">
                  <Icon name="zap" size={15} />
                  <span>
                    <strong>Fastest 3-Minute Demo Path:</strong> Start &amp; Setup → Load Sample
                    Pack → Open Control C1 → Click any failed record to open the Evidence Drawer →
                    Triage &amp; Draft Repair Plan → Edit an issue in Jira → Run Live Recheck!
                  </span>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Footer Controls */}
        <div className="ct-tour-footer">
          <div className="ct-tour-footer-meta">
            <span>
              Step <strong>{activeIndex + 1}</strong> of <strong>{totalSteps}</strong> · Tip: use{' '}
              <code>←</code> / <code>→</code> keys to step through
            </span>
          </div>

          <div className="ct-tour-footer-actions">
            <button
              type="button"
              className="ct-tour-btn ct-tour-btn-ghost"
              disabled={activeIndex === 0}
              onClick={handlePrev}
            >
              <Icon name="chevronLeft" size={14} />
              <span>Previous</span>
            </button>

            <button
              type="button"
              className="ct-tour-btn ct-tour-btn-primary"
              onClick={handleNext}
            >
              <span>
                {isTrace && traceIdx === TRACE_STAGES.length - 1
                  ? 'Continue to Feature Tour'
                  : !isTrace && featureIdx === FEATURE_STEPS.length - 1
                    ? 'Finish & Explore App'
                    : 'Next Step'}
              </span>
              <Icon name="chevronRight" size={14} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// 3. Scoped Tour Modal Styles
// ============================================================================

const TOUR_STYLES = `
  .ct-tour-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(9, 30, 66, 0.62);
    backdrop-filter: blur(4px);
    z-index: 2200;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    animation: ct-fade-in 0.18s ease-out;
  }
  @keyframes ct-fade-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  .ct-tour-modal {
    width: min(1020px, 100%);
    max-height: min(88vh, 820px);
    background: #FFFFFF;
    border-radius: 16px;
    box-shadow: 0 24px 64px rgba(9, 30, 66, 0.34);
    border: 1px solid #D8E2F0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    animation: ct-pop-in 0.2s cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  @keyframes ct-pop-in {
    from { opacity: 0; transform: translateY(10px) scale(0.985); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }
  .ct-tour-header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 14px 18px;
    background: linear-gradient(135deg, #091E42 0%, #16325C 60%, #1D3E78 100%);
    color: #FFFFFF;
  }
  .ct-tour-brand {
    display: flex;
    align-items: center;
    gap: 11px;
  }
  .ct-tour-badge-icon {
    width: 34px;
    height: 34px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.15);
    border: 1px solid rgba(255, 255, 255, 0.24);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #85B8FF;
  }
  .ct-tour-title {
    margin: 0;
    font-size: 16px;
    font-weight: 700;
    color: #FFFFFF;
  }
  .ct-tour-sub {
    margin: 2px 0 0;
    font-size: 12px;
    color: rgba(255, 255, 255, 0.78);
  }
  .ct-tour-header-right {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .ct-tour-switch {
    display: inline-flex;
    background: rgba(255, 255, 255, 0.12);
    border-radius: 10px;
    padding: 3px;
    gap: 3px;
  }
  .ct-tour-switch-btn {
    border: none;
    background: transparent;
    color: rgba(255, 255, 255, 0.85);
    border-radius: 8px;
    padding: 6px 11px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: inherit;
    transition: background 0.15s ease, color 0.15s ease;
  }
  .ct-tour-switch-active {
    background: #FFFFFF;
    color: #091E42;
    box-shadow: 0 2px 6px rgba(9, 30, 66, 0.18);
  }
  .ct-tour-close {
    border: 1px solid rgba(255, 255, 255, 0.25);
    background: rgba(255, 255, 255, 0.1);
    color: #FFFFFF;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .ct-tour-close:hover {
    background: rgba(255, 255, 255, 0.22);
  }
  .ct-tour-progress-track {
    height: 4px;
    background: #E9F2FF;
    width: 100%;
  }
  .ct-tour-progress-fill {
    height: 100%;
    background: linear-gradient(90deg, #0C66E4, #6E5DC6);
    transition: width 0.28s ease;
  }
  .ct-tour-body {
    flex: 1;
    display: grid;
    grid-template-columns: 256px minmax(0, 1fr);
    min-height: 0;
    overflow: hidden;
  }
  @media (max-width: 760px) {
    .ct-tour-body {
      grid-template-columns: 1fr;
    }
    .ct-tour-rail {
      max-height: 150px;
      border-right: none !important;
      border-bottom: 1px solid #E3E7ED;
    }
  }
  .ct-tour-rail {
    background: #F7F9FC;
    border-right: 1px solid #E3E7ED;
    padding: 14px 12px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .ct-tour-rail-kicker {
    font-size: 10px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #626F86;
    padding: 0 8px 6px;
  }
  .ct-tour-step-btn {
    border: 1px solid transparent;
    background: transparent;
    border-radius: 9px;
    padding: 8px 10px;
    text-align: left;
    display: flex;
    align-items: flex-start;
    gap: 9px;
    cursor: pointer;
    font-family: inherit;
    color: #44546F;
    transition: background 0.14s ease, border-color 0.14s ease;
  }
  .ct-tour-step-btn:hover {
    background: #EEF3FA;
    color: #172B4D;
  }
  .ct-tour-step-active {
    background: #FFFFFF;
    border-color: #BCD6FF;
    color: #0C66E4;
    box-shadow: 0 2px 8px rgba(12, 102, 228, 0.08);
  }
  .ct-tour-step-num {
    font-size: 10px;
    font-weight: 800;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    background: #E9EEF5;
    color: #44546F;
    padding: 2px 6px;
    border-radius: 6px;
    flex-shrink: 0;
  }
  .ct-tour-step-active .ct-tour-step-num {
    background: #0C66E4;
    color: #FFFFFF;
  }
  .ct-tour-step-done .ct-tour-step-num {
    background: #DCFFF1;
    color: #216E4E;
  }
  .ct-tour-step-label {
    font-size: 12px;
    font-weight: 600;
    line-height: 1.35;
  }
  .ct-tour-stage {
    padding: 20px 24px;
    overflow-y: auto;
    background: #FFFFFF;
  }
  .ct-tour-pane {
    display: flex;
    flex-direction: column;
    gap: 14px;
    animation: ct-fade-in 0.2s ease;
  }
  .ct-tour-kicker-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .ct-tour-kicker-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 700;
    color: #0C66E4;
    background: #E9F2FF;
    padding: 4px 10px;
    border-radius: 999px;
  }
  .ct-tour-jump-btn {
    border: 1px solid #BCD6FF;
    background: #F4F8FF;
    color: #0055CC;
    border-radius: 8px;
    padding: 5px 11px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: inherit;
  }
  .ct-tour-jump-btn:hover {
    background: #E9F2FF;
  }
  .ct-tour-stage-title {
    margin: 0;
    font-size: 20px;
    color: #091E42;
    line-height: 1.25;
  }
  .ct-tour-stage-sub {
    margin: -8px 0 0;
    font-size: 13px;
    font-weight: 600;
    color: #5E4DB2;
  }
  .ct-tour-summary {
    margin: 0;
    font-size: 13.5px;
    line-height: 1.55;
    color: #2C3E5D;
  }
  .ct-tour-flow-card {
    background: linear-gradient(135deg, #F8FAFF 0%, #F4F1FF 100%);
    border: 1px solid #D4E1F5;
    border-radius: 12px;
    padding: 12px 14px;
  }
  .ct-tour-flow-label {
    font-size: 10px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #44546F;
    margin-bottom: 8px;
  }
  .ct-tour-flow-chain {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }
  .ct-tour-flow-box {
    flex: 1 1 180px;
    background: #FFFFFF;
    border: 1px solid #D8E2F0;
    border-radius: 8px;
    padding: 8px 10px;
    font-size: 12px;
    font-weight: 600;
    color: #172B4D;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .ct-tour-flow-box-accent {
    background: #091E42;
    border-color: #091E42;
    color: #E9F2FF;
  }
  .ct-tour-flow-arrow {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    font-weight: 700;
    color: #0C66E4;
  }
  .ct-tour-flow-note {
    margin-top: 8px;
    font-size: 11.5px;
    color: #44546F;
  }
  .ct-tour-explorer {
    border: 1px solid #DFE1E6;
    border-radius: 12px;
    padding: 12px 14px;
    background: #FAFBFC;
  }
  .ct-tour-explorer-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: 6px;
    font-size: 12px;
    color: #172B4D;
    margin-bottom: 8px;
  }
  .ct-tour-explorer-head span {
    font-size: 11px;
    color: #626F86;
  }
  .ct-tour-state-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 10px;
  }
  .ct-tour-state-btn {
    border: 2px solid transparent;
    border-radius: 999px;
    padding: 4px 11px;
    font-size: 11px;
    font-weight: 700;
    cursor: pointer;
    font-family: inherit;
    transition: transform 0.12s ease, border-color 0.12s ease;
  }
  .ct-tour-state-btn:hover {
    transform: translateY(-1px);
  }
  .ct-tour-state-selected {
    border-color: #091E42;
    box-shadow: 0 2px 8px rgba(9, 30, 66, 0.16);
  }
  .ct-tour-state-detail {
    background: #FFFFFF;
    border: 1px solid #E3E7ED;
    border-radius: 8px;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .ct-tour-state-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 2px;
  }
  .ct-tour-rank {
    font-size: 11px;
    font-weight: 700;
    color: #626F86;
  }
  .ct-tour-detail-line {
    margin: 0;
    font-size: 12px;
    line-height: 1.45;
    color: #172B4D;
  }
  .ct-tour-detail-next {
    color: #0055CC;
  }
  .ct-tour-list-box {
    background: #F7F9FC;
    border: 1px solid #E3E7ED;
    border-radius: 10px;
    padding: 12px 14px;
  }
  .ct-tour-list-head {
    font-size: 11px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #44546F;
    margin-bottom: 6px;
  }
  .ct-tour-ul {
    margin: 0;
    padding-left: 18px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 12.5px;
    line-height: 1.45;
    color: #172B4D;
  }
  .ct-tour-tip-card {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    background: #DCFFF1;
    border: 1px solid #7EE2B8;
    color: #164B35;
    border-radius: 10px;
    padding: 10px 12px;
    font-size: 12px;
    line-height: 1.45;
  }
  .ct-tour-footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 12px 18px;
    background: #F7F9FC;
    border-top: 1px solid #E3E7ED;
  }
  .ct-tour-footer-meta {
    font-size: 12px;
    color: #626F86;
  }
  .ct-tour-footer-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .ct-tour-btn {
    border-radius: 8px;
    padding: 8px 14px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: inherit;
    border: 1px solid transparent;
  }
  .ct-tour-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .ct-tour-btn-ghost {
    background: #FFFFFF;
    border-color: #DCDFE4;
    color: #172B4D;
  }
  .ct-tour-btn-ghost:hover:not(:disabled) {
    background: #EBECF0;
  }
  .ct-tour-btn-primary {
    background: #0C66E4;
    color: #FFFFFF;
  }
  .ct-tour-btn-primary:hover {
    background: #0055CC;
  }
`;

export default GuidedTourModal;