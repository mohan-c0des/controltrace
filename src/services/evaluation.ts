/**
     * ControlTrace v3 — Evaluation Orchestration & Async Chunked Job Runner (WP06A)
     *
     * Implements Sections 7.2, 7.3, 10 (F04, F10, F15), and 15.2 (WP06):
     * 1. Synchronous fast path for small scopes (1 Jira page or local Ledger scopes).
     * 2. Resumable async chunked collection for large multi-page scopes via an
     *    injectable `EvaluationQueueDispatcher` (`@forge/events` v2 in production,
     *    in-memory queue in Node service tests).
     * 3. Concurrency lock (`acquireControlLock`) so double-clicks on Run return
     *    the active job instead of spawning duplicate evaluations.
     * 4. Mid-run cancellation (`cancelEvaluation`) that aborts before the next
     *    page, cleans up partial evidence chunks, releases the lock, and never
     *    overwrites the previous good evaluation.
     * 5. Safe failure & cursor-based resume (`resumeEvaluation`): transient page
     *    failures preserve the previous good evaluation and keep the saved cursor
     *    so the run can resume without re-fetching earlier pages; blocking errors
     *    (401/403) fail closed with a `blocked` state so stale results are never
     *    shown as current.
     * 6. Cross-system Jira key resolution for `change` evidence (C2 rules R09/R14),
     *    automatic stale-marker clearing, recheck diffing, and audit events.
     */

    import { createHash } from 'node:crypto';
    import {
    diffEvaluations,
    evaluateControl,
    validateControl,
    } from '../domain/evaluator';
    import { collectTargetKinds } from '../domain/population';
    import type {
    ChangeEvidence,
    CollectionError,
    CollectionReport,
    Control,
    EvalContext,
    EvaluationDiff,
    EvaluationResult,
    Evidence,
    JiraIssueEvidence,
    SourceCollectionStats,
    } from '../domain/types';
    import {
    buildJqlFromJiraScope,
    collectJiraPage,
    resolveJiraIssuesByKeys,
    } from '../adapters/jira';
    import { normalizeAdapterError } from '../adapters/errors';
    import type { JiraClient } from '../integrations/jiraClient';
    import type {
    ControlTraceRepositories,
    JobRecord,
    } from '../storage/repo';
    import {
    AuditService,
    ServiceNotFoundError,
    type ClockFn,
    } from './core';

    // ============================================================================
    // 1. Queue Dispatcher & Optional Source Collector Contracts
    // ============================================================================

    export interface EvaluationChunkQueuePayload {
    kind: 'evaluation_chunk';
    siteId: string;
    jobId: string;
    controlId: string;
    }

    export interface EvaluationQueueDispatcher {
    enqueueEvaluationChunk(payload: EvaluationChunkQueuePayload): Promise<void>;
    }

    export interface ConfluenceCollectionOutput {
    evidence: Evidence[];
    stats: SourceCollectionStats;
    errors: CollectionError[];
    truncated: boolean;
    }

    /**
     * Optional Confluence page collector hook (wired to the live Confluence adapter
     * in WP11 / WP18 for policy-freshness controls like C3).
     */
    export type ConfluenceCollectorFn = (
    control: Control,
    capturedAt: string
    ) => Promise<ConfluenceCollectionOutput>;

    // ============================================================================
    // 2. Service Configuration & Result Types
    // ============================================================================

    export interface EvaluationServiceOptions {
    repos: ControlTraceRepositories;
    audit: AuditService;
    jiraClient?: JiraClient;
    queue?: EvaluationQueueDispatcher;
    confluenceCollector?: ConfluenceCollectorFn;
    siteBaseUrl?: string;
    /** Default Jira search page size (1..100, default 50). */
    pageSize?: number;
    /** Maximum pages collected in a single evaluation job (default 20 -> up to 2,000 issues). */
    maxPagesPerJob?: number;
    /** Concurrency lock TTL in milliseconds (default 5 minutes). */
    lockTtlMs?: number;
    now?: ClockFn;
    }

    export interface StartEvaluationParams {
    controlId: string;
    actor: string;
    /** Optional display name for F04 permission note ("Evaluated as <name>..."). */
    actorDisplayName?: string;
    /** Extra Jira fields to request beyond the default minimal set. */
    extraJiraFields?: readonly string[];
    /** Override Jira page size for this run (useful in tests). */
    pageSize?: number;
    /** When true, always enqueue page 1 onto the async queue instead of running synchronously. */
    forceAsync?: boolean;
    }

    export interface StartEvaluationResult {
    mode: 'sync' | 'async';
    /** True when a concurrent run was already active for this control. */
    reusedActiveJob: boolean;
    job: JobRecord;
    evaluation?: EvaluationResult;
    diff?: EvaluationDiff;
    }

    export interface ProcessChunkResult {
    action: 'continued' | 'completed' | 'failed' | 'cancelled' | 'noop';
    job: JobRecord | null;
    evaluation?: EvaluationResult;
    diff?: EvaluationDiff;
    }

    const defaultClock: ClockFn = () => new Date().toISOString();

    function isBlockingError(err: CollectionError): boolean {
    return (
        err.kind === 'permission_denied' ||
        err.kind === 'authentication_failed' ||
        err.kind === 'invalid_control'
    );
    }

    function buildDeterministicId(prefix: string, seed: string): string {
    const hash = createHash('sha1').update(seed, 'utf8').digest('hex').slice(0, 12);
    return `${prefix}_${hash}`;
    }

    function buildPermissionNote(actorLabel: string): string {
    return `Evaluated as ${actorLabel}. Issues you cannot view are not included.`;
    }

    function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(value)));
    }

    function containsRuleType(node: Control['rules'], ruleType: string): boolean {
    if ('op' in node) {
        return node.children.some((child) => containsRuleType(child, ruleType));
    }
    return node.type === ruleType;
    }

    // ============================================================================
    // 3. EvaluationService Implementation
    // ============================================================================

    export class EvaluationService {
    private readonly repos: ControlTraceRepositories;
    private readonly audit: AuditService;
    private readonly jiraClient?: JiraClient;
    private readonly queue?: EvaluationQueueDispatcher;
    private readonly confluenceCollector?: ConfluenceCollectorFn;
    private readonly siteBaseUrl?: string;
    private readonly defaultPageSize: number;
    private readonly maxPagesPerJob: number;
    private readonly lockTtlMs: number;
    private readonly now: ClockFn;
    private idCounter = 0;

    constructor(options: EvaluationServiceOptions) {
        this.repos = options.repos;
        this.audit = options.audit;
        this.jiraClient = options.jiraClient;
        this.queue = options.queue;
        this.confluenceCollector = options.confluenceCollector;
        this.siteBaseUrl = options.siteBaseUrl;
        this.defaultPageSize = clampInt(options.pageSize, 50, 1, 100);
        this.maxPagesPerJob = clampInt(options.maxPagesPerJob, 20, 1, 100);
        this.lockTtlMs = clampInt(options.lockTtlMs, 5 * 60 * 1000, 5_000, 30 * 60 * 1000);
        this.now = options.now ?? defaultClock;
    }

    private nextUniqueIds(controlId: string, nowIso: string): {
        jobId: string;
        evaluationId: string;
    } {
        this.idCounter += 1;
        const entropy = `${this.repos.siteId}|${controlId}|${nowIso}|${this.idCounter}`;
        return {
        jobId: buildDeterministicId('job', `j:${entropy}`),
        evaluationId: buildDeterministicId('eval', `e:${entropy}`),
        };
    }

    /**
     * Read the latest status and progress of an evaluation job for UI polling.
     */
    public async getJobStatus(jobId: string): Promise<JobRecord | null> {
        return this.repos.jobs.get(jobId);
    }

    /**
     * Request cancellation of an in-flight async evaluation job (F04).
     * Partial chunks will be cleaned up before the next page executes.
     */
    public async cancelEvaluation(
        jobId: string,
        actor: string
    ): Promise<JobRecord> {
        const existing = await this.repos.jobs.get(jobId);
        if (!existing) {
        throw new ServiceNotFoundError(`Evaluation job "${jobId}" not found.`);
        }

        if (
        existing.status === 'completed' ||
        existing.status === 'failed' ||
        existing.status === 'cancelled'
        ) {
        return existing;
        }

        const updated = await this.repos.jobs.requestCancel(jobId, this.now());
        await this.audit.record({
        actor,
        type: 'evaluation_cancel_requested',
        controlId: existing.controlId,
        evaluationId: existing.evaluationId,
        target: jobId,
        before: { status: existing.status, pagesRead: existing.pagesRead },
        after: { status: updated?.status, cancelRequested: true },
        });

        return updated ?? existing;
    }

    /**
     * Resume a failed or paused chunked evaluation job from its saved cursor
     * without discarding pages already collected.
     */
    public async resumeEvaluation(
        jobId: string,
        actor: string
    ): Promise<StartEvaluationResult> {
        const existing = await this.repos.jobs.get(jobId);
        if (!existing) {
        throw new ServiceNotFoundError(`Evaluation job "${jobId}" not found.`);
        }
        if (!existing.controlId || !existing.evaluationId) {
        throw new Error(`Job "${jobId}" is missing controlId or evaluationId and cannot be resumed.`);
        }
        if (existing.status === 'completed' || existing.status === 'cancelled') {
        throw new Error(`Job "${jobId}" is already "${existing.status}" and cannot be resumed.`);
        }

        const nowIso = this.now();
        const lock = await this.repos.jobs.acquireControlLock(
        existing.controlId,
        existing.jobId,
        nowIso,
        this.lockTtlMs
        );
        if (!lock.acquired) {
        const activeJob = await this.repos.jobs.get(lock.activeLock.jobId);
        if (activeJob && (activeJob.status === 'queued' || activeJob.status === 'running')) {
            return {
            mode: 'async',
            reusedActiveJob: true,
            job: activeJob,
            };
        }
        }

        const resumedJob: JobRecord = {
        ...existing,
        status: 'running',
        cancelRequested: false,
        error: undefined,
        completedAt: undefined,
        updatedAt: nowIso,
        };
        await this.repos.jobs.save(resumedJob);

        await this.audit.record({
        actor,
        type: 'evaluation_resumed',
        controlId: existing.controlId,
        evaluationId: existing.evaluationId,
        target: existing.jobId,
        after: {
            cursor: existing.cursor,
            pagesRead: existing.pagesRead,
            recordsCollected: existing.recordsCollected,
        },
        at: nowIso,
        });

        if (this.queue) {
        await this.queue.enqueueEvaluationChunk({
            kind: 'evaluation_chunk',
            siteId: this.repos.siteId,
            jobId: resumedJob.jobId,
            controlId: existing.controlId,
        });
        return {
            mode: 'async',
            reusedActiveJob: false,
            job: resumedJob,
        };
        }

        // No async queue configured: run remaining chunks inline until terminal.
        let step = await this.processEvaluationChunk(resumedJob.jobId);
        while (step.action === 'continued') {
        step = await this.processEvaluationChunk(resumedJob.jobId);
        }

        return {
        mode: 'sync',
        reusedActiveJob: false,
        job: step.job ?? resumedJob,
        evaluation: step.evaluation,
        diff: step.diff,
        };
    }

    /**
     * Start evaluating a Control.
     *
     * - Deduplicates rapid double-clicks via `acquireControlLock`.
     * - Small scopes (1 Jira page or Ledger-only scopes) run synchronously and
     *   return the completed `EvaluationResult` and `EvaluationDiff` immediately.
     * - Multi-page Jira scopes persist page 1 as a chunk and enqueue the next
     *   chunk on the async queue so the UI can poll progress and cancel safely.
     */
    public async startEvaluation(
        params: StartEvaluationParams
    ): Promise<StartEvaluationResult> {
        const control = await this.repos.controls.get(params.controlId);
        if (!control) {
        throw new ServiceNotFoundError(`Control "${params.controlId}" not found.`);
        }

        const nowIso = this.now();
        const actorLabel = params.actorDisplayName?.trim() || params.actor;
        const { jobId, evaluationId } = this.nextUniqueIds(control.id, nowIso);

        // Prevent duplicate concurrent evaluations on double-click (F04)
        const lockAttempt = await this.repos.jobs.acquireControlLock(
        control.id,
        jobId,
        nowIso,
        this.lockTtlMs
        );
        if (!lockAttempt.acquired) {
        const existingJob = await this.repos.jobs.get(lockAttempt.activeLock.jobId);
        if (
            existingJob &&
            (existingJob.status === 'queued' || existingJob.status === 'running')
        ) {
            return {
            mode: 'async',
            reusedActiveJob: true,
            job: existingJob,
            };
        }
        // Lock pointed to a finished/missing job — override safely.
        await this.repos.jobs.releaseControlLock(control.id, lockAttempt.activeLock.jobId);
        await this.repos.jobs.acquireControlLock(control.id, jobId, nowIso, this.lockTtlMs);
        }

        const job: JobRecord = {
        jobId,
        kind: 'evaluation',
        status: 'running',
        actor: actorLabel,
        controlId: control.id,
        evaluationId,
        pagesRead: 0,
        recordsCollected: 0,
        truncated: false,
        cancelRequested: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        };
        await this.repos.jobs.save(job);

        await this.audit.record({
        actor: params.actor,
        type: 'evaluation_started',
        controlId: control.id,
        evaluationId,
        target: jobId,
        after: { controlVersion: control.version, mode: params.forceAsync ? 'async' : 'auto' },
        at: nowIso,
        });

        // Fail closed immediately on invalid control structure
        const validationErrors = validateControl(control);
        if (validationErrors.length > 0) {
        const blockingErrors: CollectionError[] = validationErrors.map((msg) => ({
            system: 'user',
            kind: 'invalid_control',
            message: msg,
            required: true,
        }));
        return this.finalizeBlockingFailure(control, job, blockingErrors);
        }

        const targetKinds = collectTargetKinds(control.rules);
        const needsJiraPrimaryScan =
        targetKinds.includes('jira_issue') && Boolean(control.scope.jira);

        // Explicit async start (when queue is available and caller requested async)
        if (needsJiraPrimaryScan && params.forceAsync && this.queue) {
        const queuedJob: JobRecord = {
            ...job,
            status: 'queued',
            updatedAt: this.now(),
        };
        await this.repos.jobs.save(queuedJob);
        await this.queue.enqueueEvaluationChunk({
            kind: 'evaluation_chunk',
            siteId: this.repos.siteId,
            jobId: queuedJob.jobId,
            controlId: control.id,
        });
        return {
            mode: 'async',
            reusedActiveJob: false,
            job: queuedJob,
        };
        }

        // Non-Jira primary scopes (e.g., C2 Ledger changes + cross-system Jira lookup,
        // or C3 Confluence pages) execute directly on the synchronous fast path.
        if (!needsJiraPrimaryScan) {
        return this.finalizeEvaluationSync(control, job, [], 0, false);
        }

        // Jira primary scope: fetch page 1 immediately to decide fast-path vs async chunking.
        if (!this.jiraClient) {
        return this.finalizeTransientFailure(
            control,
            job,
            'Jira client is not configured for live Jira evidence collection.'
        );
        }

        let jql: string;
        try {
        jql = buildJqlFromJiraScope(control.scope.jira!);
        } catch (caught) {
        const err = normalizeAdapterError(caught, 'jira', 'buildJqlFromJiraScope');
        return this.finalizeTransientFailure(control, job, err.message);
        }

        const pageSize = clampInt(params.pageSize, this.defaultPageSize, 1, 100);
        const maxRecords = Math.max(1, Math.floor(control.scope.maxRecords || 200));
        const requestSize = Math.min(pageSize, Math.min(100, maxRecords + 1));

        const firstPage = await collectJiraPage(this.jiraClient, {
        jql,
        pageSize: requestSize,
        extraFields: params.extraJiraFields,
        capturedAt: nowIso,
        siteBaseUrl: this.siteBaseUrl,
        });

        if (firstPage.error) {
        if (isBlockingError(firstPage.error)) {
            return this.finalizeBlockingFailure(control, job, [firstPage.error]);
        }
        return this.finalizeTransientFailure(control, job, firstPage.error.message);
        }

        let pageRecords = firstPage.evidence;
        let truncated = false;
        if (pageRecords.length > maxRecords) {
        pageRecords = pageRecords.slice(0, maxRecords);
        truncated = true;
        }

        const hasMorePages = !firstPage.isLast && Boolean(firstPage.nextPageToken);
        if (!truncated && hasMorePages && pageRecords.length >= maxRecords) {
        truncated = true;
        }

        // Synchronous fast path: single page completed (or already hit maxRecords cap)
        if (!hasMorePages || truncated || !this.queue) {
        // If no queue is wired in tests/dev and more pages remain, iterate inline
        // up to maxRecords/maxPages so callers still get a complete evaluation.
        if (hasMorePages && !truncated && !this.queue) {
            await this.repos.evaluations.appendEvidenceChunk(
            evaluationId,
            pageRecords,
            this.now()
            );
            const progressingJob: JobRecord = {
            ...job,
            pagesRead: 1,
            recordsCollected: pageRecords.length,
            cursor: firstPage.nextPageToken,
            truncated: false,
            updatedAt: this.now(),
            };
            await this.repos.jobs.save(progressingJob);

            let step = await this.processEvaluationChunk(progressingJob.jobId, {
            extraJiraFields: params.extraJiraFields,
            pageSize,
            });
            while (step.action === 'continued') {
            step = await this.processEvaluationChunk(progressingJob.jobId, {
                extraJiraFields: params.extraJiraFields,
                pageSize,
            });
            }
            return {
            mode: 'sync',
            reusedActiveJob: false,
            job: step.job ?? progressingJob,
            evaluation: step.evaluation,
            diff: step.diff,
            };
        }

        const updatedJob: JobRecord = {
            ...job,
            pagesRead: 1,
            recordsCollected: pageRecords.length,
            truncated,
            updatedAt: this.now(),
        };
        return this.finalizeEvaluationSync(control, updatedJob, pageRecords, 1, truncated);
        }

        // Multi-page scope -> persist page 1 chunk and hand off to async queue consumer!
        await this.repos.evaluations.appendEvidenceChunk(
        evaluationId,
        pageRecords,
        this.now()
        );

        const asyncJob: JobRecord = {
        ...job,
        status: 'running',
        pagesRead: 1,
        recordsCollected: pageRecords.length,
        cursor: firstPage.nextPageToken,
        truncated: false,
        updatedAt: this.now(),
        };
        await this.repos.jobs.save(asyncJob);

        await this.queue.enqueueEvaluationChunk({
        kind: 'evaluation_chunk',
        siteId: this.repos.siteId,
        jobId: asyncJob.jobId,
        controlId: control.id,
        });

        return {
        mode: 'async',
        reusedActiveJob: false,
        job: asyncJob,
        };
    }

    /**
     * Process a single chunk event for an async evaluation job.
     * Called by the Forge `@forge/events` v2 consumer (`src/queue/consumer.ts`)
     * or driven step-by-step in Node service tests.
     */
    public async processEvaluationChunk(
        jobId: string,
        options: {
        extraJiraFields?: readonly string[];
        pageSize?: number;
        } = {}
    ): Promise<ProcessChunkResult> {
        const job = await this.repos.jobs.get(jobId);
        if (!job) {
        return { action: 'noop', job: null };
        }
        if (
        job.status === 'completed' ||
        job.status === 'failed' ||
        job.status === 'cancelled'
        ) {
        return { action: 'noop', job };
        }
        if (!job.controlId || !job.evaluationId) {
        return { action: 'noop', job };
        }

        // Check cancellation flag BEFORE issuing any external API call (F04)
        if (job.cancelRequested) {
        return this.handleCancellation(job);
        }

        const control = await this.repos.controls.get(job.controlId);
        if (!control) {
        const failedJob = await this.failJobKeepingPreviousEval(
            job,
            `Control "${job.controlId}" was deleted while evaluation was running.`
        );
        return { action: 'failed', job: failedJob };
        }

        if (!control.scope.jira) {
        const finalized = await this.finalizeFromStoredChunks(control, job);
        return {
            action: 'completed',
            job: finalized.job,
            evaluation: finalized.evaluation,
            diff: finalized.diff,
        };
        }

        if (!this.jiraClient) {
        const failedJob = await this.failJobKeepingPreviousEval(
            job,
            'Jira client is unavailable in chunk worker.'
        );
        return { action: 'failed', job: failedJob };
        }

        let jql: string;
        try {
        jql = buildJqlFromJiraScope(control.scope.jira);
        } catch (caught) {
        const err = normalizeAdapterError(caught, 'jira', 'buildJqlFromJiraScope');
        const failedJob = await this.failJobKeepingPreviousEval(job, err.message);
        return { action: 'failed', job: failedJob };
        }

        const maxRecords = Math.max(1, Math.floor(control.scope.maxRecords || 200));
        const remaining = maxRecords - job.recordsCollected;

        // If previous chunks already reached the record cap, finalize with truncation.
        if (remaining <= 0) {
        const capJob: JobRecord = {
            ...job,
            truncated: true,
            updatedAt: this.now(),
        };
        const finalized = await this.finalizeFromStoredChunks(control, capJob);
        return {
            action: 'completed',
            job: finalized.job,
            evaluation: finalized.evaluation,
            diff: finalized.diff,
        };
        }

        const pageSize = clampInt(options.pageSize, this.defaultPageSize, 1, 100);
        const requestSize = Math.min(pageSize, Math.min(100, remaining + 1));

        const page = await collectJiraPage(this.jiraClient, {
        jql,
        pageSize: requestSize,
        nextPageToken: job.cursor,
        extraFields: options.extraJiraFields,
        capturedAt: this.now(),
        siteBaseUrl: this.siteBaseUrl,
        });

        // Re-check cancellation after network call so a mid-fetch cancel never persists
        const latestJobState = await this.repos.jobs.get(job.jobId);
        if (latestJobState?.cancelRequested) {
        return this.handleCancellation(latestJobState);
        }

        if (page.error) {
        if (isBlockingError(page.error)) {
            const blockedOut = await this.finalizeBlockingFailure(control, job, [page.error]);
            return {
            action: 'failed',
            job: blockedOut.job,
            evaluation: blockedOut.evaluation,
            diff: blockedOut.diff,
            };
        }
        // Transient/search error: keep saved cursor and chunks so resumeEvaluation()
        // can continue, and preserve the previous good evaluation completely untouched.
        const failedJob = await this.failJobKeepingPreviousEval(job, page.error.message);
        return { action: 'failed', job: failedJob };
        }

        let recordsToAppend = page.evidence;
        let truncated = job.truncated;

        if (recordsToAppend.length > remaining) {
        recordsToAppend = recordsToAppend.slice(0, remaining);
        truncated = true;
        }

        if (recordsToAppend.length > 0) {
        await this.repos.evaluations.appendEvidenceChunk(
            job.evaluationId,
            recordsToAppend,
            this.now()
        );
        }

        const nextPagesRead = job.pagesRead + 1;
        const nextCollected = job.recordsCollected + recordsToAppend.length;
        const hasMorePages = !page.isLast && Boolean(page.nextPageToken);

        if (
        !truncated &&
        hasMorePages &&
        (nextCollected >= maxRecords || nextPagesRead >= this.maxPagesPerJob)
        ) {
        truncated = true;
        }

        const progressedJob: JobRecord = {
        ...job,
        status: 'running',
        pagesRead: nextPagesRead,
        recordsCollected: nextCollected,
        cursor: hasMorePages ? page.nextPageToken : undefined,
        truncated,
        updatedAt: this.now(),
        };

        // More pages to collect and under caps -> save progress and enqueue next event
        if (hasMorePages && !truncated) {
        await this.repos.jobs.save(progressedJob);
        if (this.queue) {
            await this.queue.enqueueEvaluationChunk({
            kind: 'evaluation_chunk',
            siteId: this.repos.siteId,
            jobId: progressedJob.jobId,
            controlId: control.id,
            });
        }
        return {
            action: 'continued',
            job: progressedJob,
        };
        }

        // Final page reached (or cap hit) -> run pure domain evaluator & persist
        const finalized = await this.finalizeFromStoredChunks(control, progressedJob);
        return {
        action: 'completed',
        job: finalized.job,
        evaluation: finalized.evaluation,
        diff: finalized.diff,
        };
    }

    // ==========================================================================
    // 4. Internal Finalization, Cancellation & Failure Helpers
    // ==========================================================================

    private async handleCancellation(job: JobRecord): Promise<ProcessChunkResult> {
        const nowIso = this.now();
        if (job.evaluationId) {
        await this.repos.evaluations.deleteEvidence(job.evaluationId);
        }

        const cancelledJob: JobRecord = {
        ...job,
        status: 'cancelled',
        cancelRequested: true,
        updatedAt: nowIso,
        completedAt: nowIso,
        };
        await this.repos.jobs.save(cancelledJob);

        if (job.controlId) {
        await this.repos.jobs.releaseControlLock(job.controlId, job.jobId);
        }

        await this.audit.record({
        actor: job.actor,
        type: 'evaluation_cancelled',
        controlId: job.controlId,
        evaluationId: job.evaluationId,
        target: job.jobId,
        after: {
            pagesRead: job.pagesRead,
            recordsCollected: job.recordsCollected,
        },
        at: nowIso,
        });

        return { action: 'cancelled', job: cancelledJob };
    }

    private async failJobKeepingPreviousEval(
        job: JobRecord,
        errorMessage: string
    ): Promise<JobRecord> {
        const nowIso = this.now();
        const failedJob: JobRecord = {
        ...job,
        status: 'failed',
        error: errorMessage,
        updatedAt: nowIso,
        completedAt: nowIso,
        };
        await this.repos.jobs.save(failedJob);

        if (job.controlId) {
        await this.repos.jobs.releaseControlLock(job.controlId, job.jobId);
        }

        await this.audit.record({
        actor: job.actor,
        type: 'evaluation_failed',
        controlId: job.controlId,
        evaluationId: job.evaluationId,
        target: job.jobId,
        after: {
            error: errorMessage,
            pagesRead: job.pagesRead,
            recordsCollected: job.recordsCollected,
            resumableCursor: Boolean(job.cursor),
        },
        at: nowIso,
        });

        return failedJob;
    }

    private async finalizeTransientFailure(
        control: Control,
        job: JobRecord,
        errorMessage: string
    ): Promise<StartEvaluationResult> {
        const failedJob = await this.failJobKeepingPreviousEval(job, errorMessage);
        return {
        mode: 'sync',
        reusedActiveJob: false,
        job: failedJob,
        };
    }

    private async finalizeBlockingFailure(
        control: Control,
        job: JobRecord,
        errors: CollectionError[]
    ): Promise<StartEvaluationResult> {
        const nowIso = this.now();
        const evalId = job.evaluationId ?? buildDeterministicId('eval', `${control.id}|${nowIso}`);
        const previous = await this.repos.evaluations.getLatest(control.id);

        // Clean up any partial chunks collected before the blocking error
        await this.repos.evaluations.deleteEvidence(evalId);

        const ctx: EvalContext = {
        now: nowIso,
        evaluatedBy: job.actor,
        evaluationId: evalId,
        collection: {
            sources: [],
            errors,
            truncated: false,
            permissionNote: buildPermissionNote(job.actor),
        },
        triage: {},
        exceptions: [],
        };

        const blockedResult = evaluateControl(control, [], ctx);
        await this.repos.evaluations.saveEvaluation(blockedResult, []);
        await this.repos.jobs.clearStaleMarker(control.id);

        const diff = previous ? diffEvaluations(previous, blockedResult) : undefined;
        const errorMessage = errors.map((e) => e.message).join('; ');

        const failedJob: JobRecord = {
        ...job,
        status: 'failed',
        error: errorMessage,
        updatedAt: nowIso,
        completedAt: nowIso,
        };
        await this.repos.jobs.save(failedJob);
        await this.repos.jobs.releaseControlLock(control.id, job.jobId);

        await this.audit.record({
        actor: job.actor,
        type: 'source_unavailable',
        controlId: control.id,
        evaluationId: blockedResult.id,
        target: job.jobId,
        after: { state: blockedResult.state, errors },
        at: nowIso,
        });

        return {
        mode: 'sync',
        reusedActiveJob: false,
        job: failedJob,
        evaluation: blockedResult,
        diff,
        };
    }

    private async finalizeFromStoredChunks(
        control: Control,
        job: JobRecord
    ): Promise<{
        job: JobRecord;
        evaluation: EvaluationResult;
        diff?: EvaluationDiff;
    }> {
        const chunkedJiraEvidence = job.evaluationId
        ? await this.repos.evaluations.getEvidence(job.evaluationId)
        : [];

        const out = await this.finalizeEvaluationSync(
        control,
        job,
        chunkedJiraEvidence,
        job.pagesRead,
        job.truncated
        );

        if (!out.evaluation) {
        throw new Error(`Evaluation "${job.evaluationId}" failed to produce a result.`);
        }
        return {
        job: out.job,
        evaluation: out.evaluation,
        diff: out.diff,
        };
    }

    /**
     * Gather any supplementary evidence (Ledger records, cross-system Jira keys,
     * optional Confluence pages), invoke the pure domain evaluator, persist the
     * result and evidence chunks, diff against the prior evaluation, and record
     * an audit event.
     */
    private async finalizeEvaluationSync(
        control: Control,
        job: JobRecord,
        jiraPrimaryEvidence: readonly Evidence[],
        jiraPagesRead: number,
        jiraTruncated: boolean
    ): Promise<StartEvaluationResult> {
        const nowIso = this.now();
        const evalId = job.evaluationId ?? buildDeterministicId('eval', `${control.id}|${nowIso}`);
        const targetKinds = collectTargetKinds(control.rules);

        const allEvidence: Evidence[] = [...jiraPrimaryEvidence];
        const sources: SourceCollectionStats[] = [];
        const errors: CollectionError[] = [];
        let truncated = jiraTruncated;
        let resolvedJiraIndex: Record<string, JiraIssueEvidence> | undefined;
        let jiraLookupFailed = false;

        if (jiraPrimaryEvidence.length > 0 || jiraPagesRead > 0) {
        sources.push({
            system: 'jira',
            mode: 'live',
            matched: jiraTruncated
            ? jiraPrimaryEvidence.length + 1
            : jiraPrimaryEvidence.length,
            collected: jiraPrimaryEvidence.length,
            pagesRead: jiraPagesRead,
            truncated: jiraTruncated,
            capturedAt: nowIso,
        });
        }

        // For R08 (`linked_item_timing`), Jira Cloud's `issuelinks` payload omits
        // linked issues' `created` timestamps. Resolve missing linked keys into
        // `resolvedJiraIndex` without inflating the evaluated population.
        if (
        this.jiraClient &&
        jiraPrimaryEvidence.length > 0 &&
        containsRuleType(control.rules, 'linked_item_timing')
        ) {
        const presentKeys = new Set<string>();
        const missingLinkedKeys = new Set<string>();
        for (const rec of jiraPrimaryEvidence) {
            if (rec.kind === 'jira_issue') {
            presentKeys.add(rec.key.toUpperCase());
            }
        }
        for (const rec of jiraPrimaryEvidence) {
            if (rec.kind === 'jira_issue') {
            for (const link of rec.links) {
                const key = link.key.toUpperCase();
                if (!link.createdAt && !presentKeys.has(key)) {
                missingLinkedKeys.add(key);
                }
            }
            }
        }
        if (missingLinkedKeys.size > 0) {
            const lookup = await resolveJiraIssuesByKeys(
            this.jiraClient,
            Array.from(missingLinkedKeys),
            {
                capturedAt: nowIso,
                siteBaseUrl: this.siteBaseUrl,
            }
            );
            resolvedJiraIndex = {
            ...(resolvedJiraIndex ?? {}),
            ...lookup.resolvedJiraIndex,
            };
        }
        }

        // Load user-owned Evidence Ledger records when the control targets `change` or `ledger`
        const needsLedger =
        targetKinds.includes('change') ||
        targetKinds.includes('ledger') ||
        Boolean(control.scope.ledger);

        if (needsLedger) {
        const ledgerRecords = await this.repos.ledger.listAll();
        allEvidence.push(...ledgerRecords);

        if (ledgerRecords.length > 0) {
            const latestCaptured = ledgerRecords.reduce(
            (max, rec) =>
                rec.provenance.capturedAt > max ? rec.provenance.capturedAt : max,
            ledgerRecords[0]?.provenance.capturedAt ?? nowIso
            );
            sources.push({
            system: 'ledger',
            mode: ledgerRecords.some((r) => r.provenance.mode === 'manual')
                ? 'manual'
                : 'imported',
            matched: ledgerRecords.length,
            collected: ledgerRecords.length,
            pagesRead: 1,
            truncated: false,
            capturedAt: latestCaptured,
            });
        }

        // Cross-system Jira key resolution for `change` records (C2 rules R09 & R14)
        const changeKeys = new Set<string>();
        for (const rec of ledgerRecords) {
            if (rec.kind === 'change') {
            for (const key of (rec as ChangeEvidence).linkedJiraKeys) {
                if (key.trim()) changeKeys.add(key.trim().toUpperCase());
            }
            }
        }

        if (changeKeys.size > 0 && this.jiraClient) {
            const lookup = await resolveJiraIssuesByKeys(
            this.jiraClient,
            Array.from(changeKeys),
            {
                capturedAt: nowIso,
                siteBaseUrl: this.siteBaseUrl,
            }
            );
            resolvedJiraIndex = lookup.resolvedJiraIndex;
            jiraLookupFailed = lookup.jiraLookupFailed;
            if (lookup.errors.length > 0) {
            errors.push(...lookup.errors);
            }
            if (lookup.evidence.length > 0) {
            allEvidence.push(...lookup.evidence);
            if (!sources.some((s) => s.system === 'jira')) {
                sources.push({
                system: 'jira',
                mode: 'live',
                matched: lookup.evidence.length,
                collected: lookup.evidence.length,
                pagesRead: 1,
                truncated: false,
                capturedAt: nowIso,
                });
            }
            }
        }
        }

        // Optional Confluence page evidence (for C3 policy ownership/freshness controls)
        if (targetKinds.includes('confluence_page') && this.confluenceCollector) {
        const confOut = await this.confluenceCollector(control, nowIso);
        allEvidence.push(...confOut.evidence);
        sources.push(confOut.stats);
        errors.push(...confOut.errors);
        if (confOut.truncated) truncated = true;
        }

        const [triage, exceptions, previous] = await Promise.all([
        this.repos.triage.listMap(control.id),
        this.repos.exceptions.list(control.id),
        this.repos.evaluations.getLatest(control.id),
        ]);

        const collection: CollectionReport = {
        sources,
        errors,
        truncated,
        permissionNote: buildPermissionNote(job.actor),
        resolvedJiraIndex,
        jiraLookupFailed,
        };

        const ctx: EvalContext = {
        now: nowIso,
        evaluatedBy: job.actor,
        evaluationId: evalId,
        collection,
        triage,
        exceptions,
        };

        const evaluation = evaluateControl(control, allEvidence, ctx);
        await this.repos.evaluations.saveEvaluation(evaluation, allEvidence);
        await this.repos.jobs.clearStaleMarker(control.id);

        const diff = previous ? diffEvaluations(previous, evaluation) : undefined;

        const completedJob: JobRecord = {
        ...job,
        status: 'completed',
        evaluationId: evaluation.id,
        pagesRead: Math.max(job.pagesRead, jiraPagesRead),
        recordsCollected: allEvidence.length,
        truncated: evaluation.scopeSummary.truncated,
        cursor: undefined,
        updatedAt: nowIso,
        completedAt: nowIso,
        };
        await this.repos.jobs.save(completedJob);
        await this.repos.jobs.releaseControlLock(control.id, job.jobId);

        await this.audit.record({
        actor: job.actor,
        type: previous ? 'recheck_completed' : 'evaluation_completed',
        controlId: control.id,
        evaluationId: evaluation.id,
        target: job.jobId,
        before: previous
            ? {
                evaluationId: previous.id,
                state: previous.state,
                confidence: previous.confidence,
                counts: previous.counts,
            }
            : undefined,
        after: {
            evaluationId: evaluation.id,
            state: evaluation.state,
            confidence: evaluation.confidence,
            priority: evaluation.priority,
            counts: evaluation.counts,
            truncated: evaluation.scopeSummary.truncated,
        },
        at: nowIso,
        });

        return {
        mode: 'sync',
        reusedActiveJob: false,
        job: completedJob,
        evaluation,
        diff,
        };
    }
    }