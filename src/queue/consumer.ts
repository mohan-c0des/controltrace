/**
 * ControlTrace v3 — Forge Async Events v2 Queue Dispatcher & Consumer (WP06B)
 *
 * Implements Sections 7.3, 7.4, and 15.2 (WP06) for Atlassian `@forge/events` v2:
 * - Reads event payloads from `event.body` (v2 consumer contract verified in Gate 0).
 * - Validates every incoming queue payload with Zod (Defense-in-Depth Layer 5).
 * - Provides `createForgeQueueDispatcher` for production Forge queues and
 *   `InMemoryEvaluationQueue` for deterministic step-by-step Node service tests.
 * - Uses `api.asApp()` inside the Forge background worker (since Forge async
 *   consumers execute outside an interactive user session), while interactive
 *   resolvers continue using `api.asUser()`.
 * - Redacts secrets before logging any failure (Defense-in-Depth Layer 4).
 */

import { z } from 'zod';
import { redactSecrets } from '../adapters/errors.ts';
import {
  JiraClient,
  createForgeJiraTransport,
  type AssumeTrustedRouteFn,
  type ForgeJiraApiLike,
} from '../integrations/jiraClient.ts';
import {
  createForgeKvStore,
  type ForgeKvsLike,
  type KvStore,
} from '../storage/keys.ts';
import { createRepositories } from '../storage/repo.ts';
import { AuditService, type ClockFn } from '../services/core.ts';
import {
  EvaluationService,
  type ConfluenceCollectorFn,
  type EvaluationChunkQueuePayload,
  type EvaluationQueueDispatcher,
  type ProcessChunkResult,
} from '../services/evaluation.ts';

// ============================================================================
// 1. Constants & Zod Payload Schemas (Layer 5 Input Validation)
// ============================================================================

/** Queue key declared under `modules.consumer` in `manifest.yml`. */
export const CONTROLTRACE_JOBS_QUEUE_KEY = 'controltrace-jobs';

export const EvaluationChunkPayloadSchema = z.object({
  kind: z.literal('evaluation_chunk'),
  siteId: z.string().min(1).max(160),
  jobId: z.string().min(1).max(160),
  controlId: z.string().min(1).max(160),
});

export const PackJobPayloadSchema = z.object({
  kind: z.literal('pack_install_step'),
  siteId: z.string().min(1).max(160),
  jobId: z.string().min(1).max(160),
  packId: z.string().min(1).max(160),
});

export const QueueJobPayloadSchema = z.discriminatedUnion('kind', [
  EvaluationChunkPayloadSchema,
  PackJobPayloadSchema,
]);

export type QueueJobPayload = z.infer<typeof QueueJobPayloadSchema>;

/** Minimal structural shape of a `@forge/events` v2 consumer event. */
export interface ForgeAsyncEvent<TBody = unknown> {
  body?: TBody;
  jobId?: string;
  retryContext?: {
    retryCount: number;
    retryReason?: string;
  };
}

/** Minimal structural shape of `@forge/events` v2 `Queue` instance. */
export interface ForgeQueueLike {
  push(
    events:
      | { body: Record<string, unknown>; delayInSeconds?: number }
      | { body: Record<string, unknown>; delayInSeconds?: number }[]
  ): Promise<{ jobId?: string } | void>;
}

// ============================================================================
// 2. Queue Dispatchers (Production Forge + Deterministic In-Memory Test Queue)
// ============================================================================

/**
 * Wrap a `@forge/events` v2 `Queue` into an `EvaluationQueueDispatcher`.
 */
export function createForgeQueueDispatcher(
  queue: ForgeQueueLike
): EvaluationQueueDispatcher {
  return {
    async enqueueEvaluationChunk(
      payload: EvaluationChunkQueuePayload
    ): Promise<void> {
      const validated = EvaluationChunkPayloadSchema.parse(payload);
      await queue.push({
        body: {
          kind: validated.kind,
          siteId: validated.siteId,
          jobId: validated.jobId,
          controlId: validated.controlId,
        },
      });
    },
  };
}

/**
 * Deterministic FIFO in-memory queue implementing `EvaluationQueueDispatcher`
 * so WP06 Node service tests can step through chunked evaluation, cancellation,
 * transient page failure, and cursor-based resume with zero flakiness.
 */
export class InMemoryEvaluationQueue implements EvaluationQueueDispatcher {
  private readonly items: EvaluationChunkQueuePayload[] = [];
  public totalEnqueued = 0;

  public async enqueueEvaluationChunk(
    payload: EvaluationChunkQueuePayload
  ): Promise<void> {
    const validated = EvaluationChunkPayloadSchema.parse(payload);
    this.items.push(validated);
    this.totalEnqueued += 1;
  }

  public pendingCount(): number {
    return this.items.length;
  }

  public shift(): EvaluationChunkQueuePayload | undefined {
    return this.items.shift();
  }

  public peek(): EvaluationChunkQueuePayload | undefined {
    return this.items[0];
  }

  public clear(): void {
    this.items.length = 0;
  }
}

// ============================================================================
// 3. Testable Queue Event Processor
// ============================================================================

export type PackStepHandlerFn = (
  payload: z.infer<typeof PackJobPayloadSchema>
) => Promise<void>;

export interface QueueProcessorDeps {
  kvStore: KvStore;
  queue: EvaluationQueueDispatcher;
  createJiraClient(siteId: string): JiraClient | undefined;
  confluenceCollector?: ConfluenceCollectorFn;
  siteBaseUrl?: string;
  pageSize?: number;
  maxPagesPerJob?: number;
  now?: ClockFn;
  onPackInstallStep?: PackStepHandlerFn;
}

export interface QueueEventDispatchResult {
  handled: boolean;
  kind?: QueueJobPayload['kind'];
  chunkResult?: ProcessChunkResult;
  error?: string;
}

/**
 * Parse and validate the raw `event.body` delivered by `@forge/events` v2.
 */
export function parseQueueEventBody(event: ForgeAsyncEvent): QueueJobPayload {
  return QueueJobPayloadSchema.parse(event?.body);
}

/**
 * Create a pure, injectable processor for ControlTrace async queue events.
 * Shared between the Forge runtime `handler` and Node integration tests.
 */
export function createQueueEventProcessor(deps: QueueProcessorDeps) {
  return async function processQueueEvent(
    event: ForgeAsyncEvent
  ): Promise<QueueEventDispatchResult> {
    const parsed = QueueJobPayloadSchema.safeParse(event?.body);
    if (!parsed.success) {
      const msg = redactSecrets(
        `Invalid ControlTrace queue event body: ${parsed.error.issues
          .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
          .join('; ')}`
      );
      return { handled: false, error: msg };
    }

    const payload = parsed.data;

    if (payload.kind === 'pack_install_step') {
      if (!deps.onPackInstallStep) {
        return {
          handled: false,
          kind: payload.kind,
          error: 'No pack_install_step handler is registered.',
        };
      }
      await deps.onPackInstallStep(payload);
      return { handled: true, kind: payload.kind };
    }

    // kind === 'evaluation_chunk'
    const repos = createRepositories(deps.kvStore, payload.siteId);
    const audit = new AuditService(repos, deps.now);
    const jiraClient = deps.createJiraClient(payload.siteId);

    const evaluationService = new EvaluationService({
      repos,
      audit,
      jiraClient,
      queue: deps.queue,
      confluenceCollector: deps.confluenceCollector,
      siteBaseUrl: deps.siteBaseUrl,
      pageSize: deps.pageSize,
      maxPagesPerJob: deps.maxPagesPerJob,
      now: deps.now,
    });

    const chunkResult = await evaluationService.processEvaluationChunk(
      payload.jobId
    );

    return {
      handled: true,
      kind: payload.kind,
      chunkResult,
    };
  };
}

// ============================================================================
// 4. Forge Runtime Entry Point (`manifest.yml` consumer function handler)
// ============================================================================

async function buildForgeRuntimeDeps(): Promise<QueueProcessorDeps> {
  const [forgeApiMod, forgeKvsMod, forgeEventsMod] = await Promise.all([
    import('@forge/api'),
    import('@forge/kvs'),
    import('@forge/events'),
  ]);

  const forgeApi = (forgeApiMod.default ?? forgeApiMod) as unknown as ForgeJiraApiLike;
  const assumeTrustedRoute =
    forgeApiMod.assumeTrustedRoute as unknown as AssumeTrustedRouteFn;
  const forgeKvs = forgeKvsMod.kvs as unknown as ForgeKvsLike;
  const ForgeQueueCtor = forgeEventsMod.Queue as unknown as new (opts: {
    key: string;
  }) => ForgeQueueLike;

  const kvStore = createForgeKvStore(forgeKvs);
  const queue = createForgeQueueDispatcher(
    new ForgeQueueCtor({ key: CONTROLTRACE_JOBS_QUEUE_KEY })
  );

  // Forge async event consumers execute without an interactive user token, so
  // background Jira collection uses `asApp` while interactive resolvers use `asUser`.
  const jiraTransport = createForgeJiraTransport({
    api: forgeApi,
    assumeTrustedRoute,
    authMode: 'asApp',
  });
  const jiraClient = new JiraClient({ transport: jiraTransport });

  return {
    kvStore,
    queue,
    createJiraClient: () => jiraClient,
  };
}

/**
 * Forge `@forge/events` v2 consumer handler exported for `manifest.yml`.
 */
export async function handler(
  event: ForgeAsyncEvent
): Promise<QueueEventDispatchResult> {
  try {
    const deps = await buildForgeRuntimeDeps();
    const processEvent = createQueueEventProcessor(deps);
    const result = await processEvent(event);

    if (!result.handled && result.error) {
      console.error(`[ControlTrace Queue] ${redactSecrets(result.error)}`);
    }

    return result;
  } catch (caught) {
    const safeMsg = redactSecrets(
      caught instanceof Error ? caught.message : String(caught)
    );
    console.error(`[ControlTrace Queue] Unhandled consumer error: ${safeMsg}`);
    return {
      handled: false,
      error: safeMsg,
    };
  }
}