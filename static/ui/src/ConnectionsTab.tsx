/**
 * ControlTrace v3 — Connections & Live Bitbucket Cloud Tab (UI Batch 4 / F22)
 *
 * Preserves 100% of Bitbucket Cloud configuration, encrypted KVS secret handling,
 * and 6-part live capability diagnostics while adding:
 * - Elevated 3-source status cards with permission pill matrix
 * - Shimmer skeleton cards while loading initial state
 * - Orbiting pulse banner while probing Bitbucket capabilities
 * - Visual 6-card Capability Diagnostic grid + detailed diagnostic table
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  Icon,
  LoadingPulseBanner,
  SkeletonCards,
  Spinner,
} from './UiPrimitives';
import {
  callResolver,
  formatDateTime,
  type BannerMessage,
  type BitbucketCapabilityReport,
  type BitbucketConnectionView,
  type WorkspaceContextData,
} from './types';

export interface ConnectionsTabProps {
  workspace: WorkspaceContextData | null;
  onBanner: (banner: BannerMessage) => void;
}

const CAPABILITY_LABELS: {
  key: keyof BitbucketCapabilityReport['capabilities'];
  label: string;
  purpose: string;
}[] = [
  {
    key: 'repositories',
    label: 'Repositories',
    purpose: 'Discover workspace repositories and validate slugs',
  },
  {
    key: 'pullRequests',
    label: 'Pull Requests',
    purpose: 'Read open and merged pull request records in scope',
  },
  {
    key: 'approvals',
    label: 'Reviewers & Approvals',
    purpose: 'Evaluate R10 (reviewer_approval) & R11 (approval_before_merge)',
  },
  {
    key: 'changedPaths',
    label: 'Changed Paths (Diffstat)',
    purpose: 'Match sensitive path patterns (e.g. auth/, identity/)',
  },
  {
    key: 'mergeMetadata',
    label: 'Merge Metadata',
    purpose: 'Compare approval timestamps against merge timestamps',
  },
  {
    key: 'jiraKeys',
    label: 'Jira Issue Keys',
    purpose: 'Cross-verify linked Jira security tickets (R09 & R14)',
  },
];

export function ConnectionsTab({
  workspace,
  onBanner,
}: ConnectionsTabProps): React.ReactElement {
  const [conn, setConn] = useState<BitbucketConnectionView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<'save' | 'test' | 'clear_token' | null>(null);

  const [enabled, setEnabled] = useState(false);
  const [bbWorkspace, setBbWorkspace] = useState('');
  const [reposText, setReposText] = useState('');
  const [reviewerGroup, setReviewerGroup] = useState('security-reviewers');
  const [reviewersText, setReviewersText] = useState('');
  const [windowDays, setWindowDays] = useState(90);
  const [accessToken, setAccessToken] = useState('');
  const [report, setReport] = useState<BitbucketCapabilityReport | null>(null);

  const loadConnection = useCallback(async () => {
    setLoading(true);
    const res = await callResolver<BitbucketConnectionView>('getBitbucketConnection');
    setLoading(false);
    if (!res.ok) {
      onBanner({
        tone: 'error',
        text: `Could not load Bitbucket connection: ${res.error.message}`,
      });
      return;
    }
    setConn(res.data);
    setEnabled(res.data.enabled);
    setBbWorkspace(res.data.workspace);
    setReposText(res.data.repositories.join(', '));
    setReviewerGroup(res.data.reviewerGroup ?? 'security-reviewers');
    setReviewersText((res.data.securityReviewers ?? []).join(', '));
    setWindowDays(res.data.windowDays ?? 90);
    setReport(res.data.lastCapabilityReport ?? null);
  }, [onBanner]);

  useEffect(() => {
    void loadConnection();
  }, [loadConnection]);

  const parseSlugList = (raw: string): string[] =>
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy('save');
    const res = await callResolver<BitbucketConnectionView>('saveBitbucketConnection', {
      enabled,
      workspace: bbWorkspace.trim(),
      repositories: parseSlugList(reposText),
      reviewerGroup: reviewerGroup.trim() || undefined,
      securityReviewers: parseSlugList(reviewersText),
      windowDays: Math.max(1, Math.min(365, Number(windowDays) || 90)),
      accessToken: accessToken.trim() || undefined,
    });
    setBusy(null);

    if (!res.ok) {
      onBanner({
        tone: 'error',
        text: `Could not save Bitbucket settings: ${res.error.message}`,
      });
      return;
    }

    setAccessToken('');
    setConn(res.data);
    setReport(res.data.lastCapabilityReport ?? null);
    onBanner({
      tone: 'success',
      text: res.data.enabled
        ? `Live Bitbucket Cloud enabled for workspace "${res.data.workspace}". Matching C2 controls will collect live pull requests (High confidence).`
        : 'Bitbucket settings saved (disabled). C2 controls will continue using imported Evidence Ledger records.',
    });
  };

  const handleClearToken = async () => {
    setBusy('clear_token');
    const res = await callResolver<BitbucketConnectionView>('saveBitbucketConnection', {
      enabled,
      workspace: bbWorkspace.trim(),
      repositories: parseSlugList(reposText),
      reviewerGroup: reviewerGroup.trim() || undefined,
      securityReviewers: parseSlugList(reviewersText),
      windowDays: Math.max(1, Math.min(365, Number(windowDays) || 90)),
      clearToken: true,
    });
    setBusy(null);
    if (!res.ok) {
      onBanner({ tone: 'error', text: `Could not clear token: ${res.error.message}` });
      return;
    }
    setConn(res.data);
    onBanner({ tone: 'info', text: 'Stored Bitbucket access token removed.' });
  };

  const handleTestCapabilities = async () => {
    if (!bbWorkspace.trim()) {
      onBanner({
        tone: 'warning',
        text: 'Enter a Bitbucket workspace slug first before testing capabilities.',
      });
      return;
    }

    setBusy('test');
    const res = await callResolver<BitbucketCapabilityReport>('testBitbucketConnection', {
      workspace: bbWorkspace.trim(),
      repositories: parseSlugList(reposText),
      accessToken: accessToken.trim() || undefined,
    });
    setBusy(null);

    if (!res.ok) {
      onBanner({
        tone: 'error',
        text: `Bitbucket capability test failed: ${res.error.message}`,
      });
      return;
    }

    setReport(res.data);
    onBanner({
      tone: res.data.connected ? 'success' : 'warning',
      text: res.data.connected
        ? `Bitbucket capabilities verified on workspace "${res.data.workspace}"${
            res.data.checkedRepository ? ` (repo: ${res.data.checkedRepository})` : ''
          }.`
        : 'Bitbucket check completed with missing permissions or empty repository. Review the 6-part capability table below.',
    });
  };

  const handleAddDiscoveredRepo = (slug: string) => {
    const current = new Set(parseSlugList(reposText));
    current.add(slug);
    setReposText(Array.from(current).join(', '));
  };

  return (
    <section className="ct-section">
      <style>{CONNECTIONS_STYLES}</style>

      {busy === 'test' && (
        <LoadingPulseBanner
          title={`Probing 6 Bitbucket Cloud capabilities on "${bbWorkspace}"...`}
          subtitle="Checking Repositories, Pull Requests, Approvals, Diffstat Paths, Merge Metadata, and Jira Key extraction against api.bitbucket.org."
        />
      )}

      {/* Platform Evidence Sources Status Overview */}
      <div className="ct-card">
        <div className="ct-card-head">
          <div>
            <h2>Connected Evidence Sources &amp; Permissions</h2>
            <p className="ct-small ct-muted ct-mt-4">
              All evidence sources feed the exact same deterministic evaluator. Without Bitbucket
              enabled, ControlTrace communicates strictly inside your Atlassian Cloud site.
            </p>
          </div>
          <button
            type="button"
            className="ct-btn ct-btn-secondary"
            disabled={loading}
            onClick={() => void loadConnection()}
          >
            {loading ? <Spinner size="xs" /> : <Icon name="refresh" size={14} />}
            <span>{loading ? 'Refreshing...' : 'Refresh'}</span>
          </button>
        </div>

        {loading && !conn ? (
          <SkeletonCards count={3} />
        ) : (
          <div className="ct-detail-grid">
            <div className="ct-conn-card ct-conn-card-jira">
              <div className="ct-conn-top">
                <div className="ct-control-title-row">
                  <span className="ct-conn-ico ct-conn-ico-blue">
                    <Icon name="shield" size={15} />
                  </span>
                  <strong>Jira Cloud</strong>
                </div>
                <span
                  className={`ct-pill ${
                    workspace?.jiraConnected ? 'ct-pill-pass' : 'ct-pill-fail'
                  }`}
                >
                  {workspace?.jiraConnected ? '● Live' : 'Restricted'}
                </span>
              </div>
              <p className="ct-small ct-muted ct-mt-8">
                {workspace?.jiraConnected
                  ? `${workspace.projects.length} accessible project(s) for live C1, C2 & C4 evaluations.`
                  : workspace?.jiraError ?? 'Jira access unavailable.'}
              </p>
              {workspace?.jiraConnected && (
                <div className="ct-badge-row">
                  <span
                    className={`ct-pill ${
                      workspace.permissions.BROWSE_PROJECTS ? 'ct-pill-pass' : 'ct-pill-fail'
                    }`}
                  >
                    Browse: {workspace.permissions.BROWSE_PROJECTS ? 'Yes' : 'No'}
                  </span>
                  <span
                    className={`ct-pill ${
                      workspace.permissions.CREATE_ISSUES ? 'ct-pill-pass' : 'ct-pill-warn'
                    }`}
                  >
                    Create: {workspace.permissions.CREATE_ISSUES ? 'Yes' : 'No'}
                  </span>
                  <span
                    className={`ct-pill ${
                      workspace.permissions.LINK_ISSUES ? 'ct-pill-pass' : 'ct-pill-warn'
                    }`}
                  >
                    Link: {workspace.permissions.LINK_ISSUES ? 'Yes' : 'No'}
                  </span>
                </div>
              )}
            </div>

            <div className="ct-conn-card ct-conn-card-conf">
              <div className="ct-conn-top">
                <div className="ct-control-title-row">
                  <span className="ct-conn-ico ct-conn-ico-purple">
                    <Icon name="file" size={15} />
                  </span>
                  <strong>Confluence Cloud</strong>
                </div>
                <span
                  className={`ct-pill ${
                    workspace?.confluenceConnected ? 'ct-pill-pass' : 'ct-pill-warn'
                  }`}
                >
                  {workspace?.confluenceConnected ? '● Live' : 'Unavailable'}
                </span>
              </div>
              <p className="ct-small ct-muted ct-mt-8">
                {workspace?.confluenceConnected
                  ? `${workspace.confluenceSpaces.length} accessible space(s) for C3 policy controls, F23 policy bylines, and F09 evidence publishing.`
                  : 'ControlTrace cannot read the policy source. Check Confluence permissions, or continue with Jira & offline Markdown reports.'}
              </p>
            </div>

            <div className="ct-conn-card ct-conn-card-bb">
              <div className="ct-conn-top">
                <div className="ct-control-title-row">
                  <span className="ct-conn-ico ct-conn-ico-green">
                    <Icon name="plug" size={15} />
                  </span>
                  <strong>Bitbucket Cloud (Optional)</strong>
                </div>
                <span
                  className={`ct-pill ${
                    conn?.enabled
                      ? report?.connected
                        ? 'ct-pill-pass'
                        : 'ct-pill-warn'
                      : 'ct-pill-neutral'
                  }`}
                >
                  {conn?.enabled
                    ? report?.connected
                      ? '● Live Connected'
                      : 'Enabled (Verify)'
                    : 'Not Connected'}
                </span>
              </div>
              <p className="ct-small ct-muted ct-mt-8">
                {conn?.enabled
                  ? `Workspace "${conn.workspace}" (${conn.repositories.length} repo filter(s)). Outbound calls go exclusively to https://api.bitbucket.org.`
                  : 'Live Bitbucket is not connected. Change controls (C2) evaluate imported Evidence Ledger records with Moderate confidence.'}
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Live Bitbucket Cloud Configuration Form */}
      <form className="ct-card ct-plan-box" onSubmit={(e) => void handleSave(e)}>
        <div className="ct-card-head">
          <div>
            <h3>Live Bitbucket Cloud Adapter (F22)</h3>
            <p className="ct-small ct-muted">
              Connect a Bitbucket Cloud workspace to collect live pull requests, reviewer
              approvals, diffstat paths, and CI checks into the canonical{' '}
              <code>ChangeEvidence</code> pipeline (<code>mode = live</code>).
            </p>
          </div>
          {conn?.hasToken && (
            <span className="ct-pill ct-pill-pass">
              <Icon name="lock" size={11} />
              <span>Encrypted Token Saved ({conn.tokenHint ?? '••••'})</span>
            </span>
          )}
        </div>

        <label className="ct-check-inline ct-mt-4">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          <strong>
            Enable live Bitbucket Cloud collection for matching C2 change controls
          </strong>
        </label>

        <div className="ct-form-grid ct-mt-12">
          <label className="ct-field">
            <span>Bitbucket Workspace Slug</span>
            <input
              type="text"
              value={bbWorkspace}
              onChange={(e) => setBbWorkspace(e.target.value)}
              placeholder="e.g. acme-engineering"
            />
          </label>

          <label className="ct-field">
            <span>Target Repository Slugs (comma-separated)</span>
            <input
              type="text"
              value={reposText}
              onChange={(e) => setReposText(e.target.value)}
              placeholder="e.g. identity-service, auth-gateway"
            />
          </label>

          <label className="ct-field">
            <span>Security Reviewer Group Name (maps to R10/R11)</span>
            <input
              type="text"
              value={reviewerGroup}
              onChange={(e) => setReviewerGroup(e.target.value)}
              placeholder="security-reviewers"
            />
          </label>

          <label className="ct-field">
            <span>Security Reviewer Handles (comma-separated, optional)</span>
            <input
              type="text"
              value={reviewersText}
              onChange={(e) => setReviewersText(e.target.value)}
              placeholder="e.g. priya-sec, alex-sec (blank = any PR reviewer)"
            />
          </label>

          <label className="ct-field">
            <span>Pull Request Lookback Window (Days)</span>
            <input
              type="number"
              min={1}
              max={365}
              value={windowDays}
              onChange={(e) => setWindowDays(Number(e.target.value))}
            />
          </label>

          <label className="ct-field">
            <span>
              Bitbucket Access Token (read-only PR/Repo scope — stored encrypted, optional for
              public repos)
            </span>
            <input
              type="password"
              autoComplete="new-password"
              value={accessToken}
              onChange={(e) => setAccessToken(e.target.value)}
              placeholder={
                conn?.hasToken
                  ? 'Leave blank to keep existing encrypted token'
                  : 'Paste workspace or repository read-only access token'
              }
            />
          </label>
        </div>

        <div className="ct-btn-row ct-mt-16">
          <button
            type="submit"
            className="ct-btn ct-btn-primary"
            disabled={busy !== null}
          >
            {busy === 'save' ? <Spinner size="xs" light /> : <Icon name="check" size={14} />}
            <span>{busy === 'save' ? 'Saving...' : 'Save Bitbucket Settings'}</span>
          </button>
          <button
            type="button"
            className="ct-btn ct-btn-ghost-accent"
            disabled={busy !== null || !bbWorkspace.trim()}
            onClick={() => void handleTestCapabilities()}
          >
            {busy === 'test' ? <Spinner size="xs" /> : <Icon name="zap" size={14} />}
            <span>{busy === 'test' ? 'Probing Capabilities...' : 'Test 6-Part Capabilities'}</span>
          </button>
          {conn?.hasToken && (
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              disabled={busy !== null}
              onClick={() => void handleClearToken()}
            >
              {busy === 'clear_token' ? <Spinner size="xs" /> : <Icon name="x" size={13} />}
              <span>{busy === 'clear_token' ? 'Clearing...' : 'Clear Saved Token'}</span>
            </button>
          )}
        </div>

        {conn?.updatedAt && (
          <p className="ct-small ct-muted ct-mt-8">
            Last updated {formatDateTime(conn.updatedAt)} by {conn.updatedBy ?? 'user'}.
          </p>
        )}
      </form>

      {/* 6-Part Capability Diagnostics Visual Grid + Table */}
      {report && (
        <div className="ct-card">
          <div className="ct-card-head">
            <div>
              <h3>Bitbucket Capability Check — {report.workspace}</h3>
              <p className="ct-small ct-muted">
                Checked {formatDateTime(report.checkedAt)}
                {report.checkedRepository ? ` on repository "${report.checkedRepository}"` : ''}.
              </p>
            </div>
            <span
              className={`ct-pill ${report.connected ? 'ct-pill-pass' : 'ct-pill-warn'}`}
            >
              {report.connected ? '✓ All Required Capabilities Ready' : 'Incomplete Permissions'}
            </span>
          </div>

          <div className="ct-cap-grid">
            {CAPABILITY_LABELS.map((item) => {
              const cap = report.capabilities[item.key];
              return (
                <div
                  key={item.key}
                  className={`ct-cap-card ${
                    cap.supported ? 'ct-cap-ok' : 'ct-cap-bad'
                  }`}
                >
                  <div className="ct-conn-top">
                    <strong className="ct-small">{item.label}</strong>
                    <span
                      className={`ct-pill ${
                        cap.supported ? 'ct-pill-pass' : 'ct-pill-fail'
                      }`}
                    >
                      {cap.supported ? '✓ Ready' : '✕ Missing'}
                    </span>
                  </div>
                  <div className="ct-small ct-muted ct-mt-4">{item.purpose}</div>
                  <div className="ct-cap-detail">{cap.detail}</div>
                </div>
              );
            })}
          </div>

          {report.discoveredRepositories.length > 0 && (
            <div className="ct-subbox ct-mt-12">
              <div className="ct-small ct-bold">
                Discovered Repositories (click to add to target list):
              </div>
              <div className="ct-chip-row ct-mt-4">
                {report.discoveredRepositories.slice(0, 20).map((slug) => (
                  <button
                    key={slug}
                    type="button"
                    className="ct-btn ct-btn-secondary ct-btn-xs"
                    onClick={() => handleAddDiscoveredRepo(slug)}
                  >
                    + {slug}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

// ============================================================================
// Scoped Modern Styles
// ============================================================================

const CONNECTIONS_STYLES = `
  .ct-conn-card {
    background: linear-gradient(180deg, #FFFFFF 0%, #F8FAFD 100%);
    border: 1px solid #E1E6EE;
    border-top: 3px solid #D5DCE6;
    border-radius: 12px;
    padding: 14px 16px;
  }
  .ct-conn-card-jira { border-top-color: #0C66E4; }
  .ct-conn-card-conf { border-top-color: #6E5DC6; }
  .ct-conn-card-bb { border-top-color: #1F845A; }
  .ct-conn-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .ct-conn-ico {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .ct-conn-ico-blue { background: #E9F2FF; color: #0C66E4; }
  .ct-conn-ico-purple { background: #F3F0FF; color: #5E4DB2; }
  .ct-conn-ico-green { background: #DCFFF1; color: #216E4E; }

  .ct-cap-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
    gap: 10px;
  }
  .ct-cap-card {
    border: 1px solid #E1E6EE;
    border-left: 4px solid #C1C7D0;
    border-radius: 10px;
    padding: 11px 13px;
    background: #FFFFFF;
  }
  .ct-cap-ok { border-left-color: #1F845A; background: #FAFFFC; }
  .ct-cap-bad { border-left-color: #C9372C; background: #FFF9F8; }
  .ct-cap-detail {
    margin-top: 6px;
    padding-top: 6px;
    border-top: 1px solid #EEF1F6;
    font-size: 11.5px;
    color: #172B4D;
  }
`;

export default ConnectionsTab;