/**
 * ControlTrace v3 — Create & Edit Control Builder Studio (UI Batch 5)
 *
 * Self-contained builder for creating version-1 controls and editing existing
 * controls into immutable new versions (`updateControl`), preserving 100% of
 * C1–C5, `when` predicates, nested `ALL`/`ANY`/`AT_LEAST` groups, Scope Preview
 * (F02), Dry-Run Preview (F03), and Scheduled Drift Detection (F21) while
 * upgrading to:
 * - Interactive C1–C5 visual template cards with icons and rule badges
 * - Sticky left Step Sidebar (`01 Identity` -> `04 Drift & Preview`) + "Show All"
 *   toggle so users can build controls without endless vertical scrolling
 * - Live orbiting `LoadingPulseBanner`, metadata discovery spinner, button
 *   spinners, structured Scope Preview table, and `OutcomeMeter` Dry-Run card
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  Icon,
  LoadingPulseBanner,
  OutcomeMeter,
  Spinner,
  type IconName,
} from './UiPrimitives';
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
// 1. Local Rule Draft Types, Template Metadata & Default Presets
// ============================================================================

type BuilderStepKey = 'identity' | 'scope' | 'rules' | 'monitor';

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

const TEMPLATE_CARDS: {
  mode: BuilderMode;
  code: string;
  title: string;
  source: string;
  rulesTag: string;
  icon: IconName;
  tone: 'blue' | 'purple' | 'teal' | 'amber' | 'green';
}[] = [
  {
    mode: 'jira',
    code: 'C1',
    title: 'Live Jira Issues',
    source: 'Live Jira REST v3',
    rulesTag: 'R01–R06',
    icon: 'shield',
    tone: 'blue',
  },
  {
    mode: 'change',
    code: 'C2',
    title: 'Auth Code Changes',
    source: 'Bitbucket / Ledger + Jira',
    rulesTag: 'R09–R14',
    icon: 'gitBranch',
    tone: 'purple',
  },
  {
    mode: 'confluence',
    code: 'C3',
    title: 'Confluence Policies',
    source: 'Live Confluence REST v2',
    rulesTag: 'R02 & R07',
    icon: 'file',
    tone: 'teal',
  },
  {
    mode: 'incident',
    code: 'C4',
    title: 'Incident Follow-Up',
    source: 'Live Jira + Links',
    rulesTag: 'R08 SLA',
    icon: 'alert',
    tone: 'amber',
  },
  {
    mode: 'access_review',
    code: 'C5',
    title: 'Access Reviews',
    source: 'Ledger CSV / JSON',
    rulesTag: 'R07 & R01',
    icon: 'database',
    tone: 'green',
  },
];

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

  // Inner step sidebar state (prevents long-form scrolling, with 1-click Show All)
  const [activeStep, setActiveStep] = useState<BuilderStepKey>('identity');
  const [showAllSteps, setShowAllSteps] = useState(false);

  const [metadata, setMetadata] = useState<JiraMetadataBundle | null>(null);
  const [loadingMeta, setLoadingMeta] = useState(false);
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
    setLoadingMeta(true);
    const res = await callResolver<JiraMetadataBundle>(
      'discoverJiraMetadata',
      projectKey ? { projectKey } : {}
    );
    setLoadingMeta(false);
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
    setActiveStep('identity');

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
      setActiveStep('scope');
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
    if (!candidate.name || !candidate.statement) {
      setActiveStep('identity');
      onBanner({
        tone: 'warning',
        text: 'Control Name and Statement are required before dry-run.',
      });
      return;
    }
    if (candidate.rules.children.length === 0) {
      setActiveStep('rules');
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
    if (candidate.name.length < 2 || candidate.statement.length < 5) {
      setActiveStep('identity');
      onBanner({
        tone: 'warning',
        text: 'Provide both a Control Name (2+ chars) and Control Statement (5+ chars).',
      });
      return;
    }
    if ((builderMode === 'jira' || builderMode === 'incident') && !builderProjectKey) {
      setActiveStep('scope');
      onBanner({ tone: 'warning', text: 'Select a Jira project first.' });
      return;
    }
    if (builderMode === 'confluence' && !builderConfluenceSpaceKey) {
      setActiveStep('scope');
      onBanner({ tone: 'warning', text: 'Select a Confluence space first.' });
      return;
    }
    if (candidate.rules.children.length === 0) {
      setActiveStep('rules');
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

  const enabledRulesCount = activeDraftList.filter((r) => r.enabled).length;
  const stepVisible = (step: BuilderStepKey) => showAllSteps || activeStep === step;
  const activeTemplate =
    TEMPLATE_CARDS.find((t) => t.mode === builderMode) ?? TEMPLATE_CARDS[0]!;

  const builderSteps: {
    key: BuilderStepKey;
    num: string;
    label: string;
    badge?: string;
    icon: IconName;
  }[] = [
    {
      key: 'identity',
      num: '01',
      label: 'Template & Identity',
      badge: activeTemplate.code,
      icon: 'shield',
    },
    {
      key: 'scope',
      num: '02',
      label: 'Scope & Filters',
      badge:
        builderMode === 'confluence'
          ? builderConfluenceSpaceKey || 'Pick'
          : builderMode === 'access_review'
            ? builderAccessReviewRecordType || 'ledger'
            : builderProjectKey || 'Pick',
      icon: 'compass',
    },
    {
      key: 'rules',
      num: '03',
      label: 'Rules & Logic',
      badge: `${enabledRulesCount} on`,
      icon: 'listChecks',
    },
    {
      key: 'monitor',
      num: '04',
      label: 'Drift & Preview',
      badge: builderScheduledDriftEnabled ? 'Hourly' : 'Ready',
      icon: 'clock',
    },
  ];

  return (
    <section className="ct-section">
      <style>{BUILDER_STYLES}</style>

      {/* Live Orbiting Loader During Preview / Dry-Run / Save */}
      {builderBusy && (
        <LoadingPulseBanner
          title={
            builderBusy === 'preview'
              ? 'Querying live Jira scope counts...'
              : builderBusy === 'dryrun'
                ? 'Running non-persisted dry-run against live evidence...'
                : editingControl
                  ? `Saving immutable control v${editingControl.version + 1}...`
                  : 'Saving control and launching initial evaluation...'
          }
          subtitle="All checks run deterministically through the pure three-valued rule engine."
        />
      )}

      {/* Template Selector Cards (Create Mode) or Edit Banner */}
      {!editingControl ? (
        <div className="ct-cb-tpl-grid" role="group" aria-label="Control templates">
          {TEMPLATE_CARDS.map((tpl) => {
            const selected = builderMode === tpl.mode;
            return (
              <button
                key={tpl.mode}
                type="button"
                aria-pressed={selected}
                className={`ct-cb-tpl-card ct-cb-tone-${tpl.tone} ${
                  selected ? 'ct-cb-tpl-active' : ''
                }`}
                onClick={() => applyModeDefaults(tpl.mode)}
              >
                <div className="ct-cb-tpl-top">
                  <span className={`ct-cb-tpl-ico ct-cb-ico-${tpl.tone}`}>
                    <Icon name={tpl.icon} size={14} />
                  </span>
                  <span className="ct-pill ct-pill-neutral">{tpl.code}</span>
                </div>
                <div className="ct-cb-tpl-title">{tpl.title}</div>
                <div className="ct-cb-tpl-meta">
                  <span>{tpl.source}</span>
                  <code>{tpl.rulesTag}</code>
                </div>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="ct-banner ct-banner-info">
          <div className="ct-banner-left">
            <Icon name="sliders" size={15} />
            <span>
              <strong>
                Editing Control (v{editingControl.version} → v{editingControl.version + 1}):
              </strong>{' '}
              Saving creates a new immutable version; historical evaluations keep pointing to the
              version they ran.
            </span>
          </div>
          <button
            type="button"
            className="ct-btn ct-btn-secondary ct-btn-xs"
            onClick={onCancelEdit}
          >
            Cancel Edit
          </button>
        </div>
      )}

      {/* 2-Column Builder Studio: Sticky Step Sidebar + Active Step Card */}
      <form className="ct-cb-layout" onSubmit={(e) => void handleSubmit(e)}>
        <aside className="ct-cb-sidebar" aria-label="Control builder steps">
          <div className="ct-cb-side-kicker">Builder Steps</div>
          <div className="ct-cb-side-list">
            {builderSteps.map((st) => {
              const isSelected = !showAllSteps && activeStep === st.key;
              return (
                <button
                  key={st.key}
                  type="button"
                  className={`ct-cb-side-btn ${isSelected ? 'ct-cb-side-active' : ''}`}
                  onClick={() => {
                    setShowAllSteps(false);
                    setActiveStep(st.key);
                  }}
                >
                  <span className="ct-cb-side-left">
                    <span className="ct-cb-step-num">{st.num}</span>
                    <span>{st.label}</span>
                  </span>
                  {st.badge && <span className="ct-cb-side-badge">{st.badge}</span>}
                </button>
              );
            })}
          </div>

          <div className="ct-cb-side-divider" />

          <button
            type="button"
            className={`ct-cb-mode-toggle ${showAllSteps ? 'ct-cb-mode-all' : ''}`}
            onClick={() => setShowAllSteps((prev) => !prev)}
          >
            <Icon name="layers" size={13} />
            <span>{showAllSteps ? 'Step-by-Step View' : 'Show All Steps'}</span>
          </button>

          <div className="ct-cb-summary-box">
            <div className="ct-kpi-label">Live Draft Summary</div>
            <div className="ct-small ct-mt-4">
              <strong>{activeTemplate.code}:</strong> {activeTemplate.title}
            </div>
            <div className="ct-small ct-muted ct-mt-4">
              Logic: <strong>{builderGroupOp.toUpperCase()}</strong>
              {builderNestedEnabled ? ` + nested ${builderNestedOp.toUpperCase()}` : ''} ·{' '}
              <strong>{enabledRulesCount}</strong> rule{enabledRulesCount === 1 ? '' : 's'}
            </div>
            {builderWhenField && (
              <div className="ct-small ct-muted ct-mt-4">
                When: <code>{builderWhenField}</code> {builderWhenOp} {builderWhenValue}
              </div>
            )}
          </div>
        </aside>

        <div className="ct-cb-main">
          {/* STEP 01: IDENTITY */}
          {stepVisible('identity') && (
            <div className="ct-card">
              <div className="ct-card-head">
                <div>
                  <h3>01. Control Statement &amp; Ownership</h3>
                  <p className="ct-small ct-muted">
                    Define the plain-language security requirement, control owner, and severity
                    band.
                  </p>
                </div>
                <span className={`ct-pill ct-sev-${builderSeverity}`}>
                  Severity: {builderSeverity}
                </span>
              </div>

              <div className="ct-form-grid">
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
              </div>

              {!showAllSteps && (
                <div className="ct-cb-step-footer">
                  <button
                    type="button"
                    className="ct-btn ct-btn-primary ct-btn-xs"
                    onClick={() => setActiveStep('scope')}
                  >
                    <span>Next: Scope &amp; Filters</span>
                    <Icon name="arrowRight" size={12} />
                  </button>
                </div>
              )}
            </div>
          )}

          {/* STEP 02: SCOPE & FILTERS */}
          {stepVisible('scope') && (
            <div className="ct-card">
              <div className="ct-card-head">
                <div>
                  <h3>02. Scope Boundaries &amp; Population Filters</h3>
                  <p className="ct-small ct-muted">
                    Pin exact projects, spaces, repositories, or path patterns. Preview matched
                    Jira records before saving.
                  </p>
                </div>
                {loadingMeta && (
                  <span className="ct-pill ct-pill-neutral">
                    <Spinner size="xs" />
                    <span>Discovering Jira metadata...</span>
                  </span>
                )}
              </div>

              <div className="ct-form-grid">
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
                        <span>
                          Filter by Issue Types (leave all unchecked to include all types)
                        </span>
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
                        onChange={(e) =>
                          setBuilderAccessReviewMaxAgeDays(Number(e.target.value))
                        }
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

              {!showAllSteps && (
                <div className="ct-cb-step-footer">
                  <button
                    type="button"
                    className="ct-btn ct-btn-secondary ct-btn-xs"
                    onClick={() => setActiveStep('identity')}
                  >
                    <Icon name="chevronLeft" size={12} />
                    <span>Back</span>
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn-primary ct-btn-xs"
                    onClick={() => setActiveStep('rules')}
                  >
                    <span>Next: Rules &amp; Logic</span>
                    <Icon name="arrowRight" size={12} />
                  </button>
                </div>
              )}
            </div>
          )}

          {/* STEP 03: RULES & LOGIC */}
          {stepVisible('rules') && (
            <div className="ct-card">
              <div className="ct-card-head">
                <div>
                  <h3>03. Declarative Rules, `when` Predicates &amp; Nested Groups</h3>
                  <p className="ct-small ct-muted">
                    Choose rules and combination logic (ALL / ANY / AT_LEAST). Missing evidence
                    always produces Unknown, never Pass.
                  </p>
                </div>
                <span className="ct-pill ct-pill-pass">{enabledRulesCount} enabled</span>
              </div>

              <div className="ct-form-grid">
                <label className="ct-field">
                  <span>Root Group Combination Logic</span>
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

                {builderGroupOp === 'at_least' && (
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
                      className={`ct-rule-row ${rule.enabled ? 'ct-cb-rule-on' : ''}`}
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
                          <span className={`ct-pill ct-sev-${rule.severity}`}>
                            {rule.severity}
                          </span>
                          <code className="ct-cb-code">{rule.type}</code>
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

              {/* Advanced `when` & Nested Group Controls (WP17) */}
              <div className="ct-subbox ct-mt-12">
                <span className="ct-kpi-label">
                  Advanced Rule Logic (Optional — Applicability &amp; Nested Sub-Groups)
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
                          setBuilderNestedOp(
                            e.target.value as 'all' | 'any' | 'at_least'
                          )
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

              {!showAllSteps && (
                <div className="ct-cb-step-footer">
                  <button
                    type="button"
                    className="ct-btn ct-btn-secondary ct-btn-xs"
                    onClick={() => setActiveStep('scope')}
                  >
                    <Icon name="chevronLeft" size={12} />
                    <span>Back</span>
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn-primary ct-btn-xs"
                    onClick={() => setActiveStep('monitor')}
                  >
                    <span>Next: Drift &amp; Preview</span>
                    <Icon name="arrowRight" size={12} />
                  </button>
                </div>
              )}
            </div>
          )}

          {/* STEP 04: SCHEDULED DRIFT MONITORING */}
          {stepVisible('monitor') && (
            <div className="ct-card">
              <div className="ct-card-head">
                <div>
                  <h3>04. Continuous Monitoring &amp; Scheduled Drift (F21)</h3>
                  <p className="ct-small ct-muted">
                    Opt in to hourly background drift scans. ControlTrace logs a{' '}
                    <code>drift_detected</code> audit event when assurance worsens and never
                    auto-remediates.
                  </p>
                </div>
                <span
                  className={`ct-pill ${
                    builderScheduledDriftEnabled ? 'ct-pill-pass' : 'ct-pill-neutral'
                  }`}
                >
                  {builderScheduledDriftEnabled ? 'Hourly Monitor On' : 'Manual Recheck Only'}
                </span>
              </div>

              <label className="ct-check-inline">
                <input
                  type="checkbox"
                  checked={builderScheduledDriftEnabled}
                  onChange={(e) => setBuilderScheduledDriftEnabled(e.target.checked)}
                />
                <span>
                  Enable hourly scheduled drift checks (records <code>drift_detected</code> on
                  worsening state or newly introduced High/Critical findings)
                </span>
              </label>

              {builderScheduledDriftEnabled && (
                <div className="ct-form-grid ct-mt-12">
                  <label className="ct-field">
                    <span>Optional Jira Tracking Issue Key (e.g. SEC-1)</span>
                    <input
                      type="text"
                      value={builderDriftTrackingIssueKey}
                      onChange={(e) => setBuilderDriftTrackingIssueKey(e.target.value)}
                      placeholder="Optional Jira issue key for drift notifications"
                    />
                  </label>
                </div>
              )}

              {!showAllSteps && (
                <div className="ct-cb-step-footer">
                  <button
                    type="button"
                    className="ct-btn ct-btn-secondary ct-btn-xs"
                    onClick={() => setActiveStep('rules')}
                  >
                    <Icon name="chevronLeft" size={12} />
                    <span>Back to Rules</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Always-Accessible Action Bar (Preview, Dry-Run, Save) */}
          <div className="ct-card ct-cb-action-bar">
            <div className="ct-btn-row">
              {(builderMode === 'jira' || builderMode === 'incident') && (
                <button
                  type="button"
                  className="ct-btn ct-btn-secondary"
                  disabled={builderBusy !== null}
                  onClick={() => void handlePreviewScope()}
                >
                  {builderBusy === 'preview' ? (
                    <Spinner size="xs" />
                  ) : (
                    <Icon name="eye" size={14} />
                  )}
                  <span>
                    {builderBusy === 'preview' ? 'Previewing...' : '1. Preview Live Scope'}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="ct-btn ct-btn-ghost-accent"
                disabled={builderBusy !== null}
                onClick={() => void handleDryRun()}
              >
                {builderBusy === 'dryrun' ? (
                  <Spinner size="xs" />
                ) : (
                  <Icon name="zap" size={14} />
                )}
                <span>
                  {builderBusy === 'dryrun'
                    ? 'Running Dry-Run...'
                    : builderMode === 'jira' || builderMode === 'incident'
                      ? '2. Dry-Run Preview'
                      : builderMode === 'change'
                        ? '1. Dry-Run Against Ledger + Live Jira'
                        : builderMode === 'access_review'
                          ? '1. Dry-Run Against Access Review Ledger'
                          : '1. Dry-Run Against Live Confluence'}
                </span>
              </button>
              <button
                type="submit"
                className="ct-btn ct-btn-primary"
                disabled={builderBusy !== null}
              >
                {builderBusy === 'save' ? (
                  <Spinner size="xs" light />
                ) : (
                  <Icon name="play" size={13} />
                )}
                <span>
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
                </span>
              </button>
            </div>
          </div>

          {/* Scope Preview Result */}
          {scopePreview && (
            <div className="ct-card ct-plan-box">
              <div className="ct-card-head">
                <div>
                  <h3>Live Jira Scope Preview</h3>
                  <p className="ct-small ct-muted">
                    JQL: <code className="ct-cb-code">{scopePreview.jql || '—'}</code>
                  </p>
                </div>
                {scopePreview.ok && (
                  <div className="ct-btn-row">
                    <span className="ct-pill ct-pill-neutral">
                      Matched: {scopePreview.scannedCount}
                    </span>
                    <span className="ct-pill ct-pill-pass">
                      Population: {scopePreview.atLeast ? 'at least ' : ''}
                      {scopePreview.populationCount}
                    </span>
                  </div>
                )}
              </div>

              {scopePreview.ok ? (
                scopePreview.previewIssues.length > 0 ? (
                  <div className="ct-table-wrap">
                    <table className="ct-table">
                      <thead>
                        <tr>
                          <th>Key</th>
                          <th>Type &amp; Status</th>
                          <th>Summary</th>
                          <th>Assignee</th>
                          <th>Due Date</th>
                        </tr>
                      </thead>
                      <tbody>
                        {scopePreview.previewIssues.map((iss) => (
                          <tr key={iss.key}>
                            <td className="ct-bold">{iss.key}</td>
                            <td className="ct-small">
                              {iss.issueType} · {iss.status}
                            </td>
                            <td className="ct-small">{iss.summary}</td>
                            <td className="ct-small">
                              {iss.assignee ?? (
                                <span className="ct-text-fail">Unassigned</span>
                              )}
                            </td>
                            <td className="ct-small">{iss.dueDate ?? '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="ct-small ct-muted">
                    0 issues matched this JQL scope. Adjust your project or filter, or enable
                    &ldquo;Allow empty population&rdquo;.
                  </p>
                )
              ) : (
                <p className="ct-text-fail">{scopePreview.error?.message}</p>
              )}
            </div>
          )}

          {/* Dry-Run Preview Result */}
          {dryRunResult && (
            <div className="ct-card ct-plan-box">
              <div className="ct-card-head">
                <div>
                  <h3>Non-Persisted Dry-Run Preview</h3>
                  <p className="ct-small ct-muted">
                    Evaluated live without persisting history or triggering audit writes.
                  </p>
                </div>
                <div className="ct-btn-row">
                  <span className={`ct-pill ct-state-${dryRunResult.previewResult.state}`}>
                    {STATE_LABELS[dryRunResult.previewResult.state]}
                  </span>
                  <span className={`ct-pill ct-conf-${dryRunResult.previewResult.confidence}`}>
                    {CONFIDENCE_LABELS[dryRunResult.previewResult.confidence]}
                  </span>
                </div>
              </div>

              <OutcomeMeter
                passed={dryRunResult.previewResult.counts.passed}
                failed={dryRunResult.previewResult.counts.failed}
                unknown={dryRunResult.previewResult.counts.unknown}
                notApplicable={dryRunResult.previewResult.counts.notApplicable}
              />

              <pre className="ct-pre ct-mt-12">{dryRunResult.ruleDescription}</pre>
            </div>
          )}
        </div>
      </form>
    </section>
  );
}

// ============================================================================
// 3. Scoped Modern Builder Styles
// ============================================================================

const BUILDER_STYLES = `
  .ct-cb-tpl-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
    gap: 10px;
  }
  .ct-cb-tpl-card {
    text-align: left;
    background: #FFFFFF;
    border: 1px solid #E1E6EE;
    border-top: 3px solid #D5DCE6;
    border-radius: 12px;
    padding: 12px 13px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    cursor: pointer;
    font-family: inherit;
    box-shadow: 0 2px 8px rgba(9, 30, 66, 0.03);
    transition: transform 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
  }
  .ct-cb-tpl-card:hover {
    transform: translateY(-2px);
    border-color: #85B8FF;
    box-shadow: 0 6px 16px rgba(12, 102, 228, 0.09);
  }
  .ct-cb-tpl-active {
    background: linear-gradient(180deg, #EEF5FF 0%, #FFFFFF 100%);
    border-color: #0C66E4;
    box-shadow: 0 0 0 1px #0C66E4, 0 6px 16px rgba(12, 102, 228, 0.12);
  }
  .ct-cb-tone-blue { border-top-color: #0C66E4; }
  .ct-cb-tone-purple { border-top-color: #6E5DC6; }
  .ct-cb-tone-teal { border-top-color: #0E7490; }
  .ct-cb-tone-amber { border-top-color: #D97706; }
  .ct-cb-tone-green { border-top-color: #1F845A; }

  .ct-cb-tpl-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 6px;
  }
  .ct-cb-tpl-ico {
    width: 26px;
    height: 26px;
    border-radius: 8px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .ct-cb-ico-blue { background: #E9F2FF; color: #0C66E4; }
  .ct-cb-ico-purple { background: #F3F0FF; color: #5E4DB2; }
  .ct-cb-ico-teal { background: #E6FCFF; color: #0E7490; }
  .ct-cb-ico-amber { background: #FFF7D6; color: #974F0C; }
  .ct-cb-ico-green { background: #DCFFF1; color: #216E4E; }
  .ct-cb-tpl-title {
    font-size: 13.5px;
    font-weight: 700;
    color: #091E42;
  }
  .ct-cb-tpl-meta {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: #626F86;
  }
  .ct-cb-tpl-meta code, .ct-cb-code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 10.5px;
    background: #EFF2F7;
    padding: 1px 6px;
    border-radius: 5px;
    color: #172B4D;
  }

  .ct-cb-layout {
    display: grid;
    grid-template-columns: 224px minmax(0, 1fr);
    gap: 16px;
    align-items: start;
  }
  @media (max-width: 960px) {
    .ct-cb-layout {
      grid-template-columns: 1fr;
    }
    .ct-cb-sidebar {
      position: static !important;
    }
    .ct-cb-side-list {
      flex-direction: row !important;
      flex-wrap: wrap;
    }
  }
  .ct-cb-sidebar {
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
  .ct-cb-side-kicker {
    font-size: 10px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: #626F86;
    padding: 2px 8px;
  }
  .ct-cb-side-list {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .ct-cb-side-btn {
    border: 1px solid transparent;
    background: transparent;
    color: #44546F;
    border-radius: 9px;
    padding: 8px 9px;
    font-size: 12.5px;
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    cursor: pointer;
    font-family: inherit;
    text-align: left;
  }
  .ct-cb-side-btn:hover {
    background: #F4F7FC;
    color: #091E42;
  }
  .ct-cb-side-active {
    background: #E9F2FF !important;
    border-color: #BCD6FF;
    color: #0055CC !important;
  }
  .ct-cb-side-left {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .ct-cb-step-num {
    font-size: 10px;
    font-weight: 800;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    background: #EEF1F6;
    color: #44546F;
    padding: 2px 5px;
    border-radius: 5px;
  }
  .ct-cb-side-active .ct-cb-step-num {
    background: #0C66E4;
    color: #FFFFFF;
  }
  .ct-cb-side-badge {
    font-size: 10px;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 999px;
    background: #EEF1F6;
    color: #44546F;
    max-width: 64px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ct-cb-side-divider {
    height: 1px;
    background: #ECEFF5;
    margin: 2px 6px;
  }
  .ct-cb-mode-toggle {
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
  .ct-cb-mode-all {
    background: #EEF5FF;
    border-style: solid;
    border-color: #85B8FF;
    color: #0055CC;
  }
  .ct-cb-summary-box {
    background: #F7F9FC;
    border: 1px solid #E5EAF2;
    border-radius: 10px;
    padding: 10px;
  }
  .ct-cb-main {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
  }
  .ct-cb-rule-on {
    border-color: #BCD6FF !important;
    background: #F6FAFF !important;
  }
  .ct-cb-step-footer {
    margin-top: 16px;
    padding-top: 12px;
    border-top: 1px solid #EEF1F6;
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
  .ct-cb-action-bar {
    background: linear-gradient(135deg, #FFFFFF 0%, #F6F9FF 100%);
    border-color: #CFE0FF;
    padding: 14px 18px;
  }
`;

export default ControlBuilderTab;