/**
 * ControlTrace v3 — Live Bitbucket Cloud Evidence Adapter (WP15C-1 / F22)
 *
 * Translates Bitbucket Cloud REST v2.0 pull requests, participants, diffstats,
 * and build statuses into the canonical `ChangeEvidence` contract with
 * `provenance.mode = 'live'` and `provenance.system = 'bitbucket'`.
 *
 * Hard rules:
 * - Zero knowledge of external test datasets (enforced by CI Guard G1).
 * - Preserves four-outcome fidelity:
 *   - If `participants` is absent from the PR response, `approvals` stays
 *     `undefined` (`unknown` in R10/R11), never an empty array or pass.
 *   - If `participants` is present with zero approvals, `approvals` is `[]`.
 * - Returns structured `CollectionError[]` and `truncated` flags on every run
 *   so partial or failing reads are never hidden as empty passes.
 */

import type {
  ChangeApproval,
  ChangeCheck,
  ChangeEvidence,
  CollectionError,
  SourceCollectionStats,
} from '../domain/types';
import type {
  BitbucketAccountDto,
  BitbucketClient,
  BitbucketCommitStatusDto,
  BitbucketDiffstatEntryDto,
  BitbucketPullRequestDto,
} from '../integrations/bitbucketClient';
import { normalizeAdapterError, redactSecrets } from './errors';

// ============================================================================
// 1. Connection Config, Capability Probe & Collection Contracts
// ============================================================================

export interface BitbucketConnectionConfig {
  enabled: boolean;
  workspace: string;
  repositories: string[];
  /** Optional reviewer group label assigned to configured security reviewers. */
  reviewerGroup?: string;
  /** Optional list of Bitbucket usernames / display names / accountIds belonging to `reviewerGroup`. */
  securityReviewers?: string[];
  /** Optional time window in days for PR collection (default 90). */
  windowDays?: number;
  updatedAt?: string;
  updatedBy?: string;
}

export interface BitbucketCapabilityCheck {
  supported: boolean;
  detail: string;
}

export interface BitbucketCapabilityReport {
  connected: boolean;
  workspace: string;
  checkedAt: string;
  checkedRepository?: string;
  capabilities: {
    repositories: BitbucketCapabilityCheck;
    pullRequests: BitbucketCapabilityCheck;
    approvals: BitbucketCapabilityCheck;
    changedPaths: BitbucketCapabilityCheck;
    mergeMetadata: BitbucketCapabilityCheck;
    jiraKeys: BitbucketCapabilityCheck;
  };
  discoveredRepositories: string[];
}

export interface CollectBitbucketOptions {
  workspace: string;
  repositories: readonly string[];
  reviewerGroup?: string;
  securityReviewers?: readonly string[];
  /** Only include PRs updated within the last N days when specified. */
  windowDays?: number;
  maxRecords?: number;
  maxPagesPerRepo?: number;
  capturedAt?: string;
}

export interface BitbucketCollectionResult {
  evidence: ChangeEvidence[];
  stats: SourceCollectionStats;
  errors: CollectionError[];
  truncated: boolean;
}

// ============================================================================
// 2. Pure Normalization Helpers
// ============================================================================

const JIRA_KEY_RE = /\b([A-Z][A-Z0-9_]{1,15}-\d+)\b/g;

function normalizeHandle(raw: string | undefined): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function resolveAccountLabel(account?: BitbucketAccountDto): string {
  return (
    account?.nickname?.trim() ||
    account?.username?.trim() ||
    account?.display_name?.trim() ||
    account?.account_id?.trim() ||
    account?.uuid?.trim() ||
    'unknown-reviewer'
  );
}

function accountMatchesReviewerList(
  account: BitbucketAccountDto | undefined,
  reviewerSet: ReadonlySet<string>
): boolean {
  if (!account || reviewerSet.size === 0) return false;
  const candidates = [
    account.nickname,
    account.username,
    account.display_name,
    account.account_id,
    account.uuid,
  ];
  return candidates.some((c) => reviewerSet.has(normalizeHandle(c)));
}

/**
 * Extract unique Jira issue keys (e.g., `SEC-41`) from PR title, source branch,
 * and description text without treating untrusted text as instructions.
 */
export function extractJiraKeysFromPullRequest(
  pr: Pick<BitbucketPullRequestDto, 'title' | 'description' | 'source'>
): string[] {
  const haystack = [
    pr.title ?? '',
    pr.source?.branch?.name ?? '',
    pr.description ?? '',
  ].join('\n');

  const keys = new Set<string>();
  JIRA_KEY_RE.lastIndex = 0;
  let match = JIRA_KEY_RE.exec(haystack);
  while (match !== null) {
    if (match[1]) {
      keys.add(match[1].toUpperCase());
    }
    match = JIRA_KEY_RE.exec(haystack);
  }
  return Array.from(keys).sort();
}

function extractChangedPaths(entries: readonly BitbucketDiffstatEntryDto[]): string[] {
  const paths = new Set<string>();
  for (const entry of entries) {
    const p = entry.new?.path?.trim() || entry.old?.path?.trim();
    if (p) paths.add(p);
  }
  return Array.from(paths).sort();
}

function normalizeCommitStatuses(
  statuses: readonly BitbucketCommitStatusDto[] | undefined
): ChangeCheck[] | undefined {
  if (!statuses || statuses.length === 0) return undefined;
  return statuses.map((s) => {
    const rawState = (s.state ?? '').toUpperCase();
    const mapped: ChangeCheck['status'] =
      rawState === 'SUCCESSFUL'
        ? 'pass'
        : rawState === 'FAILED' || rawState === 'STOPPED'
          ? 'fail'
          : 'pending';
    return {
      name: s.name?.trim() || s.key?.trim() || 'bitbucket-check',
      status: mapped,
      at: s.updated_on || s.created_on || undefined,
    };
  });
}

function normalizeApprovals(
  pr: BitbucketPullRequestDto,
  reviewerGroup?: string,
  securityReviewers?: readonly string[]
): ChangeApproval[] | undefined {
  // Missing participants array means approval data was not returned -> unknown!
  if (!Array.isArray(pr.participants)) {
    return undefined;
  }

  const reviewerSet = new Set(
    (securityReviewers ?? []).map((r) => normalizeHandle(r)).filter(Boolean)
  );

  const approvals: ChangeApproval[] = [];
  for (const p of pr.participants) {
    const isApproved = p.approved === true || p.state === 'approved';
    if (!isApproved) continue;

    const by = resolveAccountLabel(p.user);
    const inConfiguredGroup =
      reviewerGroup &&
      (reviewerSet.size === 0
        ? p.role === 'REVIEWER'
        : accountMatchesReviewerList(p.user, reviewerSet));

    approvals.push({
      by,
      group: inConfiguredGroup ? reviewerGroup : undefined,
      at: p.participated_on || undefined,
    });
  }

  return approvals;
}

/**
 * Normalize a live Bitbucket Cloud pull request + diffstat + statuses into
 * the canonical `ChangeEvidence` shape evaluated by rules R09–R14.
 */
export function normalizeBitbucketPullRequest(params: {
  workspace: string;
  repository: string;
  pr: BitbucketPullRequestDto;
  diffstat?: readonly BitbucketDiffstatEntryDto[];
  statuses?: readonly BitbucketCommitStatusDto[];
  reviewerGroup?: string;
  securityReviewers?: readonly string[];
  capturedAt: string;
}): ChangeEvidence {
  const {
    workspace,
    repository,
    pr,
    diffstat,
    statuses,
    reviewerGroup,
    securityReviewers,
    capturedAt,
  } = params;

  const changeId = `PR-${pr.id}`;
  const sourceId = `${workspace}/${repository}#${pr.id}`;
  const mergedAt =
    (pr.state ?? '').toUpperCase() === 'MERGED'
      ? pr.merge_commit?.date || pr.closed_on || pr.updated_on || undefined
      : undefined;

  return {
    id: `bitbucket:${sourceId}`,
    kind: 'change',
    provenance: {
      mode: 'live',
      system: 'bitbucket',
      sourceId,
      sourceUrl: pr.links?.html?.href,
      capturedAt,
    },
    repository,
    changeId,
    title: pr.title?.trim() || changeId,
    author: pr.author ? resolveAccountLabel(pr.author) : undefined,
    changedPaths: diffstat ? extractChangedPaths(diffstat) : [],
    linkedJiraKeys: extractJiraKeysFromPullRequest(pr),
    approvals: normalizeApprovals(pr, reviewerGroup, securityReviewers),
    checks: normalizeCommitStatuses(statuses),
    mergedAt,
  };
}

// ============================================================================
// 3. Live Collection Pipeline
// ============================================================================

/**
 * Collect live pull request evidence from Bitbucket Cloud across one or more
 * repositories, honoring `maxRecords` and returning an honest collection report.
 */
export async function collectBitbucketEvidence(
  client: BitbucketClient,
  options: CollectBitbucketOptions
): Promise<BitbucketCollectionResult> {
  const capturedAt = options.capturedAt ?? new Date().toISOString();
  const maxRecords = Math.max(1, Math.min(500, Math.floor(options.maxRecords ?? 100)));
  const maxPagesPerRepo = Math.max(
    1,
    Math.min(10, Math.floor(options.maxPagesPerRepo ?? 4))
  );
  const cutoffMs =
    typeof options.windowDays === 'number' && options.windowDays > 0
      ? Date.parse(capturedAt) - options.windowDays * 24 * 60 * 60 * 1000
      : undefined;

  const evidence: ChangeEvidence[] = [];
  const errors: CollectionError[] = [];
  let pagesRead = 0;
  let matched = 0;
  let truncated = false;

  const targetRepos = options.repositories
    .map((r) => r.trim())
    .filter(Boolean);

  if (targetRepos.length === 0) {
    errors.push({
      system: 'bitbucket',
      kind: 'source_unavailable',
      message: 'No Bitbucket repositories are configured for this connection.',
      required: false,
    });
    return {
      evidence: [],
      stats: {
        system: 'bitbucket',
        mode: 'live',
        matched: 0,
        collected: 0,
        pagesRead: 0,
        truncated: false,
        capturedAt,
      },
      errors,
      truncated: false,
    };
  }

  for (const repo of targetRepos) {
    if (evidence.length >= maxRecords) {
      truncated = true;
      break;
    }

    let nextUrl: string | undefined;
    let repoPages = 0;

    while (repoPages < maxPagesPerRepo && evidence.length < maxRecords) {
      let page;
      try {
        page = await client.listPullRequests(options.workspace, repo, {
          states: ['MERGED', 'OPEN'],
          pageLen: Math.min(25, maxRecords - evidence.length + 1),
          nextUrl,
        });
      } catch (caught) {
        const err = normalizeAdapterError(
          caught,
          'bitbucket',
          `listPullRequests(${options.workspace}/${repo})`
        );
        errors.push({
          system: 'bitbucket',
          kind: err.kind,
          message: err.message,
          required: true,
        });
        break;
      }

      pagesRead += 1;
      repoPages += 1;

      for (const summaryPr of page.values) {
        if (cutoffMs !== undefined && summaryPr.updated_on) {
          const prMs = Date.parse(summaryPr.updated_on);
          if (!Number.isNaN(prMs) && prMs < cutoffMs) {
            continue;
          }
        }

        matched += 1;
        if (evidence.length >= maxRecords) {
          truncated = true;
          break;
        }

        // Fetch PR details (participants/approvals), diffstat (paths), and statuses
        let fullPr = summaryPr;
        if (!Array.isArray(summaryPr.participants)) {
          try {
            fullPr = await client.getPullRequest(
              options.workspace,
              repo,
              summaryPr.id
            );
          } catch (caught) {
            const err = normalizeAdapterError(
              caught,
              'bitbucket',
              `getPullRequest(${repo}#${summaryPr.id})`
            );
            errors.push({
              system: 'bitbucket',
              kind: err.kind,
              message: err.message,
              required: false,
            });
          }
        }

        let diffstat: BitbucketDiffstatEntryDto[] | undefined;
        try {
          diffstat = await client.getPullRequestDiffstat(
            options.workspace,
            repo,
            summaryPr.id
          );
        } catch (caught) {
          const err = normalizeAdapterError(
            caught,
            'bitbucket',
            `getPullRequestDiffstat(${repo}#${summaryPr.id})`
          );
          errors.push({
            system: 'bitbucket',
            kind: err.kind,
            message: err.message,
            required: false,
          });
        }

        let statuses: BitbucketCommitStatusDto[] | undefined;
        try {
          statuses = await client.getPullRequestStatuses(
            options.workspace,
            repo,
            summaryPr.id
          );
        } catch {
          // Statuses are optional; missing statuses surface honestly as undefined/unknown.
        }

        evidence.push(
          normalizeBitbucketPullRequest({
            workspace: options.workspace,
            repository: repo,
            pr: fullPr,
            diffstat,
            statuses,
            reviewerGroup: options.reviewerGroup,
            securityReviewers: options.securityReviewers,
            capturedAt,
          })
        );
      }

      if (page.next && evidence.length < maxRecords) {
        nextUrl = page.next;
        if (repoPages >= maxPagesPerRepo) {
          truncated = true;
        }
      } else {
        if (page.next) truncated = true;
        break;
      }
    }
  }

  return {
    evidence,
    stats: {
      system: 'bitbucket',
      mode: 'live',
      matched,
      collected: evidence.length,
      pagesRead,
      truncated,
      capturedAt,
    },
    errors,
    truncated,
  };
}

// ============================================================================
// 4. Connection Capability Diagnostics (Section 10 F22)
// ============================================================================

/**
 * Probe each of the six required Bitbucket Cloud capabilities separately so the
 * Connections screen shows exact read permissions without silent degradation.
 */
export async function probeBitbucketCapabilities(
  client: BitbucketClient,
  params: {
    workspace: string;
    repositories?: readonly string[];
    checkedAt?: string;
  }
): Promise<BitbucketCapabilityReport> {
  const checkedAt = params.checkedAt ?? new Date().toISOString();
  const capabilities: BitbucketCapabilityReport['capabilities'] = {
    repositories: { supported: false, detail: 'Not checked.' },
    pullRequests: { supported: false, detail: 'Not checked.' },
    approvals: { supported: false, detail: 'Not checked.' },
    changedPaths: { supported: false, detail: 'Not checked.' },
    mergeMetadata: { supported: false, detail: 'Not checked.' },
    jiraKeys: { supported: false, detail: 'Not checked.' },
  };

  let discoveredRepositories: string[] = [];
  let targetRepo = params.repositories?.find((r) => r.trim().length > 0)?.trim();

  // 1. Repositories capability
  try {
    const repoPage = await client.listRepositories(params.workspace, { pageLen: 25 });
    discoveredRepositories = repoPage.values.map((r) => r.slug);
    capabilities.repositories = {
      supported: true,
      detail: `Readable (${discoveredRepositories.length} repository slug(s) returned).`,
    };
    if (!targetRepo && discoveredRepositories.length > 0) {
      targetRepo = discoveredRepositories[0];
    }
  } catch (caught) {
    const err = normalizeAdapterError(caught, 'bitbucket', 'listRepositories');
    capabilities.repositories = {
      supported: false,
      detail: redactSecrets(err.message),
    };
  }

  if (!targetRepo) {
    return {
      connected: capabilities.repositories.supported,
      workspace: params.workspace,
      checkedAt,
      capabilities,
      discoveredRepositories,
    };
  }

  // 2. Pull requests capability
  let probePr: BitbucketPullRequestDto | undefined;
  try {
    const prPage = await client.listPullRequests(params.workspace, targetRepo, {
      states: ['MERGED', 'OPEN'],
      pageLen: 5,
    });
    probePr = prPage.values[0];
    capabilities.pullRequests = {
      supported: true,
      detail: `Readable on ${targetRepo} (${prPage.values.length} recent PR(s) inspected).`,
    };
  } catch (caught) {
    const err = normalizeAdapterError(caught, 'bitbucket', 'listPullRequests');
    capabilities.pullRequests = {
      supported: false,
      detail: redactSecrets(err.message),
    };
  }

  if (!probePr) {
    if (capabilities.pullRequests.supported) {
      const noPrMsg = `No open or merged pull requests found in ${targetRepo} to inspect.`;
      capabilities.approvals = { supported: false, detail: noPrMsg };
      capabilities.changedPaths = { supported: false, detail: noPrMsg };
      capabilities.mergeMetadata = { supported: false, detail: noPrMsg };
      capabilities.jiraKeys = { supported: false, detail: noPrMsg };
    }
    return {
      connected: capabilities.repositories.supported && capabilities.pullRequests.supported,
      workspace: params.workspace,
      checkedAt,
      checkedRepository: targetRepo,
      capabilities,
      discoveredRepositories,
    };
  }

  // 3. Reviewer approvals + merge metadata + Jira key extraction
  try {
    const detail = await client.getPullRequest(
      params.workspace,
      targetRepo,
      probePr.id
    );
    const hasParticipants = Array.isArray(detail.participants);
    capabilities.approvals = hasParticipants
      ? {
          supported: true,
          detail: `Participants readable (${detail.participants!.length} participant(s) on PR #${detail.id}).`,
        }
      : {
          supported: false,
          detail: 'PR detail omitted participants array; approvals would evaluate as unknown.',
        };

    const hasMergeMeta = Boolean(
      detail.state && (detail.updated_on || detail.closed_on || detail.merge_commit?.date)
    );
    capabilities.mergeMetadata = hasMergeMeta
      ? {
          supported: true,
          detail: `State "${detail.state}" and timestamps readable on PR #${detail.id}.`,
        }
      : {
          supported: false,
          detail: 'Merge state or timestamps missing on PR detail.',
        };

    const keys = extractJiraKeysFromPullRequest(detail);
    capabilities.jiraKeys = {
      supported: true,
      detail:
        keys.length > 0
          ? `Extracted Jira key(s) from PR #${detail.id}: ${keys.join(', ')}.`
          : `Parser ready (PR #${detail.id} title/branch contained no Jira issue keys).`,
    };
  } catch (caught) {
    const err = normalizeAdapterError(caught, 'bitbucket', 'getPullRequest');
    const msg = redactSecrets(err.message);
    capabilities.approvals = { supported: false, detail: msg };
    capabilities.mergeMetadata = { supported: false, detail: msg };
    capabilities.jiraKeys = { supported: false, detail: msg };
  }

  // 4. Changed paths (diffstat) capability
  try {
    const diffstat = await client.getPullRequestDiffstat(
      params.workspace,
      targetRepo,
      probePr.id,
      50
    );
    const paths = extractChangedPaths(diffstat);
    capabilities.changedPaths = {
      supported: true,
      detail: `Diffstat readable (${paths.length} path(s) on PR #${probePr.id}).`,
    };
  } catch (caught) {
    const err = normalizeAdapterError(caught, 'bitbucket', 'getPullRequestDiffstat');
    capabilities.changedPaths = {
      supported: false,
      detail: redactSecrets(err.message),
    };
  }

  const connected =
    capabilities.repositories.supported &&
    capabilities.pullRequests.supported &&
    capabilities.approvals.supported &&
    capabilities.changedPaths.supported;

  return {
    connected,
    workspace: params.workspace,
    checkedAt,
    checkedRepository: targetRepo,
    capabilities,
    discoveredRepositories,
  };
}