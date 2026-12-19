/**
 * ControlTrace v3 — Deterministic Markdown Evidence Report Renderer (F09)
 *
 * Pure domain module (zero Forge imports) that formats an evaluation into an
 * auditor-readable Markdown dossier so users are never blocked if Confluence
 * write access is unavailable or declined.
 */

import { describeRuleNode } from './evaluator';
import type {
  CheckResult,
  Control,
  EvaluationDiff,
  EvaluationResult,
  Evidence,
  ExceptionRecord,
  Finding,
  SourceLink,
  TriageDecision,
} from './types';

export interface MarkdownEvidenceReportInput {
  control: Control;
  evaluation: EvaluationResult;
  diff?: EvaluationDiff | null;
  evidence: Evidence[];
  triage: Record<string, TriageDecision>;
  exceptions: ExceptionRecord[];
  generatedAt: string;
}

export interface MarkdownEvidenceReport {
  filename: string;
  markdown: string;
}

const DISCLAIMER_TEXT =
  'ControlTrace provides readiness evidence for human review. It is not a certification and does not guarantee compliance.';

function escapeCell(value: string | number | undefined | null): string {
  if (value === undefined || value === null) return '—';
  const text = String(value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
  return text.length > 0 ? text : '—';
}

function formatStateLabel(state: EvaluationResult['state']): string {
  switch (state) {
    case 'ready_for_review':
      return 'Ready for human review';
    case 'at_risk':
      return 'At risk';
    case 'degraded':
      return 'Degraded';
    case 'blocked':
      return 'Blocked';
    case 'insufficient_evidence':
      return 'Insufficient evidence';
  }
}

function formatConfidenceLabel(confidence: EvaluationResult['confidence']): string {
  switch (confidence) {
    case 'high':
      return 'High';
    case 'moderate':
      return 'Moderate';
    case 'low':
      return 'Low';
    case 'unknown':
      return 'Unknown';
  }
}

function formatSourceLink(ref: SourceLink): string {
  const label = escapeCell(ref.label || ref.sourceId);
  if (ref.url) {
    return `[${label}](${ref.url})`;
  }
  return `\`${label}\``;
}

function formatEvidenceSummary(ev: Evidence): {
  identifier: string;
  title: string;
  keyDetail: string;
} {
  switch (ev.kind) {
    case 'jira_issue':
      return {
        identifier: ev.key,
        title: ev.summary,
        keyDetail: `Status: ${ev.status}${ev.assignee ? ` | Owner: ${ev.assignee}` : ' | Unassigned'}${ev.dueDate ? ` | Due: ${ev.dueDate}` : ''}`,
      };
    case 'confluence_page':
      return {
        identifier: `Page ${ev.pageId}`,
        title: ev.title,
        keyDetail: `Space: ${ev.spaceKey} | v${ev.versionNumber} | Updated: ${ev.lastUpdatedAt}`,
      };
    case 'change':
      return {
        identifier: ev.changeId,
        title: ev.title,
        keyDetail: `Repo: ${ev.repository}${ev.mergedAt ? ` | Merged: ${ev.mergedAt}` : ' | Unmerged'} | Approvals: ${ev.approvals?.length ?? 0}`,
      };
    case 'ledger':
      return {
        identifier: ev.provenance.sourceId,
        title: ev.subject,
        keyDetail: `Type: ${ev.recordType} | Occurred: ${ev.occurredAt}`,
      };
  }
}

function sanitizeFilenameSegment(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'control'
  );
}

function formatFindingRow(finding: Finding, triageMap: Record<string, TriageDecision>): string {
  const decision = triageMap[finding.key];
  const triageText = decision
    ? `${decision.decision} by ${decision.decidedBy}${decision.expiresAt ? ` (expires ${decision.expiresAt})` : ''}`
    : finding.status;
  const refsText =
    finding.refs.length > 0 ? finding.refs.map(formatSourceLink).join(', ') : `\`${escapeCell(finding.recordId)}\``;

  return `| ${escapeCell(finding.severity.toUpperCase())} | ${escapeCell(finding.title)} | ${escapeCell(finding.explanation)} | ${escapeCell(triageText)} | ${refsText} |`;
}

function formatCheckRow(check: CheckResult): string {
  const refsText =
    check.refs.length > 0 ? check.refs.map(formatSourceLink).join(', ') : `\`${escapeCell(check.recordId)}\``;
  const statusText = check.excepted ? `${check.status} (excepted)` : check.status;

  return `| \`${escapeCell(check.ruleId)}\` | \`${escapeCell(check.recordId)}\` | ${escapeCell(statusText)} | ${escapeCell(check.severity.toUpperCase())} | ${escapeCell(check.reason)} | ${refsText} |`;
}

export function renderMarkdownEvidenceReport(
  input: MarkdownEvidenceReportInput
): MarkdownEvidenceReport {
  const { control, evaluation, diff, evidence, triage, exceptions, generatedAt } = input;
  const dateStamp = evaluation.evaluatedAt.slice(0, 10) || generatedAt.slice(0, 10);
  const slug = sanitizeFilenameSegment(control.name || control.id);
  const filename = `controltrace-evidence-${slug}-${dateStamp}.md`;

  const lines: string[] = [];

  lines.push(`# ControlTrace Evidence Report: ${control.name}`);
  lines.push('');
  lines.push(`> **Disclaimer:** ${DISCLAIMER_TEXT}`);
  lines.push('');

  // 1. Metadata & Deterministic Outcome
  lines.push('## 1. Evaluation Summary');
  lines.push('');
  lines.push('| Field | Value |');
  lines.push('| :--- | :--- |');
  lines.push(`| Control ID | \`${escapeCell(control.id)}\` (v${control.version}) |`);
  lines.push(`| Evaluation ID | \`${escapeCell(evaluation.id)}\` |`);
  lines.push(`| Control State | **${formatStateLabel(evaluation.state)}** (\`${evaluation.state}\`) |`);
  lines.push(`| Evidence Confidence | **${formatConfidenceLabel(evaluation.confidence)}** (\`${evaluation.confidence}\`) |`);
  lines.push(`| Priority Band | **${evaluation.priority.toUpperCase()}** |`);
  lines.push(`| Evaluated At | ${escapeCell(evaluation.evaluatedAt)} |`);
  lines.push(`| Evaluated By | ${escapeCell(evaluation.evaluatedBy)} |`);
  lines.push(`| Control Owner | ${escapeCell(control.owner ?? 'Unassigned')} |`);
  lines.push(`| Report Exported At | ${escapeCell(generatedAt)} |`);
  lines.push('');

  if (evaluation.confidenceReasons.length > 0) {
    lines.push('**Confidence Reasons:**');
    for (const reason of evaluation.confidenceReasons) {
      lines.push(`- ${reason}`);
    }
    lines.push('');
  }

  if (evaluation.priorityReasons.length > 0) {
    lines.push('**Priority Reasons:**');
    for (const reason of evaluation.priorityReasons) {
      lines.push(`- ${reason}`);
    }
    lines.push('');
  }

  if (evaluation.incompleteReasons.length > 0) {
    lines.push('**Incomplete / Warning Notes:**');
    for (const reason of evaluation.incompleteReasons) {
      lines.push(`- ${reason}`);
    }
    lines.push('');
  }

  // 2. Control Statement, Policy & Rule Definition
  lines.push('## 2. Control Statement & Rules');
  lines.push('');
  lines.push(`**Statement:** ${control.statement}`);
  lines.push('');
  if (control.policy?.url) {
    lines.push(
      `**Policy Source:** [Confluence Policy Page (${control.policy.pageId})](${control.policy.url})`
    );
    lines.push('');
  }
  lines.push('**Plain-Language Rule Tree:**');
  lines.push('```text');
  lines.push(describeRuleNode(control.rules, control.name));
  lines.push('```');
  lines.push('');

  // 3. Scope & Evidence Sources
  lines.push('## 3. Scope & Collection Accounting');
  lines.push('');
  lines.push(
    `- **Population:** Matched ${evaluation.scopeSummary.matched} | Evaluated ${evaluation.scopeSummary.evaluated} | Omitted ${evaluation.scopeSummary.omitted} | Truncated: ${evaluation.scopeSummary.truncated ? 'YES (incomplete)' : 'No'}`
  );
  lines.push(
    `- **Check Counts:** Passed ${evaluation.counts.passed} | Failed ${evaluation.counts.failed} | Unknown ${evaluation.counts.unknown} | Not Applicable ${evaluation.counts.notApplicable}`
  );
  if (evaluation.scopeSummary.permissionNote) {
    lines.push(`- **Visibility Note:** ${evaluation.scopeSummary.permissionNote}`);
  }
  lines.push('');

  if (evaluation.scopeSummary.sources.length > 0) {
    lines.push('| Source System | Mode | Records | Captured At |');
    lines.push('| :--- | :--- | ---: | :--- |');
    for (const src of evaluation.scopeSummary.sources) {
      lines.push(
        `| ${escapeCell(src.system)} | \`${escapeCell(src.mode)}\` | ${src.count} | ${escapeCell(src.capturedAt)} |`
      );
    }
    lines.push('');
  }

  // 4. Recheck Comparison (if previous run exists)
  if (diff) {
    lines.push('## 4. Before / After Comparison (Recheck Diff)');
    lines.push('');
    lines.push(`- **Previous Evaluation:** \`${diff.fromId}\` -> **Current:** \`${diff.toId}\``);
    lines.push(
      `- **State Transition:** \`${diff.stateFrom}\` -> \`${diff.stateTo}\``
    );
    lines.push(
      `- **Confidence Transition:** \`${diff.confidenceFrom}\` -> \`${diff.confidenceTo}\``
    );
    lines.push(
      `- **Finding Changes:** Resolved ${diff.resolved.length} | Introduced ${diff.introduced.length} | Changed ${diff.changed.length} | Unchanged ${diff.unchanged}`
    );
    lines.push('');
  }

  // 5. Findings & Triage Decisions
  lines.push('## 5. Findings & Human Triage');
  lines.push('');
  if (evaluation.findings.length === 0) {
    lines.push('No findings recorded in this evaluation.');
  } else {
    lines.push('| Severity | Finding | Explanation | Status / Triage | Source Links |');
    lines.push('| :--- | :--- | :--- | :--- | :--- |');
    for (const finding of evaluation.findings) {
      lines.push(formatFindingRow(finding, triage));
    }
  }
  lines.push('');

  // 6. Failed & Unknown Rule Checks
  const nonPassingChecks = evaluation.checks.filter(
    (c) => c.status === 'fail' || c.status === 'unknown'
  );
  lines.push('## 6. Failed & Unknown Checks');
  lines.push('');
  if (nonPassingChecks.length === 0) {
    lines.push('No failed or unknown checks in this evaluation.');
  } else {
    lines.push('| Rule | Record | Outcome | Severity | Reason | Citations |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const check of nonPassingChecks) {
      lines.push(formatCheckRow(check));
    }
  }
  lines.push('');

  // 7. Exceptions
  lines.push('## 7. Exceptions');
  lines.push('');
  if (exceptions.length === 0) {
    lines.push('No exceptions recorded for this control.');
  } else {
    lines.push('| Exception ID | Status | Owner | Approver | Expires At | Reason |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const ex of exceptions) {
      lines.push(
        `| \`${escapeCell(ex.id)}\` | ${escapeCell(ex.status)} | ${escapeCell(ex.owner)} | ${escapeCell(ex.approver)} | ${escapeCell(ex.expiresAt)} | ${escapeCell(ex.reason)} |`
      );
    }
  }
  lines.push('');

  // 8. Normalized Evidence Table with Provenance
  lines.push('## 8. Evidence Records & Provenance');
  lines.push('');
  if (evidence.length === 0) {
    lines.push('No normalized evidence records stored for this evaluation.');
  } else {
    lines.push('| Record | Title / Subject | Mode | System | Details | Captured At |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const ev of evidence) {
      const info = formatEvidenceSummary(ev);
      const idCell = ev.provenance.sourceUrl
        ? `[${escapeCell(info.identifier)}](${ev.provenance.sourceUrl})`
        : `\`${escapeCell(info.identifier)}\``;
      const modeCell = ev.provenance.editedBy
        ? `${ev.provenance.mode} (edited by ${ev.provenance.editedBy})`
        : ev.provenance.mode;
      lines.push(
        `| ${idCell} | ${escapeCell(info.title)} | \`${escapeCell(modeCell)}\` | ${escapeCell(ev.provenance.system)} | ${escapeCell(info.keyDetail)} | ${escapeCell(ev.provenance.capturedAt)} |`
      );
    }
  }
  lines.push('');

  return {
    filename,
    markdown: lines.join('\n'),
  };
} 