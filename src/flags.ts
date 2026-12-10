export const FEATURE_FLAGS = {
  // P1 — Depth
  nestedRuleGroups: false,
  c3c4Templates: false,
  issuePanel: false,
  staleMarker: false,
  coverageDashboard: false,
  exceptionsLifecycle: false,
  activityScreen: false,

  // P2 — Differentiation & Bonuses
  rovoActions: false,
  mcpServer: false,
  scheduledDrift: false,
  liveBitbucket: false,
  csvLedgerImport: false,

  // P3 — Polish & Stretch
  confluenceByline: false,
  c5Template: false,
} as const;

export type FeatureFlag = keyof typeof FEATURE_FLAGS;