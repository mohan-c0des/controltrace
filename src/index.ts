/**
 * ControlTrace v3 — Forge Runtime Entry Point (WP07C + WP10C + WP12 + WP13B)
 *
 * Bridges Atlassian Forge runtime primitives (`@forge/resolver`, `@forge/api`,
 * `@forge/kvs`, `@forge/events` v2) to our testable ControlTrace layers:
 * - `handler`: Interactive Custom UI resolver definitions using `api.asUser()`
 *   so Jira and Confluence reads/writes respect user permissions and attribute
 *   audit logs to the acting human (shared by `jira:projectPage` & `jira:issuePanel`).
 * - `queueHandler`: Background `@forge/events` v2 async queue consumer for
 *   multi-page chunked evaluations (`controltrace-jobs`).
 * - `staleEvidenceTrigger`: Lightweight Jira product trigger (`F18`) that marks
 *   affected controls stale in KVS when in-scope issues or links change.
 * - `rovo*`: Grounded Rovo Agent & Atlassian MCP (`rovo:mcp`) action handlers.
 */

import Resolver from '@forge/resolver';
import api, { assumeTrustedRoute, fetch as forgeFetch } from '@forge/api';
import { kvs } from '@forge/kvs';
import { Queue } from '@forge/events';

import {
  JiraClient,
  createForgeJiraTransport,
  type AssumeTrustedRouteFn,
  type ForgeJiraApiLike,
} from './integrations/jiraClient';
import {
  ConfluenceClient,
  createForgeConfluenceTransport,
  type AssumeTrustedConfluenceRouteFn,
  type ForgeConfluenceApiLike,
} from './integrations/confluenceClient';
import {
  createForgeBitbucketTransport,
  type ForgeFetchLike,
} from './integrations/bitbucketClient';
import {
  createForgeKvStore,
  type ForgeKvsLike,
} from './storage/keys';
import { createRepositories } from './storage/repo';
import type { SecretKvStore } from './services/bitbucket';
import {
  CONTROLTRACE_JOBS_QUEUE_KEY,
  createForgeQueueDispatcher,
  handler as queueHandler,
  type ForgeQueueLike,
} from './queue/consumer';
import {
  registerControlTraceResolvers,
  type ForgeResolverContext,
  type ForgeResolverLike,
  type ResolverDeps,
} from './resolvers/index';
import {
  rovoCheckControlStatus,
  rovoConfirmRepairPlan,
  rovoDraftRepairPlan,
  rovoExplainControlFinding,
  rovoFindControlDrift,
  rovoListControls,
} from './rovo/actions';
import { createStaleEvidenceHandler } from './triggers/staleEvidence';
import { handleScheduledDriftTrigger } from './triggers/scheduledDrift';

// Instantiate Forge KVS and Queue wrappers once at module level per Forge best practices.
const kvStore = createForgeKvStore(kvs as unknown as ForgeKvsLike);
const forgeQueue = new Queue({
  key: CONTROLTRACE_JOBS_QUEUE_KEY,
}) as unknown as ForgeQueueLike;
const queueDispatcher = createForgeQueueDispatcher(forgeQueue);

const jiraTransport = createForgeJiraTransport({
  api: api as unknown as ForgeJiraApiLike,
  assumeTrustedRoute: assumeTrustedRoute as unknown as AssumeTrustedRouteFn,
  authMode: 'asUser',
});

const confluenceTransport = createForgeConfluenceTransport({
  api: api as unknown as ForgeConfluenceApiLike,
  assumeTrustedRoute: assumeTrustedRoute as unknown as AssumeTrustedConfluenceRouteFn,
  authMode: 'asUser',
});

const bitbucketTransport = createForgeBitbucketTransport(
  forgeFetch as unknown as ForgeFetchLike
);

/**
 * Build tenant-scoped resolver dependencies from the verified Forge context.
 */
function createForgeResolverDeps(context: ForgeResolverContext): ResolverDeps {
  const siteId = context.cloudId!;
  const actorAccountId = context.accountId?.trim() || 'unknown-user';
  const siteBaseUrl =
    typeof context.siteUrl === 'string' && context.siteUrl.trim().length > 0
      ? context.siteUrl.trim().replace(/\/+$/, '')
      : undefined;

  return {
    siteId,
    actorAccountId,
    siteBaseUrl,
    repos: createRepositories(kvStore, siteId),
    kvStore,
    secretStore: kvs as unknown as SecretKvStore,
    bitbucketTransport,
    jiraClient: new JiraClient({
      transport: jiraTransport,
      siteBaseUrl,
    }),
    confluenceClient: new ConfluenceClient({
      transport: confluenceTransport,
      siteBaseUrl,
    }),
    queue: queueDispatcher,
    pageSize: 50,
    maxPagesPerJob: 20,
  };
}

const resolver = new Resolver();
registerControlTraceResolvers(
  resolver as unknown as ForgeResolverLike,
  createForgeResolverDeps
);

/** Exported Forge resolver handler referenced by `manifest.yml` (`index.handler`). */
export const handler = resolver.getDefinitions();

/** Exported Forge `@forge/events` v2 consumer handler (`index.queueHandler`). */
export { queueHandler };

/** Exported Forge Jira product trigger handler (`index.staleEvidenceTrigger`). */
export const staleEvidenceTrigger = createStaleEvidenceHandler({ kvStore });

/** Exported Forge scheduled drift trigger handler (`index.scheduledDriftTrigger`). */
export const scheduledDriftTrigger = handleScheduledDriftTrigger;

/** Exported Forge Rovo Agent & Atlassian MCP (`rovo:mcp`) action handlers. */
export {
  rovoListControls,
  rovoCheckControlStatus,
  rovoFindControlDrift,
  rovoExplainControlFinding,
  rovoDraftRepairPlan,
  rovoConfirmRepairPlan,
};