/**
 * ControlTrace v3 — Connections & Live Bitbucket Cloud Tab (WP15D-2 / F22)
 *
 * Implements Section 10 (F22) & Section 13.1 (Egress Transparency):
 * - Displays Jira, Confluence, Evidence Ledger, and optional Bitbucket Cloud
 *   connection states side by side.
 * - Configures Bitbucket workspace, target repositories, security reviewer
 *   group/handles, lookback window, and optional encrypted access token (stored
 *   exclusively in Forge KVS secrets — never echoed back to the browser).
 * - Runs the 6-part live Bitbucket capability probe (`testBitbucketConnection`)
 *   reporting Repositories, Pull Requests, Approvals, Changed Paths, Merge
 *   Metadata, and Jira Key extraction independently.
 * - Clearly states when Bitbucket is disconnected:
 *   "Live Bitbucket is not connected. This evaluation uses imported evidence."
 */

import React, { useCallback, useEffect, useState } from 'react';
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
        : `Bitbucket check completed with missing permissions or empty repository. Review the 6-part capability table below.`,
    });
  };

  const handleAddDiscoveredRepo = (slug: string) => {
    const current = new Set(parseSlugList(reposText));
    current.add(slug);
    setReposText(Array.from(current).join(', '));
  };

  return (
    <section className="ct-section">
      {/* Platform Evidence Sources Status Overview */}
      <div className="ct-card">
        <div className="ct-card-head">
          <div>
            <h2>Connected Evidence Sources &amp; Permissions</h2>
            <p className="ct-small ct-muted">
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
            {loading ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>

        <div className="ct-detail-grid">
          <div className="ct-subbox">
            <div className="ct-control-title-row">
              <strong>Jira Cloud</strong>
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
                ? `${workspace.projects.length} accessible project(s). Permissions: Browse=${
                    workspace.permissions.BROWSE_PROJECTS ? 'Yes' : 'No'
                  }, Create=${workspace.permissions.CREATE_ISSUES ? 'Yes' : 'No'}, Link=${
                    workspace.permissions.LINK_ISSUES ? 'Yes' : 'No'
                  }.`
                : workspace?.jiraError ?? 'Jira access unavailable.'}
            </p>
          </div>

          <div className="ct-subbox">
            <div className="ct-control-title-row">
              <strong>Confluence Cloud</strong>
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

          <div className="ct-subbox">
            <div className="ct-control-title-row">
              <strong>Bitbucket Cloud (Optional)</strong>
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
              Encrypted Token Saved ({conn.tokenHint ?? '••••'})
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
            {busy === 'save' ? 'Saving...' : 'Save Bitbucket Settings'}
          </button>
          <button
            type="button"
            className="ct-btn ct-btn-secondary"
            disabled={busy !== null || !bbWorkspace.trim()}
            onClick={() => void handleTestCapabilities()}
          >
            {busy === 'test' ? 'Probing Capabilities...' : 'Test 6-Part Capabilities'}
          </button>
          {conn?.hasToken && (
            <button
              type="button"
              className="ct-btn ct-btn-secondary"
              disabled={busy !== null}
              onClick={() => void handleClearToken()}
            >
              {busy === 'clear_token' ? 'Clearing...' : 'Clear Saved Token'}
            </button>
          )}
        </div>

        {conn?.updatedAt && (
          <p className="ct-small ct-muted ct-mt-8">
            Last updated {formatDateTime(conn.updatedAt)} by {conn.updatedBy ?? 'user'}.
          </p>
        )}
      </form>

      {/* 6-Part Capability Diagnostics Table */}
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
              {report.connected ? 'All Required Capabilities Ready' : 'Incomplete Permissions'}
            </span>
          </div>

          <div className="ct-table-wrap">
            <table className="ct-table">
              <thead>
                <tr>
                  <th>Capability</th>
                  <th>Status</th>
                  <th>Used For</th>
                  <th>Live Diagnostic Detail</th>
                </tr>
              </thead>
              <tbody>
                {CAPABILITY_LABELS.map((item) => {
                  const cap = report.capabilities[item.key];
                  return (
                    <tr key={item.key}>
                      <td className="ct-bold">{item.label}</td>
                      <td>
                        <span
                          className={`ct-pill ${
                            cap.supported ? 'ct-pill-pass' : 'ct-pill-fail'
                          }`}
                        >
                          {cap.supported ? '✓ Supported' : '✕ Unavailable'}
                        </span>
                      </td>
                      <td className="ct-small ct-muted">{item.purpose}</td>
                      <td className="ct-small">{cap.detail}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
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

export default ConnectionsTab;