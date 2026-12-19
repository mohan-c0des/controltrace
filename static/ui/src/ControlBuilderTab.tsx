/**
 * ControlTrace v3 — Create & Edit Control Builder Tab (WP15D-3)
 *
 * Self-contained builder for creating version-1 controls and editing existing
 * controls into immutable new versions (`updateControl`).
 *
 * Supported control patterns:
 * - C1: Live Jira Security Issues (R01–R06) with Scope Preview (F02) & Dry-Run (F03)
 * - C2: Cross-System Auth Changes (R09–R14, Live Bitbucket or Evidence Ledger)
 * - C3: Live Confluence Policies (R02 & R07 — allows `0` days for mutation testing)
 * - C4: Resolved Security Incidents (R08 `linked_item_timing`)
 * - C5: System Access Reviews (R07 90-day freshness + R01 reviewer on `ledger`)
 * - P1/P2: `when` predicates, nested `ALL`/`ANY`/`AT_LEAST` groups, and opt-in
 *   Scheduled Drift Detection (`F21`).
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  CONFIDENCE_LABELS,
  STATE_LABELS,
  callResolver,
  type BannerMessage,
  type BuilderMode,
  type Control,
  type DryRunData,
  type JiraMetadataBundle,
  type ScopePreviewData,
  type Severity,
  type WorkspaceContextData,
} from './types';

// ============================================================================
// 1. Local Rule Draft Types & Default Presets
// ============================================================================

interface BuilderRuleDraft {
  enabled: boolean;
  inNestedGroup?: boolean;
  id: string;
  type:
    | 'owner_required'
    | 'field_required'
    | 'link_required'
    | 'due_date_met'
    | 'within_sla_days'
    | 'freshness'
    | 'linked_item_timing'
    | 'status_allowed'
    | 'linked_issue_required'
    | 'reviewer_approval'
    | 'approval_before_merge'
    | 'exception_valid'
    | 'checks_passed'
    | 'source_consistency';
  label: string;
  severity: Severity;
  params: Record<string, string | number | boolean | string[]>;
}

interface FlattenedLeafRule {
  id: string;
  type: string;
  label: string;
  severity: Severity;
  appliesTo?: string;
  params: Record<string, string | number | boolean | string[]>;
  when?: { field: string; op: string; value?: unknown }[];
  inNestedGroup: boolean;
}

export interface ControlBuilderTabProps {
  workspace: WorkspaceContextData | null;
  editingControl: Control | null;
  initialMode?: BuilderMode;
  onBanner: (banner: BannerMessage) => void;
  onSaved: (control: Control, isUpdate: boolean) => Promise<void>;
  onCancelEdit: () => void;
}

function defaultRuleDrafts(): BuilderRuleDraft[] {
  return [
    {
      enabled: true,
      id: 'r_owner',
      type: 'owner_required',
      label: 'Issue has an assigned owner',
      severity: 'high',
      params: { ownerField: 'assignee' },
    },
    {
      enabled: true,
      id: 'r_due_field',
      type: 'field_required',
      label: 'Issue has a due date',
      severity: 'medium',
      params: { field: 'duedate' },
    },
    {
      enabled: true,
      id: 'r_due_met',
      type: 'due_date_met',
      label: 'Issue meets its due date',
      severity: 'high',
      params: {},
    },
    {
      enabled: false,
      id: 'r_link',
      type: 'link_required',
      label: 'Issue has at least 1 related Jira link',
      severity: 'medium',
      params: { linkType: 'Relates', direction: 'any', min: 1 },
    },
    {
      enabled: false,
      id: 'r_sla_14',
      type: 'within_sla_days',
      label: 'Issue resolved within 14 days',
      severity: 'high',
      params: { days: 14, from: 'createdAt', to: 'resolvedAt' },
    },
  ];
}

function defaultChangeRuleDrafts(): BuilderRuleDraft[] {
  return [
    {
      enabled: true,
      id: 'r09_linked_jira',
      type: 'linked_issue_required',
      label: 'Linked Jira security issue exists',
      severity: 'high',
      params: {},
    },
    {
      enabled: true,
      id: 'r10_sec_approval',
      type: 'reviewer_approval',
      label: 'Security reviewer approved',
      severity: 'critical',
      params: { group: 'security-reviewers', min: 1 },
    },
    {
      enabled: true,
      id: 'r11_before_merge',
      type: 'approval_before_merge',
      label: 'Approval occurred before merge',
      severity: 'critical',
      params: { group: 'security-reviewers' },
    },
    {
      enabled: true,
      id: 'r12_exception',
      type: 'exception_valid',
      label: 'Any referenced exception is valid & unexpired',
      severity: 'high',
      params: {},
    },
    {
      enabled: true,
      id: 'r13_ci_checks',
      type: 'checks_passed',
      label: 'Required automated CI checks passed',
      severity: 'medium',
      params: { requiredChecks: ['ci-security'] },
    },
    {
      enabled: false,
      id: 'r14_consistency',
      type: 'source_consistency',
      label: 'Jira and change evidence agree on linked keys',
      severity: 'medium',
      params: {},
    },
  ];
}

function defaultConfluenceRuleDrafts(): BuilderRuleDraft[] {
  return [
    {
      enabled: true,
      id: 'r02_policy_owner',
      type: 'owner_required',
      label: 'Policy page has an owner:<name> label',
      severity: 'high',
      params: { ownerField: 'ownerLabel' },
    },
    {
      enabled: true,
      id: 'r07_policy_fresh',
      type: 'freshness',
      label: 'Policy page updated within review window',
      severity: 'medium',
      params: { dateField: 'lastUpdatedAt', maxAgeDays: 365 },
    },
  ];
}

function defaultIncidentRuleDrafts(): BuilderRuleDraft[] {
  return [
    {
      enabled: true,
      id: 'r08_followup_timing',
      type: 'linked_item_timing',
      label: 'Resolved incident has linked postmortem within SLA window',
      severity: 'high',
      params: { linkType: 'Relates', maxDaysAfterResolved: 14 },
    },
    {
      enabled: false,
      id: 'r02_incident_owner',
      type: 'owner_required',
      label: 'Incident has an assigned owner',
      severity: 'medium',
      params: { ownerField: 'assignee' },
    },
    {
      enabled: false,
      id: 'r06_incident_sla',
      type: 'within_sla_days',
      label: 'Incident resolved within 14 days',
      severity: 'medium',
      params: { days: 14, from: 'createdAt', to: 'resolvedAt' },
    },
  ];
}

function defaultAccessReviewRuleDrafts(): BuilderRuleDraft[] {
  return [
    {
      enabled: true,
      id: 'r07_ar_fresh',
      type: 'freshness',
      label: 'Access review completed within review window (90 days)',
      severity: 'high',
      params: { dateField: 'occurredAt', maxAgeDays: 90 },
    },
    {
      enabled: true,
      id: 'r01_ar_reviewer',
      type: 'field_required',
      label: 'Access review has a named reviewer',
      severity: 'medium',
      params: { field: 'reviewer' },
    },
  ];
}

function extractLeafRulesFromNode(
  node: unknown,
  insideNested = false
): FlattenedLeafRule[] {
  if (!node || typeof node !== 'object') return [];
  const obj = node as Record<string, unknown>;
  if ('op' in obj && Array.isArray(obj.children)) {
    const out: FlattenedLeafRule[] = [];
    for (const child of obj.children) {
      const childIsGroup =
        Boolean(child) &&
        typeof child === 'object' &&
        'op' in (child as Record<string, unknown>) &&
        Array.isArray((child as Record<string, unknown>).children);
      out.push(...extractLeafRulesFromNode(child, insideNested || childIsGroup));
    }
    return out;
  }
  if (typeof obj.id === 'string' && typeof obj.type === 'string') {
    return [
      {
        id: obj.id,
        type: obj.type,
        label: typeof obj.label === 'string' ? obj.label : obj.id,
        severity: (obj.severity as Severity) || 'medium',
        appliesTo: typeof obj.appliesTo === 'string' ? obj.appliesTo : undefined,
        params:
          (obj.params as Record<string, string | number | boolean | string[]>) ?? {},
        when: Array.isArray(obj.when)
          ? (obj.when as { field: string; op: string; value?: unknown }[])
          : undefined,
        inNestedGroup: insideNested,
      },
    ];
  }
  return [];
}

// ============================================================================
// 2. ControlBuilderTab Component
// ============================================================================

export function ControlBuilderTab({
  workspace,
  editingControl,
  initialMode = 'jira',
  onBanner,
  onSaved,
  onCancelEdit,
}: ControlBuilderTabProps): React.ReactElement {
  const defaultProj =
    workspace?.extensionProjectKey || workspace?.projects[0]?.key || '';
  const defaultSpace = workspace?.confluenceSpaces[0]?.key || '';

  const [metadata, setMetadata] = useState<JiraMetadataBundle | null>(null);
  const [builderMode, setBuilderMode] = useState<BuilderMode>(initialMode);
  const [builderName, setBuilderName] = useState(
    'Critical security issues are owned and scheduled'
  );
  const [builderStatement, setBuilderStatement] = useState(
    'Every in-scope security issue must have an assigned owner, a due date, and meet its target due date.'
  );
  const [builderOwner, setBuilderOwner] = useState(workspace?.actor.displayName || '');
  const [builderSeverity, setBuilderSeverity] = useState<Severity>('high');
  const [builderWindowDays, setBuilderWindowDays] = useState(30);
  const [builderProjectKey, setBuilderProjectKey] = useState(defaultProj);
  const [builderIssueTypes, setBuilderIssueTypes] = useState<string[]>([]);
  const [builderPriorityFilter, setBuilderPriorityFilter] = useState('');
  const [builderExtraJql, setBuilderExtraJql] = useState('');
  const [builderMaxRecords, setBuilderMaxRecords] = useState(200);
  const [builderGroupOp, setBuilderGroupOp] = useState<'all' | 'any' | 'at_least'>('all');
  const [builderGroupMin, setBuilderGroupMin] = useState(1);
  const [builderNestedEnabled, setBuilderNestedEnabled] = useState(false);
  const [builderNestedOp, setBuilderNestedOp] = useState<'all' | 'any' | 'at_least'>('any');
  const [builderNestedMin, setBuilderNestedMin] = useState(1);
  const [builderWhenField, setBuilderWhenField] = useState('');
  const [builderWhenOp, setBuilderWhenOp] = useState<'eq' | 'ne' | 'contains' | 'exists'>('eq');
  const [builderWhenValue, setBuilderWhenValue] = useState('');
  const [builderAllowEmpty, setBuilderAllowEmpty] = useState(false);
  const [builderScheduledDriftEnabled, setBuilderScheduledDriftEnabled] = useState(false);
  const [builderDriftTrackingIssueKey, setBuilderDriftTrackingIssueKey] = useState('');

  const [builderRules, setBuilderRules] = useState<BuilderRuleDraft[]>(defaultRuleDrafts);
  const [builderChangeRules, setBuilderChangeRules] =
    useState<BuilderRuleDraft[]>(defaultChangeRuleDrafts);
  const [builderConfluenceRules, setBuilderConfluenceRules] =
    useState<BuilderRuleDraft[]>(defaultConfluenceRuleDrafts);
  const [builderIncidentRules, setBuilderIncidentRules] =
    useState<BuilderRuleDraft[]>(defaultIncidentRuleDrafts);
  const [builderAccessReviewRules, setBuilderAccessReviewRules] =
    useState<BuilderRuleDraft[]>(defaultAccessReviewRuleDrafts);

  const [builderAccessReviewRecordType, setBuilderAccessReviewRecordType] =
    useState('access_review');
  const [builderAccessReviewMaxAgeDays, setBuilderAccessReviewMaxAgeDays] = useState(90);
  const [builderIncidentLinkType, setBuilderIncidentLinkType] = useState('Relates');
  const [builderIncidentMaxDays, setBuilderIncidentMaxDays] = useState(14);
  const [builderConfluenceSpaceKey, setBuilderConfluenceSpaceKey] = useState(defaultSpace);
  const [builderConfluenceLabels, setBuilderConfluenceLabels] = useState('security-policy');
  const [builderPolicyMaxAgeDays, setBuilderPolicyMaxAgeDays] = useState(365);
  const [builderRepos, setBuilderRepos] = useState('identity-service');
  const [builderPathPatterns, setBuilderPathPatterns] = useState('auth/, identity/');
  const [builderReviewerGroup, setBuilderReviewerGroup] = useState('security-reviewers');
  const [builderRequiredJiraLabel, setBuilderRequiredJiraLabel] = useState('');

  const [scopePreview, setScopePreview] = useState<ScopePreviewData | null>(null);
  const [dryRunResult, setDryRunResult] = useState<DryRunData | null>(null);
  const [builderBusy, setBuilderBusy] = useState<'preview' | 'dryrun' | 'save' | null>(null);

  const loadProjectMetadata = useCallback(async (projectKey?: string) => {
    const res = await callResolver<JiraMetadataBundle>(
      'discoverJiraMetadata',
      projectKey ? { projectKey } : {}
    );
    if (res.ok) {
      setMetadata(res.data);
    }
  }, []);

  const applyModeDefaults = useCallback((nextMode: BuilderMode) => {
    setBuilderMode(nextMode);
    setScopePreview(null);
    setDryRunResult(null);
    if (nextMode === 'change') {
      setBuilderName('Production auth changes require Jira link and pre-merge approval');
      setBuilderStatement(
        'Every sensitive auth code change in the Evidence Ledger must link to a live Jira issue, have pre-merge approval from security-reviewers, and pass required CI checks.'
      );
      setBuilderSeverity('critical');
    } else if (nextMode === 'confluence') {
      setBuilderName('Security policies have named owners and annual review');
      setBuilderStatement(
        'Every Confluence policy page in scope must have an owner:<name> label and be reviewed within the configured freshness window.'
      );
      setBuilderSeverity('high');
    } else if (nextMode === 'incident') {
      setBuilderName('Resolved security incidents have timely postmortem follow-up');
      setBuilderStatement(
        'Every resolved incident in scope must have a linked postmortem or follow-up issue created within the SLA window after resolution.'
      );
      setBuilderSeverity('high');
      setBuilderExtraJql('');
    } else if (nextMode === 'access_review') {
      setBuilderName('In-scope systems have quarterly access reviews (90 days)');
      setBuilderStatement(
        'Every in-scope system must have a completed access review with a named reviewer within the last 90 days.'
      );
      setBuilderSeverity('high');
      setBuilderWindowDays(90);
    } else {
      setBuilderName('Critical security issues are owned and scheduled');
      setBuilderStatement(
        'Every in-scope security issue must have an assigned owner, a due date, and meet its target due date.'
      );
      setBuilderSeverity('high');
    }
  }, []);

  // Hydrate form when editing an existing control, or reset for fresh creation.
  useEffect(() => {
    setScopePreview(null);
    setDryRunResult(null);

    if (!editingControl) {
      setBuilderOwner((prev) => prev || workspace?.actor.displayName || '');
      setBuilderProjectKey((prev) => prev || defaultProj);
      setBuilderConfluenceSpaceKey((prev) => prev || defaultSpace);
      setBuilderGroupOp('all');
      setBuilderGroupMin(1);
      setBuilderNestedEnabled(false);
      setBuilderNestedOp('any');
      setBuilderNestedMin(1);
      setBuilderWhenField('');
      setBuilderWhenOp('eq');
      setBuilderWhenValue('');
      setBuilderScheduledDriftEnabled(false);
      setBuilderDriftTrackingIssueKey('');
      setBuilderRules(defaultRuleDrafts());
      setBuilderChangeRules(defaultChangeRuleDrafts());
      setBuilderConfluenceRules(defaultConfluenceRuleDrafts());
      setBuilderIncidentRules(defaultIncidentRuleDrafts());
      setBuilderAccessReviewRules(defaultAccessReviewRuleDrafts());
      applyModeDefaults(initialMode);
      if (workspace?.jiraConnected && defaultProj) {
        void loadProjectMetadata(defaultProj);
      }
      return;
    }

    const ctrl = editingControl;
    const leaves = extractLeafRulesFromNode(ctrl.rules);
    const leafByType = new Map(leaves.map((l) => [l.type, l]));

    const isLedgerGeneric =
      leaves.some((l) => l.appliesTo === 'ledger') ||
      (Boolean(ctrl.scope.ledger) &&
        !ctrl.scope.ledger!.recordTypes.includes('pull_request'));

    const detectedMode: BuilderMode = ctrl.scope.confluence?.spaceKeys?.length
      ? 'confluence'
      : isLedgerGeneric
        ? 'access_review'
        : ctrl.scope.ledger
          ? 'change'
          : leaves.some((l) => l.type === 'linked_item_timing')
            ? 'incident'
            : 'jira';

    setBuilderMode(detectedMode);
    setBuilderName(ctrl.name);
    setBuilderStatement(ctrl.statement);
    setBuilderOwner(ctrl.owner ?? '');
    setBuilderSeverity(ctrl.severity);
    setBuilderWindowDays(ctrl.reviewWindowDays);
    setBuilderMaxRecords(ctrl.scope.maxRecords ?? 200);
    setBuilderAllowEmpty(Boolean(ctrl.allowEmptyPopulation));
    setBuilderScheduledDriftEnabled(Boolean(ctrl.scheduledDriftEnabled));
    setBuilderDriftTrackingIssueKey(ctrl.driftTrackingIssueKey ?? '');

    const rootGroup = ctrl.rules as {
      op?: 'all' | 'any' | 'at_least';
      min?: number;
      children?: unknown[];
    };
    setBuilderGroupOp(rootGroup?.op ?? 'all');
    setBuilderGroupMin(rootGroup?.min ?? 1);

    const nestedChild = Array.isArray(rootGroup?.children)
      ? (rootGroup.children.find(
          (c) =>
            Boolean(c) &&
            typeof c === 'object' &&
            'op' in (c as Record<string, unknown>) &&
            Array.isArray((c as Record<string, unknown>).children)
        ) as { op?: 'all' | 'any' | 'at_least'; min?: number } | undefined)
      : undefined;

    setBuilderNestedEnabled(Boolean(nestedChild));
    setBuilderNestedOp(nestedChild?.op ?? 'any');
    setBuilderNestedMin(nestedChild?.min ?? 1);

    const firstWhen = leaves.find((l) => l.when && l.when.length > 0)?.when?.[0];
    if (firstWhen) {
      setBuilderWhenField(firstWhen.field);
      setBuilderWhenOp((firstWhen.op as 'eq' | 'ne' | 'contains' | 'exists') || 'eq');
      setBuilderWhenValue(
        firstWhen.value !== undefined && firstWhen.value !== null
          ? String(firstWhen.value)
          : ''
      );
    } else {
      setBuilderWhenField('');
      setBuilderWhenOp('eq');
      setBuilderWhenValue('');
    }

    const ctrlProj = ctrl.scope.jira?.projects?.[0] || defaultProj;
    setBuilderProjectKey(ctrlProj);
    if (ctrlProj) {
      void loadProjectMetadata(ctrlProj);
    }
    setBuilderIssueTypes(ctrl.scope.jira?.issueTypes ?? []);
    setBuilderExtraJql(ctrl.scope.jira?.jql ?? '');
    const prioPred = ctrl.scope.populationFilter?.find(
      (p) => p.field === 'priority' && p.op === 'eq'
    );
    setBuilderPriorityFilter(
      prioPred && prioPred.value !== undefined ? String(prioPred.value) : ''
    );

    if (detectedMode === 'confluence') {
      setBuilderConfluenceSpaceKey(ctrl.scope.confluence?.spaceKeys?.[0] ?? defaultSpace);
      setBuilderConfluenceLabels((ctrl.scope.confluence?.labels ?? []).join(', '));
      const freshRule = leafByType.get('freshness');
      const maxAge = Number(freshRule?.params?.maxAgeDays);
      setBuilderPolicyMaxAgeDays(Number.isFinite(maxAge) ? maxAge : 365);
      setBuilderConfluenceRules(
        defaultConfluenceRuleDrafts().map((d) => {
          const match = leafByType.get(d.type);
          return match
            ? {
                ...d,
                id: match.id,
                enabled: true,
                inNestedGroup: match.inNestedGroup,
                params: match.params,
              }
            : { ...d, enabled: false, inNestedGroup: false };
        })
      );
    } else if (detectedMode === 'access_review') {
      setBuilderAccessReviewRecordType(
        ctrl.scope.ledger?.recordTypes?.[0] ?? 'access_review'
      );
      const freshRule = leafByType.get('freshness');
      const maxAge = Number(freshRule?.params?.maxAgeDays);
      setBuilderAccessReviewMaxAgeDays(Number.isFinite(maxAge) ? maxAge : 90);
      setBuilderAccessReviewRules(
        defaultAccessReviewRuleDrafts().map((d) => {
          const match = leafByType.get(d.type);
          return match
            ? {
                ...d,
                id: match.id,
                enabled: true,
                inNestedGroup: match.inNestedGroup,
                params: match.params,
              }
            : { ...d, enabled: false, inNestedGroup: false };
        })
      );
    } else if (detectedMode === 'change') {
      setBuilderRepos((ctrl.scope.ledger?.repositories ?? []).join(', '));
      setBuilderPathPatterns((ctrl.scope.pathPatterns ?? []).join(', '));
      const revRule = leafByType.get('reviewer_approval');
      setBuilderReviewerGroup(
        typeof revRule?.params?.group === 'string' ? revRule.params.group : ''
      );
      const linkRule = leafByType.get('linked_issue_required');
      setBuilderRequiredJiraLabel(
        typeof linkRule?.params?.label === 'string' ? linkRule.params.label : ''
      );
      setBuilderChangeRules(
        defaultChangeRuleDrafts().map((d) => {
          const match = leafByType.get(d.type);
          return match
            ? {
                ...d,
                id: match.id,
                enabled: true,
                inNestedGroup: match.inNestedGroup,
                params: match.params,
              }
            : { ...d, enabled: false, inNestedGroup: false };
        })
      );
    } else if (detectedMode === 'incident') {
      const timingRule = leafByType.get('linked_item_timing');
      setBuilderIncidentLinkType(
        typeof timingRule?.params?.linkType === 'string'
          ? timingRule.params.linkType
          : 'Relates'
      );
      const maxDays = Number(timingRule?.params?.maxDaysAfterResolved);
      setBuilderIncidentMaxDays(Number.isFinite(maxDays) ? maxDays : 14);
      setBuilderIncidentRules(
        defaultIncidentRuleDrafts().map((d) => {
          const match = leafByType.get(d.type);
          return match
            ? {
                ...d,
                id: match.id,
                enabled: true,
                inNestedGroup: match.inNestedGroup,
                params: match.params,
              }
            : { ...d, enabled: false, inNestedGroup: false };
        })
      );
    } else {
      setBuilderRules(
        defaultRuleDrafts().map((d) => {
          const match = leafByType.get(d.type);
          return match
            ? {
                ...d,
                id: match.id,
                enabled: true,
                inNestedGroup: match.inNestedGroup,
                params: match.params,
              }
            : { ...d, enabled: false, inNestedGroup: false };
        })
      );
    }
  }, [
    applyModeDefaults,
    defaultProj,
    defaultSpace,
    editingControl,
    initialMode,
    loadProjectMetadata,
    workspace?.actor.displayName,
    workspace?.jiraConnected,
  ]);

  const assembleRuleTree = <
    T extends {
      id: string;
      type: string;
      label: string;
      severity: Severity;
      appliesTo: 'jira_issue' | 'confluence_page' | 'change' | 'ledger';
      when?: { field: string; op: 'eq' | 'ne' | 'contains' | 'exists'; value?: unknown }[];
      params: Record<string, string | number | boolean | string[]>;
    },
  >(
    items: { rule: T; inNestedGroup: boolean }[]
  ) => {
    const whenPredicate =
      builderWhenField.trim().length > 0 &&
      (builderWhenOp === 'exists' || builderWhenValue.trim().length > 0)
        ? [
            {
              field: builderWhenField.trim(),
              op: builderWhenOp,
              value:
                builderWhenOp === 'exists' ? undefined : builderWhenValue.trim(),
            },
          ]
        : undefined;

    const attachWhen = (r: T): T => (whenPredicate ? { ...r, when: whenPredicate } : r);

    if (!builderNestedEnabled) {
      return {
        op: builderGroupOp,
        min: builderGroupOp === 'at_least' ? Math.max(1, builderGroupMin) : undefined,
        children: items.map((i) => attachWhen(i.rule)),
      };
    }

    const mainChildren = items
      .filter((i) => !i.inNestedGroup)
      .map((i) => attachWhen(i.rule));
    const nestedChildren = items
      .filter((i) => i.inNestedGroup)
      .map((i) => attachWhen(i.rule));

    if (nestedChildren.length === 0) {
      return {
        op: builderGroupOp,
        min: builderGroupOp === 'at_least' ? Math.max(1, builderGroupMin) : undefined,
        children: mainChildren,
      };
    }

    const nestedGroup = {
      op: builderNestedOp,
      min: builderNestedOp === 'at_least' ? Math.max(1, builderNestedMin) : undefined,
      label: 'Nested Sub-Group',
      children: nestedChildren,
    };

    return {
      op: builderGroupOp,
      min: builderGroupOp === 'at_least' ? Math.max(1, builderGroupMin) : undefined,
      children: [...mainChildren, nestedGroup],
    };
  };

  const buildCandidatePayload = () => {
    const driftPatch = {
      scheduledDriftEnabled: builderScheduledDriftEnabled,
      driftTrackingIssueKey:
        builderDriftTrackingIssueKey.trim().toUpperCase() || undefined,
    };

    if (builderMode === 'access_review') {
      const parsedAge = Number(builderAccessReviewMaxAgeDays);
      const safeMaxAgeDays = Number.isFinite(parsedAge)
        ? Math.max(0, Math.floor(parsedAge))
        : 90;

      const activeArRules = builderAccessReviewRules
        .filter((r) => r.enabled)
        .map((r) => {
          const params: Record<string, string | number | boolean | string[]> = { ...r.params };
          if (r.type === 'freshness') {
            params.maxAgeDays = safeMaxAgeDays;
          }
          return {
            inNestedGroup: Boolean(r.inNestedGroup),
            rule: {
              id: r.id,
              type: r.type,
              label: r.label,
              severity: r.severity,
              appliesTo: 'ledger' as const,
              params,
            },
          };
        });

      return {
        name: builderName.trim(),
        statement: builderStatement.trim(),
        owner: builderOwner.trim() || undefined,
        severity: builderSeverity,
        reviewWindowDays: Math.max(0, Number(builderWindowDays) || 90),
        scope: {
          ledger: {
            recordTypes: [builderAccessReviewRecordType.trim() || 'access_review'],
          },
          maxRecords: Math.max(1, Math.min(2000, Number(builderMaxRecords) || 200)),
        },
        rules: assembleRuleTree(activeArRules),
        allowEmptyPopulation: builderAllowEmpty,
        ...driftPatch,
      };
    }

    if (builderMode === 'confluence') {
      const labels = builderConfluenceLabels
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const parsedMaxAge = Number(builderPolicyMaxAgeDays);
      const safeMaxAgeDays = Number.isFinite(parsedMaxAge)
        ? Math.max(0, Math.floor(parsedMaxAge))
        : 365;

      const activeConfluenceRules = builderConfluenceRules
        .filter((r) => r.enabled)
        .map((r) => {
          const params: Record<string, string | number | boolean | string[]> = { ...r.params };
          if (r.type === 'freshness') {
            params.maxAgeDays = safeMaxAgeDays;
          }
          return {
            inNestedGroup: Boolean(r.inNestedGroup),
            rule: {
              id: r.id,
              type: r.type,
              label: r.label,
              severity: r.severity,
              appliesTo: 'confluence_page' as const,
              params,
            },
          };
        });

      return {
        name: builderName.trim(),
        statement: builderStatement.trim(),
        owner: builderOwner.trim() || undefined,
        severity: builderSeverity,
        reviewWindowDays: Math.max(0, Number(builderWindowDays) || 30),
        scope: {
          confluence: {
            spaceKeys: builderConfluenceSpaceKey ? [builderConfluenceSpaceKey] : [],
            labels: labels.length > 0 ? labels : undefined,
          },
          maxRecords: Math.max(1, Math.min(2000, Number(builderMaxRecords) || 200)),
        },
        rules: assembleRuleTree(activeConfluenceRules),
        allowEmptyPopulation: builderAllowEmpty,
        ...driftPatch,
      };
    }

    if (builderMode === 'change') {
      const repos = builderRepos
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const pathPatterns = builderPathPatterns
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const activeChangeRules = builderChangeRules
        .filter((r) => r.enabled)
        .map((r) => {
          const params: Record<string, string | number | boolean | string[]> = { ...r.params };
          if (r.type === 'reviewer_approval' || r.type === 'approval_before_merge') {
            if (builderReviewerGroup.trim()) {
              params.group = builderReviewerGroup.trim();
            } else {
              delete params.group;
            }
          }
          if (r.type === 'linked_issue_required') {
            if (builderRequiredJiraLabel.trim()) {
              params.label = builderRequiredJiraLabel.trim();
            } else {
              delete params.label;
            }
          }
          return {
            inNestedGroup: Boolean(r.inNestedGroup),
            rule: {
              id: r.id,
              type: r.type,
              label: r.label,
              severity: r.severity,
              appliesTo: 'change' as const,
              params,
            },
          };
        });

      return {
        name: builderName.trim(),
        statement: builderStatement.trim(),
        owner: builderOwner.trim() || undefined,
        severity: builderSeverity,
        reviewWindowDays: Math.max(0, Number(builderWindowDays) || 30),
        scope: {
          jira: builderProjectKey ? { projects: [builderProjectKey] } : undefined,
          ledger: {
            recordTypes: ['pull_request'],
            repositories: repos.length > 0 ? repos : undefined,
          },
          pathPatterns: pathPatterns.length > 0 ? pathPatterns : undefined,
          maxRecords: Math.max(1, Math.min(2000, Number(builderMaxRecords) || 200)),
        },
        rules: assembleRuleTree(activeChangeRules),
        allowEmptyPopulation: builderAllowEmpty,
        ...driftPatch,
      };
    }

    if (builderMode === 'incident') {
      const parsedDays = Number(builderIncidentMaxDays);
      const safeMaxDays = Number.isFinite(parsedDays)
        ? Math.max(0, Math.floor(parsedDays))
        : 14;

      const activeIncidentRules = builderIncidentRules
        .filter((r) => r.enabled)
        .map((r) => {
          const params: Record<string, string | number | boolean | string[]> = { ...r.params };
          if (r.type === 'linked_item_timing') {
            params.linkType = builderIncidentLinkType.trim() || 'Relates';
            params.maxDaysAfterResolved = safeMaxDays;
          }
          return {
            inNestedGroup: Boolean(r.inNestedGroup),
            rule: {
              id: r.id,
              type: r.type,
              label: r.label,
              severity: r.severity,
              appliesTo: 'jira_issue' as const,
              params,
            },
          };
        });

      return {
        name: builderName.trim(),
        statement: builderStatement.trim(),
        owner: builderOwner.trim() || undefined,
        severity: builderSeverity,
        reviewWindowDays: Math.max(0, Number(builderWindowDays) || 30),
        scope: {
          jira: {
            projects: builderProjectKey ? [builderProjectKey] : [],
            issueTypes: builderIssueTypes.length > 0 ? builderIssueTypes : undefined,
            jql: builderExtraJql.trim() || undefined,
          },
          maxRecords: Math.max(1, Math.min(2000, Number(builderMaxRecords) || 200)),
        },
        rules: assembleRuleTree(activeIncidentRules),
        allowEmptyPopulation: builderAllowEmpty,
        ...driftPatch,
      };
    }

    const activeRules = builderRules
      .filter((r) => r.enabled)
      .map((r) => ({
        inNestedGroup: Boolean(r.inNestedGroup),
        rule: {
          id: r.id,
          type: r.type,
          label: r.label,
          severity: r.severity,
          appliesTo: 'jira_issue' as const,
          params: r.params,
        },
      }));

    const preservedNonPriorityFilters = editingControl?.scope.populationFilter?.filter(
      (p) => !(p.field === 'priority' && p.op === 'eq')
    );
    const populationFilter = builderPriorityFilter.trim()
      ? [
          ...(preservedNonPriorityFilters ?? []),
          { field: 'priority', op: 'eq' as const, value: builderPriorityFilter.trim() },
        ]
      : preservedNonPriorityFilters && preservedNonPriorityFilters.length > 0
        ? preservedNonPriorityFilters
        : undefined;

    return {
      name: builderName.trim(),
      statement: builderStatement.trim(),
      owner: builderOwner.trim() || undefined,
      severity: builderSeverity,
      reviewWindowDays: Math.max(0, Number(builderWindowDays) || 30),
      scope: {
        jira: {
          projects: builderProjectKey ? [builderProjectKey] : [],
          issueTypes: builderIssueTypes.length > 0 ? builderIssueTypes : undefined,
          jql: builderExtraJql.trim() || undefined,
        },
        populationFilter,
        maxRecords: Math.max(1, Math.min(2000, Number(builderMaxRecords) || 200)),
      },
      rules: assembleRuleTree(activeRules),
      allowEmptyPopulation: builderAllowEmpty,
      ...driftPatch,
    };
  };

  const handlePreviewScope = async () => {
    if (!builderProjectKey) {
      onBanner({ tone: 'warning', text: 'Select a Jira project first.' });
      return;
    }
    setBuilderBusy('preview');
    setScopePreview(null);
    const candidate = buildCandidatePayload();
    const res = await callResolver<ScopePreviewData>('previewJiraScope', {
      scope: candidate.scope.jira,
      populationFilter:
        'populationFilter' in candidate.scope
          ? candidate.scope.populationFilter
          : undefined,
      maxRecords: candidate.scope.maxRecords,
      previewLimit: 6,
    });
    setBuilderBusy(null);
    if (res.ok) {
      setScopePreview(res.data);
      if (!res.data.ok && res.data.error) {
        onBanner({
          tone: 'error',
          text: `Scope preview error: ${res.data.error.message}`,
        });
      }
    } else {
      onBanner({ tone: 'error', text: `Scope preview failed: ${res.error.message}` });
    }
  };

  const handleDryRun = async () => {
    const candidate = buildCandidatePayload();
    if (candidate.rules.children.length === 0) {
      onBanner({ tone: 'warning', text: 'Enable at least one rule before dry-run.' });
      return;
    }
    setBuilderBusy('dryrun');
    setDryRunResult(null);
    const res = await callResolver<DryRunData>('dryRunControl', {
      control: candidate,
      maxPreviewRecords: 50,
    });
    setBuilderBusy(null);
    if (res.ok) {
      setDryRunResult(res.data);
    } else {
      onBanner({ tone: 'error', text: `Dry-run failed: ${res.error.message}` });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const candidate = buildCandidatePayload();
    if ((builderMode === 'jira' || builderMode === 'incident') && !builderProjectKey) {
      onBanner({ tone: 'warning', text: 'Select a Jira project first.' });
      return;
    }
    if (builderMode === 'confluence' && !builderConfluenceSpaceKey) {
      onBanner({ tone: 'warning', text: 'Select a Confluence space first.' });
      return;
    }
    if (candidate.rules.children.length === 0) {
      onBanner({ tone: 'warning', text: 'Enable at least one rule before saving.' });
      return;
    }

    setBuilderBusy('save');
    const isUpdating = Boolean(editingControl);
    const res = isUpdating
      ? await callResolver<{ control: Control; ruleDescription: string }>('updateControl', {
          controlId: editingControl!.id,
          patch: candidate,
        })
      : await callResolver<{ control: Control; ruleDescription: string }>(
          'createControl',
          candidate
        );
    setBuilderBusy(null);

    if (!res.ok) {
      onBanner({
        tone: 'error',
        text: `Could not ${isUpdating ? 'update' : 'create'} control: ${res.error.message}`,
      });
      return;
    }

    await onSaved(res.data.control, isUpdating);
  };

  const activeDraftList =
    builderMode === 'jira'
      ? builderRules
      : builderMode === 'change'
        ? builderChangeRules
        : builderMode === 'confluence'
          ? builderConfluenceRules
          : builderMode === 'access_review'
            ? builderAccessReviewRules
            : builderIncidentRules;

  const updateActiveDraftList = (
    updater: (prev: BuilderRuleDraft[]) => BuilderRuleDraft[]
  ) => {
    if (builderMode === 'jira') setBuilderRules(updater);
    else if (builderMode === 'change') setBuilderChangeRules(updater);
    else if (builderMode === 'confluence') setBuilderConfluenceRules(updater);
    else if (builderMode === 'access_review') setBuilderAccessReviewRules(updater);
    else setBuilderIncidentRules(updater);
  };

  return (
    <section className="ct-section">
      <form className="ct-card" onSubmit={(e) => void handleSubmit(e)}>
        <div className="ct-card-head">
          <div>
            <h2>
              {editingControl
                ? `Edit Control (v${editingControl.version} → v${editingControl.version + 1})`
                : builderMode === 'jira'
                  ? 'Create Live Jira Security Control (C1)'
                  : builderMode === 'change'
                    ? 'Create Cross-System Change Control (C2)'
                    : builderMode === 'confluence'
                      ? 'Create Live Confluence Policy Control (C3)'
                      : builderMode === 'access_review'
                        ? 'Create System Access Review Control (C5)'
                        : 'Create Incident Follow-Through Control (C4)'}
            </h2>
            <p className="ct-muted ct-small">
              {editingControl
                ? 'Saving creates a new immutable control version; historical evaluations keep pointing to the version they ran.'
                : builderMode === 'jira'
                  ? 'Define scope against your real Jira projects, preview matched issues, dry-run your rule tree, and save.'
                  : builderMode === 'change'
                    ? 'Evaluate live Bitbucket Cloud or Evidence Ledger code changes against live Jira issue resolution with rules R09–R14.'
                    : builderMode === 'confluence'
                      ? 'Verify live Confluence policy pages for required owner:<name> labels (R02) and review freshness (R07 — supports 0 days for mutation testing).'
                      : builderMode === 'access_review'
                        ? 'Verify quarterly system access reviews imported via JSON or CSV in the Evidence Ledger (R07 90-day freshness + R01 reviewer required).'
                        : 'Verify resolved Jira incidents have a linked postmortem or follow-up created within your SLA window (R08).'}
            </p>
          </div>
          <div className="ct-btn-row">
            {editingControl ? (
              <button
                type="button"
                className="ct-btn ct-btn-secondary"
                onClick={onCancelEdit}
              >
                Cancel Edit
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className={`ct-btn ${
                    builderMode === 'jira' ? 'ct-btn-primary' : 'ct-btn-secondary'
                  }`}
                  onClick={() => applyModeDefaults('jira')}
                >
                  Live Jira (C1)
                </button>
                <button
                  type="button"
                  className={`ct-btn ${
                    builderMode === 'change' ? 'ct-btn-primary' : 'ct-btn-secondary'
                  }`}
                  onClick={() => applyModeDefaults('change')}
                >
                  Changes (C2)
                </button>
                <button
                  type="button"
                  className={`ct-btn ${
                    builderMode === 'confluence' ? 'ct-btn-primary' : 'ct-btn-secondary'
                  }`}
                  onClick={() => applyModeDefaults('confluence')}
                >
                  Policies (C3)
                </button>
                <button
                  type="button"
                  className={`ct-btn ${
                    builderMode === 'incident' ? 'ct-btn-primary' : 'ct-btn-secondary'
                  }`}
                  onClick={() => applyModeDefaults('incident')}
                >
                  Incidents (C4)
                </button>
                <button
                  type="button"
                  className={`ct-btn ${
                    builderMode === 'access_review' ? 'ct-btn-primary' : 'ct-btn-secondary'
                  }`}
                  onClick={() => applyModeDefaults('access_review')}
                >
                  Access Reviews (C5)
                </button>
              </>
            )}
          </div>
        </div>

        <div className="ct-form-grid ct-mt-12">
          <label className="ct-field">
            <span>Control Name</span>
            <input
              type="text"
              required
              value={builderName}
              onChange={(e) => setBuilderName(e.target.value)}
            />
          </label>

          <label className="ct-field">
            <span>Control Owner</span>
            <input
              type="text"
              value={builderOwner}
              onChange={(e) => setBuilderOwner(e.target.value)}
              placeholder="Security Ops"
            />
          </label>

          <label className="ct-field ct-field-full">
            <span>Control Statement</span>
            <textarea
              rows={2}
              required
              value={builderStatement}
              onChange={(e) => setBuilderStatement(e.target.value)}
            />
          </label>

          {builderMode === 'access_review' ? (
            <label className="ct-field">
              <span>Ledger Record Type (C5)</span>
              <input
                type="text"
                value={builderAccessReviewRecordType}
                onChange={(e) => setBuilderAccessReviewRecordType(e.target.value)}
                placeholder="access_review"
              />
            </label>
          ) : builderMode !== 'confluence' ? (
            <label className="ct-field">
              <span>
                {builderMode === 'jira' || builderMode === 'incident'
                  ? 'Jira Project'
                  : 'Linked Jira Project (for remediation & context)'}
              </span>
              <select
                value={builderProjectKey}
                onChange={(e) => {
                  const nextProj = e.target.value;
                  setBuilderProjectKey(nextProj);
                  setBuilderIssueTypes([]);
                  setScopePreview(null);
                  if (nextProj) void loadProjectMetadata(nextProj);
                }}
              >
                <option value="">Select a Jira project...</option>
                {(metadata?.projects ?? workspace?.projects ?? []).map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.key} — {p.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <label className="ct-field">
              <span>Confluence Space</span>
              <select
                value={builderConfluenceSpaceKey}
                onChange={(e) => setBuilderConfluenceSpaceKey(e.target.value)}
              >
                <option value="">Select a Confluence space...</option>
                {(workspace?.confluenceSpaces ?? []).map((sp) => (
                  <option key={sp.id} value={sp.key}>
                    {sp.key} — {sp.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="ct-field">
            <span>Severity</span>
            <select
              value={builderSeverity}
              onChange={(e) => setBuilderSeverity(e.target.value as Severity)}
            >
              <option value="critical">Critical</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
          </label>

          {builderMode === 'jira' ? (
            <>
              <label className="ct-field">
                <span>Population Filter — Priority (optional)</span>
                <input
                  type="text"
                  value={builderPriorityFilter}
                  onChange={(e) => setBuilderPriorityFilter(e.target.value)}
                  placeholder="e.g. High or Critical (leave blank for all)"
                />
              </label>

              <label className="ct-field">
                <span>Max Records Cap</span>
                <input
                  type="number"
                  min={1}
                  max={2000}
                  value={builderMaxRecords}
                  onChange={(e) => setBuilderMaxRecords(Number(e.target.value))}
                />
              </label>

              <label className="ct-field ct-field-full">
                <span>Additional JQL Filter (optional)</span>
                <input
                  type="text"
                  value={builderExtraJql}
                  onChange={(e) => setBuilderExtraJql(e.target.value)}
                  placeholder='e.g. labels = "security" AND statusCategory != Done'
                />
              </label>

              {metadata && metadata.issueTypes.length > 0 && (
                <div className="ct-field ct-field-full">
                  <span>Filter by Issue Types (leave all unchecked to include all types)</span>
                  <div className="ct-chip-row">
                    {metadata.issueTypes.map((it) => {
                      const checked = builderIssueTypes.includes(it.name);
                      return (
                        <label key={it.id} className="ct-check-chip">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setBuilderIssueTypes((prev) => [...prev, it.name]);
                              } else {
                                setBuilderIssueTypes((prev) =>
                                  prev.filter((name) => name !== it.name)
                                );
                              }
                            }}
                          />
                          <span>{it.name}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          ) : builderMode === 'incident' ? (
            <>
              <label className="ct-field">
                <span>Required Follow-Up Link Type (R08)</span>
                <input
                  type="text"
                  value={builderIncidentLinkType}
                  onChange={(e) => setBuilderIncidentLinkType(e.target.value)}
                  placeholder="Relates"
                />
              </label>

              <label className="ct-field">
                <span>Max Days After Resolution (R08)</span>
                <input
                  type="number"
                  min={0}
                  max={365}
                  value={builderIncidentMaxDays}
                  onChange={(e) => setBuilderIncidentMaxDays(Number(e.target.value))}
                />
              </label>

              <label className="ct-field ct-field-full">
                <span>Incident JQL Filter (optional)</span>
                <input
                  type="text"
                  value={builderExtraJql}
                  onChange={(e) => setBuilderExtraJql(e.target.value)}
                  placeholder='e.g. labels = "sec-incident" (leave blank for all issues in project)'
                />
              </label>
            </>
          ) : builderMode === 'change' ? (
            <>
              <label className="ct-field">
                <span>Target Repositories (comma-separated, optional)</span>
                <input
                  type="text"
                  value={builderRepos}
                  onChange={(e) => setBuilderRepos(e.target.value)}
                  placeholder="e.g. identity-service, billing-api"
                />
              </label>

              <label className="ct-field">
                <span>Sensitive Path Prefixes (comma-separated)</span>
                <input
                  type="text"
                  value={builderPathPatterns}
                  onChange={(e) => setBuilderPathPatterns(e.target.value)}
                  placeholder="e.g. auth/, identity/"
                />
              </label>

              <label className="ct-field">
                <span>Required Reviewer Group (R10 / R11)</span>
                <input
                  type="text"
                  value={builderReviewerGroup}
                  onChange={(e) => setBuilderReviewerGroup(e.target.value)}
                  placeholder="e.g. security-reviewers (leave blank for any)"
                />
              </label>

              <label className="ct-field">
                <span>Required Linked Jira Label (R09, optional)</span>
                <input
                  type="text"
                  value={builderRequiredJiraLabel}
                  onChange={(e) => setBuilderRequiredJiraLabel(e.target.value)}
                  placeholder="e.g. security-review (leave blank for any Jira issue)"
                />
              </label>
            </>
          ) : builderMode === 'access_review' ? (
            <>
              <label className="ct-field">
                <span>Max Access Review Age (Days — R07 Freshness)</span>
                <input
                  type="number"
                  min={0}
                  max={365}
                  value={builderAccessReviewMaxAgeDays}
                  onChange={(e) => setBuilderAccessReviewMaxAgeDays(Number(e.target.value))}
                />
              </label>

              <label className="ct-field">
                <span>Max Records Cap</span>
                <input
                  type="number"
                  min={1}
                  max={2000}
                  value={builderMaxRecords}
                  onChange={(e) => setBuilderMaxRecords(Number(e.target.value))}
                />
              </label>
            </>
          ) : (
            <>
              <label className="ct-field">
                <span>Policy Page Labels Filter (comma-separated, optional)</span>
                <input
                  type="text"
                  value={builderConfluenceLabels}
                  onChange={(e) => setBuilderConfluenceLabels(e.target.value)}
                  placeholder="e.g. security-policy (leave blank for all pages in space)"
                />
              </label>

              <label className="ct-field">
                <span>Max Policy Review Age (Days — R07 Freshness, 0 allowed)</span>
                <input
                  type="number"
                  min={0}
                  max={3650}
                  value={builderPolicyMaxAgeDays}
                  onChange={(e) => setBuilderPolicyMaxAgeDays(Number(e.target.value))}
                />
              </label>
            </>
          )}

          <label className="ct-field">
            <span>Rule Combination Logic</span>
            <select
              value={builderGroupOp}
              onChange={(e) =>
                setBuilderGroupOp(e.target.value as 'all' | 'any' | 'at_least')
              }
            >
              <option value="all">ALL enabled rules must pass</option>
              <option value="any">ANY enabled rule may pass</option>
              <option value="at_least">AT LEAST N enabled rules must pass</option>
            </select>
          </label>

          {builderGroupOp === 'at_least' ? (
            <label className="ct-field">
              <span>Minimum Passing Rules (N)</span>
              <input
                type="number"
                min={1}
                max={activeDraftList.length}
                value={builderGroupMin}
                onChange={(e) => setBuilderGroupMin(Number(e.target.value))}
              />
            </label>
          ) : (
            <label className="ct-field">
              <span>Evidence Freshness Window (Days)</span>
              <input
                type="number"
                min={0}
                max={365}
                value={builderWindowDays}
                onChange={(e) => setBuilderWindowDays(Number(e.target.value))}
              />
            </label>
          )}
        </div>

        {/* P1 Applicability `when` Predicate & Nested Rule Group Controls (WP17) */}
        <div className="ct-subbox ct-mt-12">
          <span className="ct-kpi-label">
            Advanced Rule Logic (Optional — Applicability &amp; Nested Groups)
          </span>
          <div className="ct-form-grid ct-mt-8">
            <label className="ct-field">
              <span>Rule `when` Field (non-matching records become N/A)</span>
              <select
                value={builderWhenField}
                onChange={(e) => setBuilderWhenField(e.target.value)}
              >
                <option value="">None (apply to full population)</option>
                <option value="priority">priority</option>
                <option value="statusCategory">statusCategory</option>
                <option value="labels">labels</option>
                <option value="issueType">issueType</option>
                <option value="repository">repository</option>
              </select>
            </label>

            {builderWhenField && (
              <>
                <label className="ct-field">
                  <span>Operator</span>
                  <select
                    value={builderWhenOp}
                    onChange={(e) =>
                      setBuilderWhenOp(
                        e.target.value as 'eq' | 'ne' | 'contains' | 'exists'
                      )
                    }
                  >
                    <option value="eq">equals (eq)</option>
                    <option value="ne">not equals (ne)</option>
                    <option value="contains">contains</option>
                    <option value="exists">exists</option>
                  </select>
                </label>
                {builderWhenOp !== 'exists' && (
                  <label className="ct-field">
                    <span>Match Value</span>
                    <input
                      type="text"
                      value={builderWhenValue}
                      onChange={(e) => setBuilderWhenValue(e.target.value)}
                      placeholder="e.g. Critical, done, or security"
                    />
                  </label>
                )}
              </>
            )}
          </div>

          <label className="ct-check-inline ct-mt-8">
            <input
              type="checkbox"
              checked={builderNestedEnabled}
              onChange={(e) => setBuilderNestedEnabled(e.target.checked)}
            />
            <span>
              Enable nested rule sub-group (combine main rules with an inner ALL / ANY /
              AT_LEAST group)
            </span>
          </label>

          {builderNestedEnabled && (
            <div className="ct-form-grid ct-mt-8">
              <label className="ct-field">
                <span>Nested Sub-Group Operator</span>
                <select
                  value={builderNestedOp}
                  onChange={(e) =>
                    setBuilderNestedOp(e.target.value as 'all' | 'any' | 'at_least')
                  }
                >
                  <option value="any">ANY rule in sub-group passes</option>
                  <option value="all">ALL rules in sub-group pass</option>
                  <option value="at_least">AT LEAST N rules in sub-group pass</option>
                </select>
              </label>
              {builderNestedOp === 'at_least' && (
                <label className="ct-field">
                  <span>Sub-Group Minimum (N)</span>
                  <input
                    type="number"
                    min={1}
                    max={10}
                    value={builderNestedMin}
                    onChange={(e) => setBuilderNestedMin(Number(e.target.value))}
                  />
                </label>
              )}
            </div>
          )}
        </div>

        {/* Declarative Rule Picker */}
        <div className="ct-mt-12">
          <span className="ct-kpi-label">
            {builderMode === 'jira'
              ? 'Declarative Jira Rules (R01–R06)'
              : builderMode === 'change'
                ? 'Declarative Cross-System Change Rules (R09–R14)'
                : builderMode === 'confluence'
                  ? 'Declarative Confluence Policy Rules (R02 & R07)'
                  : builderMode === 'access_review'
                    ? 'Declarative System Access Review Rules (R07 & R01)'
                    : 'Declarative Incident Follow-Through Rules (R08, R02 & R06)'}
          </span>
          <div className="ct-rule-list ct-mt-8">
            {activeDraftList.map((rule, idx) => (
              <div
                key={rule.id}
                className="ct-rule-row"
                style={{ justifyContent: 'space-between' }}
              >
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    flex: 1,
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={rule.enabled}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      updateActiveDraftList((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, enabled: checked } : item
                        )
                      );
                    }}
                  />
                  <div className="ct-rule-info">
                    <strong>{rule.label}</strong>
                    <span className="ct-small ct-muted">
                      ({rule.type} · {rule.severity})
                    </span>
                  </div>
                </label>

                {builderNestedEnabled && rule.enabled && (
                  <label className="ct-check-chip">
                    <input
                      type="checkbox"
                      checked={Boolean(rule.inNestedGroup)}
                      onChange={(e) => {
                        const inSub = e.target.checked;
                        updateActiveDraftList((prev) =>
                          prev.map((item, i) =>
                            i === idx ? { ...item, inNestedGroup: inSub } : item
                          )
                        );
                      }}
                    />
                    <span>In Nested Sub-Group</span>
                  </label>
                )}
              </div>
            ))}
          </div>
        </div>

        <label className="ct-check-inline ct-mt-12">
          <input
            type="checkbox"
            checked={builderAllowEmpty}
            onChange={(e) => setBuilderAllowEmpty(e.target.checked)}
          />
          <span>
            Allow empty population (if unchecked, 0 matching records yields Insufficient
            Evidence)
          </span>
        </label>

        {/* Opt-In Scheduled Drift Monitoring (WP15A / F21) */}
        <div className="ct-subbox ct-mt-12">
          <span className="ct-kpi-label">
            Continuous Monitoring — Scheduled Drift Detection (F21)
          </span>
          <label className="ct-check-inline ct-mt-8">
            <input
              type="checkbox"
              checked={builderScheduledDriftEnabled}
              onChange={(e) => setBuilderScheduledDriftEnabled(e.target.checked)}
            />
            <span>
              Enable hourly scheduled drift checks (records a <code>drift_detected</code> audit
              event if state worsens or new High/Critical findings appear; never auto-remediates)
            </span>
          </label>
          {builderScheduledDriftEnabled && (
            <div className="ct-form-grid ct-mt-8">
              <label className="ct-field">
                <span>Optional Jira Tracking Issue Key (e.g. SEC-1)</span>
                <input
                  type="text"
                  value={builderDriftTrackingIssueKey}
                  onChange={(e) => setBuilderDriftTrackingIssueKey(e.target.value)}
                  placeholder="Optional Jira issue key for drift tracking"
                />
              </label>
            </div>
          )}
        </div>

        {/* Builder Actions */}
        <div className="ct-btn-row ct-mt-16">
          {(builderMode === 'jira' || builderMode === 'incident') && (
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              disabled={builderBusy !== null}
              onClick={() => void handlePreviewScope()}
            >
              {builderBusy === 'preview' ? 'Previewing...' : '1. Preview Live Scope'}
            </button>
          )}
          <button
            type="button"
            className="ct-btn ct-btn-secondary"
            disabled={builderBusy !== null}
            onClick={() => void handleDryRun()}
          >
            {builderBusy === 'dryrun'
              ? 'Running Dry-Run...'
              : builderMode === 'jira' || builderMode === 'incident'
                ? '2. Dry-Run Preview'
                : builderMode === 'change'
                  ? '1. Dry-Run Against Ledger + Live Jira'
                  : builderMode === 'access_review'
                    ? '1. Dry-Run Against Access Review Ledger'
                    : '1. Dry-Run Against Live Confluence'}
          </button>
          <button
            type="submit"
            className="ct-btn ct-btn-primary"
            disabled={builderBusy !== null}
          >
            {builderBusy === 'save'
              ? 'Saving...'
              : editingControl
                ? `Save Changes (v${editingControl.version + 1}) & Recheck`
                : builderMode === 'jira' || builderMode === 'incident'
                  ? '3. Save & Evaluate Control'
                  : builderMode === 'change'
                    ? '2. Save & Evaluate Cross-System Control'
                    : builderMode === 'access_review'
                      ? '2. Save & Evaluate Access Review Control'
                      : '2. Save & Evaluate Policy Control'}
          </button>
        </div>
      </form>

      {/* Scope Preview Result */}
      {scopePreview && (
        <div className="ct-card">
          <h3>Live Jira Scope Preview</h3>
          <p className="ct-small ct-muted">
            JQL: <code>{scopePreview.jql || '—'}</code>
          </p>
          {scopePreview.ok ? (
            <>
              <p className="ct-mt-8">
                Matched <strong>{scopePreview.scannedCount}</strong> issue(s);{' '}
                <strong>
                  {scopePreview.atLeast ? 'at least ' : ''}
                  {scopePreview.populationCount}
                </strong>{' '}
                in evaluated population.
              </p>
              {scopePreview.previewIssues.length > 0 && (
                <ul className="ct-list ct-small ct-mt-8">
                  {scopePreview.previewIssues.map((iss) => (
                    <li key={iss.key}>
                      <strong>{iss.key}</strong> [{iss.issueType} · {iss.status}] —{' '}
                      {iss.summary} (Assignee: {iss.assignee ?? 'Unassigned'}, Due:{' '}
                      {iss.dueDate ?? 'None'})
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <p className="ct-text-fail">{scopePreview.error?.message}</p>
          )}
        </div>
      )}

      {/* Dry-Run Preview Result */}
      {dryRunResult && (
        <div className="ct-card">
          <h3>Non-Persisted Dry-Run Preview</h3>
          <div className="ct-badge-row ct-mt-8">
            <span className={`ct-pill ct-state-${dryRunResult.previewResult.state}`}>
              {STATE_LABELS[dryRunResult.previewResult.state]}
            </span>
            <span className={`ct-pill ct-conf-${dryRunResult.previewResult.confidence}`}>
              {CONFIDENCE_LABELS[dryRunResult.previewResult.confidence]}
            </span>
            <span className="ct-meta-inline">
              Pass: {dryRunResult.previewResult.counts.passed} · Fail:{' '}
              {dryRunResult.previewResult.counts.failed} · Unknown:{' '}
              {dryRunResult.previewResult.counts.unknown}
            </span>
          </div>
          <pre className="ct-pre ct-mt-8">{dryRunResult.ruleDescription}</pre>
        </div>
      )}
    </section>
  );
}

export default ControlBuilderTab;