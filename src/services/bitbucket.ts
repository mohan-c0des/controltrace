/**
 * ControlTrace v3 — Live Bitbucket Connection & Collector Service (WP15C-2 / F22)
 *
 * Manages tenant-scoped Bitbucket Cloud connection configuration, encrypted
 * token storage (via Forge KVS secrets when available), 6-part capability
 * probes, and the `BitbucketCollectorFn` hook consumed by `EvaluationService`.
 *
 * Security (Defense-in-Depth Layers 2, 4, 5, 9):
 * - Keys are tenant-scoped (`ct:{siteId}:conn:bitbucket`).
 * - Access tokens are NEVER returned to the UI, NEVER logged, and NEVER stored
 *   in audit events (only `hasToken: boolean` and last-4 hint are surfaced).
 * - When Bitbucket is disconnected or disabled, evaluations gracefully fall
 *   back to Evidence Ledger records without blocking the app.
 */

import {
  collectBitbucketEvidence,
  probeBitbucketCapabilities,
  type BitbucketCapabilityReport,
  type BitbucketConnectionConfig,
} from '../adapters/bitbucket';
import {
  BitbucketClient,
  assertValidBitbucketSlug,
  type BitbucketTransport,
} from '../integrations/bitbucketClient';
import { assertValidSiteId, type KvStore } from '../storage/keys';
import type { Control } from '../domain/types';
import { AuditService, ServiceValidationError, type ClockFn } from './core';
import type { BitbucketCollectionOutput, BitbucketCollectorFn } from './evaluation';

// ============================================================================
// 1. Secret Store Contract & Public View Models
// ============================================================================

export interface SecretKvStore {
  getSecret<T = string>(key: string): Promise<T | undefined>;
  setSecret(key: string, value: string): Promise<void>;
  deleteSecret(key: string): Promise<void>;
}

export interface BitbucketConnectionView {
  configured: boolean;
  enabled: boolean;
  workspace: string;
  repositories: string[];
  reviewerGroup?: string;
  securityReviewers: string[];
  windowDays: number;
  hasToken: boolean;
  tokenHint?: string;
  updatedAt?: string;
  updatedBy?: string;
  lastCapabilityReport?: BitbucketCapabilityReport | null;
}

export interface SaveBitbucketConnectionInput {
  enabled: boolean;
  workspace: string;
  repositories: string[];
  reviewerGroup?: string;
  securityReviewers?: string[];
  windowDays?: number;
  /** Optional new access token. Omit/blank to preserve existing saved token. */
  accessToken?: string;
  /** Set true to remove the stored access token. */
  clearToken?: boolean;
}

interface StoredBitbucketRecord {
  config: BitbucketConnectionConfig;
  hasToken: boolean;
  tokenHint?: string;
  lastCapabilityReport?: BitbucketCapabilityReport | null;
}

export interface BitbucketConnectionServiceOptions {
  kvStore: KvStore;
  /** Optional Forge encrypted KVS secret store (`kvs.getSecret`/`setSecret`). */
  secretStore?: SecretKvStore;
  siteId: string;
  audit: AuditService;
  transport?: BitbucketTransport;
  now?: ClockFn;
}

const defaultClock: ClockFn = () => new Date().toISOString();

function configKey(siteId: string): string {
  return `ct:${assertValidSiteId(siteId)}:conn:bitbucket`;
}

function tokenKey(siteId: string): string {
  return `ct:${assertValidSiteId(siteId)}:conn:bitbucket:token`;
}

function maskTokenHint(token: string): string {
  const clean = token.trim();
  if (clean.length <= 4) return '••••';
  return `••••${clean.slice(-4)}`;
}

function dedupeSlugs(items: readonly string[], label: string): string[] {
  const out = new Set<string>();
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    out.add(assertValidBitbucketSlug(trimmed, label));
  }
  return Array.from(out);
}

// ============================================================================
// 2. BitbucketConnectionService Implementation
// ============================================================================

export class BitbucketConnectionService {
  private readonly kvStore: KvStore;
  private readonly secretStore?: SecretKvStore;
  private readonly siteId: string;
  private readonly audit: AuditService;
  private readonly transport?: BitbucketTransport;
  private readonly now: ClockFn;

  constructor(options: BitbucketConnectionServiceOptions) {
    this.kvStore = options.kvStore;
    this.secretStore = options.secretStore;
    this.siteId = assertValidSiteId(options.siteId);
    this.audit = options.audit;
    this.transport = options.transport;
    this.now = options.now ?? defaultClock;
  }

  private async readToken(): Promise<string | undefined> {
    const key = tokenKey(this.siteId);
    if (this.secretStore) {
      return this.secretStore.getSecret<string>(key);
    }
    return this.kvStore.get<string>(key);
  }

  private async writeToken(token: string): Promise<void> {
    const key = tokenKey(this.siteId);
    if (this.secretStore) {
      await this.secretStore.setSecret(key, token);
      return;
    }
    await this.kvStore.set(key, token);
  }

  private async deleteToken(): Promise<void> {
    const key = tokenKey(this.siteId);
    if (this.secretStore) {
      await this.secretStore.deleteSecret(key);
      return;
    }
    await this.kvStore.delete(key);
  }

  /**
   * Read the sanitized Bitbucket connection status for the Connections UI.
   * Never exposes the raw access token.
   */
  public async getConnection(): Promise<BitbucketConnectionView> {
    const stored = await this.kvStore.get<StoredBitbucketRecord>(
      configKey(this.siteId)
    );
    if (!stored) {
      return {
        configured: false,
        enabled: false,
        workspace: '',
        repositories: [],
        reviewerGroup: 'security-reviewers',
        securityReviewers: [],
        windowDays: 90,
        hasToken: false,
        lastCapabilityReport: null,
      };
    }

    return {
      configured: stored.config.workspace.length > 0,
      enabled: stored.config.enabled,
      workspace: stored.config.workspace,
      repositories: stored.config.repositories,
      reviewerGroup: stored.config.reviewerGroup,
      securityReviewers: stored.config.securityReviewers ?? [],
      windowDays: stored.config.windowDays ?? 90,
      hasToken: stored.hasToken,
      tokenHint: stored.tokenHint,
      updatedAt: stored.config.updatedAt,
      updatedBy: stored.config.updatedBy,
      lastCapabilityReport: stored.lastCapabilityReport ?? null,
    };
  }

  /**
   * Validate and persist Bitbucket workspace/repository configuration and
   * optional access token, writing a redacted audit trail event.
   */
  public async saveConnection(
    input: SaveBitbucketConnectionInput,
    actor: string
  ): Promise<BitbucketConnectionView> {
    const workspace = input.workspace.trim()
      ? assertValidBitbucketSlug(input.workspace, 'workspace')
      : '';

    if (input.enabled && !workspace) {
      throw new ServiceValidationError(
        'A Bitbucket workspace slug is required when enabling the live Bitbucket connector.'
      );
    }

    const repositories = dedupeSlugs(input.repositories ?? [], 'repository');
    const securityReviewers = Array.from(
      new Set((input.securityReviewers ?? []).map((r) => r.trim()).filter(Boolean))
    );
    const windowDays = Math.max(
      1,
      Math.min(365, Math.floor(input.windowDays ?? 90))
    );
    const nowIso = this.now();

    const existing = await this.kvStore.get<StoredBitbucketRecord>(
      configKey(this.siteId)
    );
    let hasToken = existing?.hasToken ?? false;
    let tokenHint = existing?.tokenHint;

    if (input.clearToken) {
      await this.deleteToken();
      hasToken = false;
      tokenHint = undefined;
    } else if (input.accessToken && input.accessToken.trim().length > 0) {
      const cleanToken = input.accessToken.trim();
      await this.writeToken(cleanToken);
      hasToken = true;
      tokenHint = maskTokenHint(cleanToken);
    }

    const nextRecord: StoredBitbucketRecord = {
      config: {
        enabled: input.enabled,
        workspace,
        repositories,
        reviewerGroup: input.reviewerGroup?.trim() || undefined,
        securityReviewers,
        windowDays,
        updatedAt: nowIso,
        updatedBy: actor,
      },
      hasToken,
      tokenHint,
      lastCapabilityReport: existing?.lastCapabilityReport ?? null,
    };

    await this.kvStore.set(configKey(this.siteId), nextRecord);

    await this.audit.record({
      actor,
      type: 'bitbucket_connection_updated',
      target: workspace || 'bitbucket',
      after: {
        enabled: nextRecord.config.enabled,
        workspace,
        repositories,
        reviewerGroup: nextRecord.config.reviewerGroup,
        windowDays,
        hasToken,
      },
      at: nowIso,
    });

    return this.getConnection();
  }

  /**
   * Run the 6-part Bitbucket Cloud capability check against saved (or provided)
   * connection settings and persist the latest report for the Connections UI.
   */
  public async testConnection(
    actor: string,
    override?: {
      workspace?: string;
      repositories?: string[];
      accessToken?: string;
    }
  ): Promise<BitbucketCapabilityReport> {
    if (!this.transport) {
      throw new ServiceValidationError(
        'Bitbucket outbound transport is not configured in this environment.'
      );
    }

    const stored = await this.kvStore.get<StoredBitbucketRecord>(
      configKey(this.siteId)
    );
    const workspace = (override?.workspace ?? stored?.config.workspace ?? '').trim();
    if (!workspace) {
      throw new ServiceValidationError(
        'Enter a Bitbucket workspace slug before testing capabilities.'
      );
    }

    const repositories =
      override?.repositories?.length
        ? dedupeSlugs(override.repositories, 'repository')
        : stored?.config.repositories ?? [];

    const token =
      override?.accessToken?.trim() || (await this.readToken()) || undefined;

    const client = new BitbucketClient({
      transport: this.transport,
      accessToken: token,
    });

    const report = await probeBitbucketCapabilities(client, {
      workspace: assertValidBitbucketSlug(workspace, 'workspace'),
      repositories,
      checkedAt: this.now(),
    });

    if (stored) {
      await this.kvStore.set(configKey(this.siteId), {
        ...stored,
        lastCapabilityReport: report,
      });
    }

    await this.audit.record({
      actor,
      type: 'bitbucket_connection_tested',
      target: workspace,
      after: {
        connected: report.connected,
        checkedRepository: report.checkedRepository,
        discoveredRepoCount: report.discoveredRepositories.length,
      },
      at: report.checkedAt,
    });

    return report;
  }

  /**
   * Return a `BitbucketCollectorFn` for `EvaluationService` that fetches live
   * pull request `ChangeEvidence` whenever Bitbucket is enabled and matches the
   * control's configured repositories.
   */
  public asEvaluationCollector(): BitbucketCollectorFn {
    return async (
      control: Control,
      capturedAt: string
    ): Promise<BitbucketCollectionOutput> => {
      if (!this.transport) {
        return {
          connected: false,
          evidence: [],
          errors: [],
          truncated: false,
        };
      }

      const stored = await this.kvStore.get<StoredBitbucketRecord>(
        configKey(this.siteId)
      );
      if (!stored || !stored.config.enabled || !stored.config.workspace) {
        return {
          connected: false,
          evidence: [],
          errors: [],
          truncated: false,
        };
      }

      const configuredRepos = stored.config.repositories;
      const scopeRepos = control.scope.ledger?.repositories ?? [];
      let targetRepos = configuredRepos;

      // If the control restricts repositories, intersect so unrelated repos
      // (such as sample pack datasets) are never polluted by live Bitbucket PRs.
      if (scopeRepos.length > 0 && configuredRepos.length > 0) {
        const scopeLower = new Set(scopeRepos.map((r) => r.trim().toLowerCase()));
        targetRepos = configuredRepos.filter((r) =>
          scopeLower.has(r.trim().toLowerCase())
        );
        if (targetRepos.length === 0) {
          return {
            connected: false,
            evidence: [],
            errors: [],
            truncated: false,
          };
        }
      }

      const token = await this.readToken();
      const client = new BitbucketClient({
        transport: this.transport,
        accessToken: token,
      });

      const collected = await collectBitbucketEvidence(client, {
        workspace: stored.config.workspace,
        repositories: targetRepos,
        reviewerGroup: stored.config.reviewerGroup,
        securityReviewers: stored.config.securityReviewers,
        windowDays: stored.config.windowDays,
        maxRecords: control.scope.maxRecords,
        capturedAt,
      });

      return {
        connected: true,
        evidence: collected.evidence,
        stats: collected.stats,
        errors: collected.errors,
        truncated: collected.truncated,
      };
    };
  }
}