/**
 * ControlTrace v3 — Typed Storage Repositories (WP05B)
 *
 * Implements Sections 7.6, 8.4, and 15.2 (WP05) strictly on top of `KvStore`
 * (`get` / `set` / `delete` only — never eventually consistent `query()`):
 * 1. `ControlRepository`: versioned controls with immutable version snapshots.
 * 2. `EvaluationRepository`: result storage without inline raw evidence,
 *    byte-bounded chunked evidence storage (safe under Forge's 240 KiB cap),
 *    incremental chunk appends for async queue jobs, and 20-evaluation full
 *    retention (older evaluations compact to summary + finding keys).
 * 3. `LedgerRepository`: user-owned imported/manual evidence records.
 * 4. `TriageRepository`: stable-key triage decisions per control.
 * 5. `ExceptionRepository`: exception lifecycle records.
 * 6. `ActionRepository`: idempotent write records, two-step draft repair plans,
 *    and per-control Confluence evidence-page bindings for recheck appends.
 * 7. `AuditRepository`: monthly-partitioned (`YYYYMM`) append-only audit trail.
 * 8. `PackRepository`: declarative pack installation manifest tracking.
 * 9. `JobRepository`: async job state, cancellation flags, control run locks,
 *    and P1 stale-evidence markers.
 */

import type {
  ActionRecord,
  AuditEvent,
  CheckResult,
  Confidence,
  Control,
  ControlState,
  EvaluationResult,
  Evidence,
  ExceptionRecord,
  Finding,
  RecordRollup,
  Severity,
  TriageDecision,
} from '../domain/types.ts';
import type { StoredDraftPlan } from '../tools/contract.ts';
import {
  StorageError,
  StorageKeys,
  assertValidSiteId,
  toAuditYearMonth,
  type KvStore,
} from './keys.ts';

// ============================================================================
// 1. Repository Constants & Supplementary Record Types
// ============================================================================

/** Keep the newest 20 evaluations per control in full (Section 7.6). */
export const FULL_EVALUATION_RETENTION = 20;

/** Cap total evaluation index entries per control so index keys stay tiny. */
export const MAX_EVALUATION_INDEX_ENTRIES = 100;

/** Target maximum UTF-8 bytes per evidence chunk (well under 220 KiB guard). */
export const EVIDENCE_CHUNK_TARGET_BYTES = 120 * 1024;

export interface EvidenceChunkManifest {
  evalId: string;
  chunkCount: number;
  recordCount: number;
  updatedAt: string;
}

/**
 * Compacted evaluation record retained after the 20-full-evaluation window.
 * Preserves state, confidence, counts, and finding keys while freeing raw
 * checks and evidence chunks.
 */
export interface CompactedEvaluationRecord {
  compacted: true;
  id: string;
  controlId: string;
  controlVersion: number;
  evaluatedAt: string;
  evaluatedBy: string;
  state: ControlState;
  confidence: Confidence;
  priority: Severity;
  counts: EvaluationResult['counts'];
  findingKeys: string[];
}

export type StoredEvaluationRecord = EvaluationResult | CompactedEvaluationRecord;

interface EvaluationDetailChunkMeta {
  checksChunks: number;
  rollupsChunks: number;
  findingsChunks: number;
}

type PersistedEvaluationRecord =
  | (EvaluationResult & { _detailChunks?: EvaluationDetailChunkMeta })
  | CompactedEvaluationRecord;

export function isCompactedEvaluation(
  record: StoredEvaluationRecord
): record is CompactedEvaluationRecord {
  return 'compacted' in record && record.compacted === true;
}

export interface ConfluenceEvidencePageLink {
  controlId: string;
  pageId: string;
  spaceId: string;
  spaceKey: string;
  title: string;
  url: string;
  versionNumber: number;
  createdAt: string;
  updatedAt: string;
}

export interface PackManifestRecord {
  packId: string;
  packVersion: string;
  projectKey: string;
  confluenceSpaceId?: string;
  confluenceSpaceKey?: string;
  jiraIssueKeys: string[];
  confluencePageIds: string[];
  ledgerIds: string[];
  controlIds: string[];
  exceptionIds: string[];
  installedAt: string;
  installedBy: string;
  verified: boolean;
  verificationNotes?: string[];
}

export type JobKind = 'evaluation' | 'pack_install' | 'pack_reset';
export type JobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface JobStepStatus {
  id: string;
  label: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  detail?: string;
}

export interface JobRecord {
  jobId: string;
  kind: JobKind;
  status: JobStatus;
  actor: string;
  controlId?: string;
  packId?: string;
  evaluationId?: string;
  cursor?: string;
  pagesRead: number;
  recordsCollected: number;
  truncated: boolean;
  cancelRequested: boolean;
  steps?: JobStepStatus[];
  error?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface JobControlLock {
  controlId: string;
  jobId: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface StaleMarkerRecord {
  controlId: string;
  reason: string;
  triggeredByIssueKey?: string;
  markedAt: string;
}

export interface AuditQueryFilter {
  controlId?: string;
  type?: string;
  yyyymm?: string;
  limit?: number;
}

// ============================================================================
// 2. Shared Index & Chunking Helpers
// ============================================================================

function addUniqueFront(list: readonly string[], item: string, maxLen?: number): string[] {
  const next = [item, ...list.filter((existing) => existing !== item)];
  return typeof maxLen === 'number' ? next.slice(0, maxLen) : next;
}

function addUniqueSorted(list: readonly string[], item: string): string[] {
  if (list.includes(item)) return [...list].sort();
  return [...list, item].sort();
}

function removeItem(list: readonly string[], item: string): string[] {
  return list.filter((existing) => existing !== item);
}

/**
 * Partition any JSON-serializable array into byte-bounded chunks so every
 * KVS `set()` remains well below Forge's 240 KiB per-key limit.
 */
function splitArrayIntoChunks<T>(items: readonly T[]): T[][] {
  if (items.length === 0) return [];

  const chunks: T[][] = [];
  let currentChunk: T[] = [];
  let currentBytes = 2; // "[]"

  for (const item of items) {
    const serialized = JSON.stringify(item);
    const itemBytes = Buffer.byteLength(serialized, 'utf8') + 1; // + comma

    if (itemBytes > EVIDENCE_CHUNK_TARGET_BYTES && currentChunk.length === 0) {
      // Single item is large but still checked by KvStore's 220 KiB guard.
      chunks.push([item]);
      continue;
    }

    if (
      currentChunk.length > 0 &&
      currentBytes + itemBytes > EVIDENCE_CHUNK_TARGET_BYTES
    ) {
      chunks.push(currentChunk);
      currentChunk = [item];
      currentBytes = 2 + itemBytes;
    } else {
      currentChunk.push(item);
      currentBytes += itemBytes;
    }
  }

  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  return chunks;
}

/**
 * Partition normalized Evidence records into byte-bounded chunks so every
 * KVS `set()` remains well below Forge's 240 KiB per-key limit.
 */
function splitEvidenceIntoChunks(records: readonly Evidence[]): Evidence[][] {
  return splitArrayIntoChunks(records);
}

function toCompactedEvaluation(evalResult: EvaluationResult): CompactedEvaluationRecord {
  return {
    compacted: true,
    id: evalResult.id,
    controlId: evalResult.controlId,
    controlVersion: evalResult.controlVersion,
    evaluatedAt: evalResult.evaluatedAt,
    evaluatedBy: evalResult.evaluatedBy,
    state: evalResult.state,
    confidence: evalResult.confidence,
    priority: evalResult.priority,
    counts: evalResult.counts,
    findingKeys: evalResult.findings.map((f) => f.key),
  };
}

// ============================================================================
// 3. ControlRepository (Versioned Controls)
// ============================================================================

export class ControlRepository {
  private readonly store: KvStore;
  private readonly siteId: string;

  constructor(store: KvStore, siteId: string) {
    this.store = store;
    this.siteId = assertValidSiteId(siteId);
  }

  public async get(controlId: string): Promise<Control | null> {
    const found = await this.store.get<Control>(
      StorageKeys.control(this.siteId, controlId)
    );
    return found ?? null;
  }

  public async getVersion(
    controlId: string,
    version: number
  ): Promise<Control | null> {
    const found = await this.store.get<Control>(
      StorageKeys.controlVersion(this.siteId, controlId, version)
    );
    return found ?? null;
  }

  public async list(): Promise<Control[]> {
    const ids =
      (await this.store.get<string[]>(StorageKeys.controlIndex(this.siteId))) ?? [];
    const controls: Control[] = [];
    for (const id of ids) {
      const ctrl = await this.get(id);
      if (ctrl) controls.push(ctrl);
    }
    return controls;
  }

  public async save(control: Control): Promise<Control> {
    await this.store.set(StorageKeys.control(this.siteId, control.id), control);
    await this.store.set(
      StorageKeys.controlVersion(this.siteId, control.id, control.version),
      control
    );

    const existingIds =
      (await this.store.get<string[]>(StorageKeys.controlIndex(this.siteId))) ?? [];
    const nextIds = addUniqueSorted(existingIds, control.id);
    await this.store.set(StorageKeys.controlIndex(this.siteId), nextIds);
    return control;
  }

  public async delete(controlId: string): Promise<void> {
    const existing = await this.get(controlId);
    if (existing) {
      for (let v = 1; v <= existing.version; v += 1) {
        await this.store.delete(
          StorageKeys.controlVersion(this.siteId, controlId, v)
        );
      }
    }
    await this.store.delete(StorageKeys.control(this.siteId, controlId));

    const existingIds =
      (await this.store.get<string[]>(StorageKeys.controlIndex(this.siteId))) ?? [];
    await this.store.set(
      StorageKeys.controlIndex(this.siteId),
      removeItem(existingIds, controlId)
    );
  }
}

// ============================================================================
// 4. EvaluationRepository (Chunked Evidence & 20-Evaluation Retention)
// ============================================================================

export class EvaluationRepository {
  private readonly store: KvStore;
  private readonly siteId: string;

  constructor(store: KvStore, siteId: string) {
    this.store = store;
    this.siteId = assertValidSiteId(siteId);
  }

  public async listIds(controlId: string): Promise<string[]> {
    return (
      (await this.store.get<string[]>(
        StorageKeys.evaluationIndex(this.siteId, controlId)
      )) ?? []
    );
  }

  public async getStoredById(
    controlId: string,
    evalId: string
  ): Promise<StoredEvaluationRecord | null> {
    const found = await this.store.get<PersistedEvaluationRecord>(
      StorageKeys.evaluation(this.siteId, controlId, evalId)
    );
    if (!found) return null;
    if (isCompactedEvaluation(found)) return found;
    if (found._detailChunks) {
      const { _detailChunks: _ignored, ...envelope } = found;
      return envelope;
    }
    return found;
  }

  public async getById(
    controlId: string,
    evalId: string
  ): Promise<EvaluationResult | null> {
    const stored = await this.store.get<PersistedEvaluationRecord>(
      StorageKeys.evaluation(this.siteId, controlId, evalId)
    );
    if (!stored || isCompactedEvaluation(stored)) {
      return null;
    }

    if (!stored._detailChunks) {
      return stored;
    }

    const { _detailChunks, ...envelope } = stored;
    const [checks, recordRollups, findings] = await Promise.all([
      this.loadDetailChunks<CheckResult>(evalId, 'checks', _detailChunks.checksChunks),
      this.loadDetailChunks<RecordRollup>(evalId, 'rollups', _detailChunks.rollupsChunks),
      this.loadDetailChunks<Finding>(evalId, 'findings', _detailChunks.findingsChunks),
    ]);

    return {
      ...envelope,
      checks,
      recordRollups,
      findings,
    };
  }

  private async saveDetailChunks<T>(
    evalId: string,
    part: 'checks' | 'rollups' | 'findings',
    items: readonly T[]
  ): Promise<number> {
    const chunks = splitArrayIntoChunks(items);
    for (let idx = 0; idx < chunks.length; idx += 1) {
      const chunk = chunks[idx];
      if (!chunk) continue;
      await this.store.set(
        StorageKeys.evaluationDetailChunk(this.siteId, evalId, part, idx),
        chunk
      );
    }
    return chunks.length;
  }

  private async loadDetailChunks<T>(
    evalId: string,
    part: 'checks' | 'rollups' | 'findings',
    chunkCount: number
  ): Promise<T[]> {
    if (chunkCount <= 0) return [];
    const all: T[] = [];
    for (let idx = 0; idx < chunkCount; idx += 1) {
      const chunk = await this.store.get<T[]>(
        StorageKeys.evaluationDetailChunk(this.siteId, evalId, part, idx)
      );
      if (Array.isArray(chunk)) {
        all.push(...chunk);
      }
    }
    return all;
  }

  private async deleteDetailChunks(
    evalId: string,
    meta?: EvaluationDetailChunkMeta
  ): Promise<void> {
    if (!meta) return;
    for (let idx = 0; idx < meta.checksChunks; idx += 1) {
      await this.store.delete(
        StorageKeys.evaluationDetailChunk(this.siteId, evalId, 'checks', idx)
      );
    }
    for (let idx = 0; idx < meta.rollupsChunks; idx += 1) {
      await this.store.delete(
        StorageKeys.evaluationDetailChunk(this.siteId, evalId, 'rollups', idx)
      );
    }
    for (let idx = 0; idx < meta.findingsChunks; idx += 1) {
      await this.store.delete(
        StorageKeys.evaluationDetailChunk(this.siteId, evalId, 'findings', idx)
      );
    }
  }

  public async getLatest(controlId: string): Promise<EvaluationResult | null> {
    const ids = await this.listIds(controlId);
    for (const id of ids) {
      const found = await this.getById(controlId, id);
      if (found) return found;
    }
    return null;
  }

  public async getPrevious(
    controlId: string,
    beforeEvalId: string
  ): Promise<EvaluationResult | null> {
    const ids = await this.listIds(controlId);
    const idx = ids.indexOf(beforeEvalId);
    if (idx < 0) return null;
    for (let i = idx + 1; i < ids.length; i += 1) {
      const candidateId = ids[i];
      if (!candidateId) continue;
      const found = await this.getById(controlId, candidateId);
      if (found) return found;
    }
    return null;
  }

  public async listHistory(
    controlId: string,
    limit = 20
  ): Promise<StoredEvaluationRecord[]> {
    const ids = (await this.listIds(controlId)).slice(0, Math.max(1, limit));
    const records: StoredEvaluationRecord[] = [];
    for (const id of ids) {
      const rec = await this.getStoredById(controlId, id);
      if (rec) records.push(rec);
    }
    return records;
  }

  /**
   * Save normalized evidence for an evaluation in byte-bounded chunks.
   */
  public async saveEvidence(
    evalId: string,
    evidence: readonly Evidence[],
    updatedAt = new Date().toISOString()
  ): Promise<EvidenceChunkManifest> {
    // Clean any previously written chunks for the same evalId.
    await this.deleteEvidence(evalId);

    const chunks = splitEvidenceIntoChunks(evidence);
    for (let idx = 0; idx < chunks.length; idx += 1) {
      const chunk = chunks[idx];
      if (!chunk) continue;
      await this.store.set(
        StorageKeys.evidenceChunk(this.siteId, evalId, idx),
        chunk
      );
    }

    const manifest: EvidenceChunkManifest = {
      evalId,
      chunkCount: chunks.length,
      recordCount: evidence.length,
      updatedAt,
    };
    await this.store.set(StorageKeys.evidenceManifest(this.siteId, evalId), manifest);
    return manifest;
  }

  /**
   * Append a page of normalized evidence during an async chunked job without
   * rewriting prior chunks.
   */
  public async appendEvidenceChunk(
    evalId: string,
    records: readonly Evidence[],
    updatedAt = new Date().toISOString()
  ): Promise<EvidenceChunkManifest> {
    const existing =
      (await this.store.get<EvidenceChunkManifest>(
        StorageKeys.evidenceManifest(this.siteId, evalId)
      )) ?? {
        evalId,
        chunkCount: 0,
        recordCount: 0,
        updatedAt,
      };

    if (records.length === 0) {
      await this.store.set(StorageKeys.evidenceManifest(this.siteId, evalId), {
        ...existing,
        updatedAt,
      });
      return existing;
    }

    const subChunks = splitEvidenceIntoChunks(records);
    let nextIndex = existing.chunkCount;

    for (const chunk of subChunks) {
      await this.store.set(
        StorageKeys.evidenceChunk(this.siteId, evalId, nextIndex),
        chunk
      );
      nextIndex += 1;
    }

    const updated: EvidenceChunkManifest = {
      evalId,
      chunkCount: nextIndex,
      recordCount: existing.recordCount + records.length,
      updatedAt,
    };
    await this.store.set(StorageKeys.evidenceManifest(this.siteId, evalId), updated);
    return updated;
  }

  /**
   * Read and reassemble all chunked normalized evidence for an evaluation.
   */
  public async getEvidence(evalId: string): Promise<Evidence[]> {
    const manifest = await this.store.get<EvidenceChunkManifest>(
      StorageKeys.evidenceManifest(this.siteId, evalId)
    );
    if (!manifest || manifest.chunkCount === 0) {
      return [];
    }

    const all: Evidence[] = [];
    for (let idx = 0; idx < manifest.chunkCount; idx += 1) {
      const chunk = await this.store.get<Evidence[]>(
        StorageKeys.evidenceChunk(this.siteId, evalId, idx)
      );
      if (Array.isArray(chunk)) {
        all.push(...chunk);
      }
    }
    return all;
  }

  public async deleteEvidence(evalId: string): Promise<void> {
    const manifest = await this.store.get<EvidenceChunkManifest>(
      StorageKeys.evidenceManifest(this.siteId, evalId)
    );
    if (manifest) {
      for (let idx = 0; idx < manifest.chunkCount; idx += 1) {
        await this.store.delete(
          StorageKeys.evidenceChunk(this.siteId, evalId, idx)
        );
      }
    }
    await this.store.delete(StorageKeys.evidenceManifest(this.siteId, evalId));
  }

  /**
   * Persist a completed EvaluationResult (and optional evidence array), update
   * the newest-first index, and enforce the 20-full-evaluation retention policy.
   * Large evaluations (> 120 KiB) automatically offload `checks`, `recordRollups`,
   * and `findings` into byte-bounded detail chunks to stay safely under Forge
   * KVS's 240 KiB per-key value limit.
   */
  public async saveEvaluation(
    result: EvaluationResult,
    evidence?: readonly Evidence[]
  ): Promise<void> {
    if (evidence !== undefined) {
      await this.saveEvidence(result.id, evidence, result.evaluatedAt);
    }

    // Clean up any prior detail chunks if overwriting the same evalId.
    const existingRaw = await this.store.get<PersistedEvaluationRecord>(
      StorageKeys.evaluation(this.siteId, result.controlId, result.id)
    );
    if (existingRaw && !isCompactedEvaluation(existingRaw) && existingRaw._detailChunks) {
      await this.deleteDetailChunks(result.id, existingRaw._detailChunks);
    }

    const totalBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    if (totalBytes > EVIDENCE_CHUNK_TARGET_BYTES) {
      const [checksChunks, rollupsChunks, findingsChunks] = await Promise.all([
        this.saveDetailChunks(result.id, 'checks', result.checks),
        this.saveDetailChunks(result.id, 'rollups', result.recordRollups),
        this.saveDetailChunks(result.id, 'findings', result.findings),
      ]);

      const persistedEnvelope: PersistedEvaluationRecord = {
        ...result,
        checks: [],
        recordRollups: [],
        findings: [],
        _detailChunks: {
          checksChunks,
          rollupsChunks,
          findingsChunks,
        },
      };
      await this.store.set(
        StorageKeys.evaluation(this.siteId, result.controlId, result.id),
        persistedEnvelope
      );
    } else {
      await this.store.set(
        StorageKeys.evaluation(this.siteId, result.controlId, result.id),
        result
      );
    }

    const existingIds = await this.listIds(result.controlId);
    const updatedIds = addUniqueFront(
      existingIds,
      result.id,
      MAX_EVALUATION_INDEX_ENTRIES
    );

    // Enforce retention: keep newest 20 in full; compact older ones & delete raw/detail chunks.
    for (let i = FULL_EVALUATION_RETENTION; i < updatedIds.length; i += 1) {
      const oldId = updatedIds[i];
      if (!oldId) continue;
      const oldRaw = await this.store.get<PersistedEvaluationRecord>(
        StorageKeys.evaluation(this.siteId, result.controlId, oldId)
      );
      if (oldRaw && !isCompactedEvaluation(oldRaw)) {
        const findings = oldRaw._detailChunks
          ? await this.loadDetailChunks<Finding>(
              oldId,
              'findings',
              oldRaw._detailChunks.findingsChunks
            )
          : oldRaw.findings;
        await this.store.set(
          StorageKeys.evaluation(this.siteId, result.controlId, oldId),
          toCompactedEvaluation({ ...oldRaw, findings })
        );
        await this.deleteDetailChunks(oldId, oldRaw._detailChunks);
        await this.deleteEvidence(oldId);
      }
    }

    // Delete anything evicted beyond MAX_EVALUATION_INDEX_ENTRIES.
    const keptSet = new Set(updatedIds);
    for (const staleId of existingIds) {
      if (!keptSet.has(staleId)) {
        const staleRaw = await this.store.get<PersistedEvaluationRecord>(
          StorageKeys.evaluation(this.siteId, result.controlId, staleId)
        );
        if (staleRaw && !isCompactedEvaluation(staleRaw) && staleRaw._detailChunks) {
          await this.deleteDetailChunks(staleId, staleRaw._detailChunks);
        }
        await this.store.delete(
          StorageKeys.evaluation(this.siteId, result.controlId, staleId)
        );
        await this.deleteEvidence(staleId);
      }
    }

    await this.store.set(
      StorageKeys.evaluationIndex(this.siteId, result.controlId),
      updatedIds
    );
  }

  public async deleteForControl(controlId: string): Promise<void> {
    const ids = await this.listIds(controlId);
    for (const evalId of ids) {
      const raw = await this.store.get<PersistedEvaluationRecord>(
        StorageKeys.evaluation(this.siteId, controlId, evalId)
      );
      if (raw && !isCompactedEvaluation(raw) && raw._detailChunks) {
        await this.deleteDetailChunks(evalId, raw._detailChunks);
      }
      await this.store.delete(
        StorageKeys.evaluation(this.siteId, controlId, evalId)
      );
      await this.deleteEvidence(evalId);
    }
    await this.store.delete(StorageKeys.evaluationIndex(this.siteId, controlId));
  }
}

// ============================================================================
// 5. LedgerRepository (Imported & Manual User-Owned Evidence)
// ============================================================================

export class LedgerRepository {
  private readonly store: KvStore;
  private readonly siteId: string;

  constructor(store: KvStore, siteId: string) {
    this.store = store;
    this.siteId = assertValidSiteId(siteId);
  }

  public async listLedgerIds(): Promise<string[]> {
    return (
      (await this.store.get<string[]>(StorageKeys.ledgerCatalog(this.siteId))) ??
      []
    );
  }

  public async listRecordIds(ledgerId: string): Promise<string[]> {
    return (
      (await this.store.get<string[]>(
        StorageKeys.ledgerIndex(this.siteId, ledgerId)
      )) ?? []
    );
  }

  public async get(
    ledgerId: string,
    recordId: string
  ): Promise<Evidence | null> {
    const found = await this.store.get<Evidence>(
      StorageKeys.ledgerRecord(this.siteId, ledgerId, recordId)
    );
    return found ?? null;
  }

  public async upsert(
    ledgerId: string,
    recordId: string,
    record: Evidence
  ): Promise<void> {
    await this.store.set(
      StorageKeys.ledgerRecord(this.siteId, ledgerId, recordId),
      record
    );

    const recordIds = await this.listRecordIds(ledgerId);
    await this.store.set(
      StorageKeys.ledgerIndex(this.siteId, ledgerId),
      addUniqueSorted(recordIds, recordId)
    );

    const ledgerIds = await this.listLedgerIds();
    await this.store.set(
      StorageKeys.ledgerCatalog(this.siteId),
      addUniqueSorted(ledgerIds, ledgerId)
    );
  }

  public async upsertMany(
    ledgerId: string,
    items: readonly { recordId: string; record: Evidence }[]
  ): Promise<void> {
    if (items.length === 0) return;

    const recordIds = new Set(await this.listRecordIds(ledgerId));
    for (const item of items) {
      await this.store.set(
        StorageKeys.ledgerRecord(this.siteId, ledgerId, item.recordId),
        item.record
      );
      recordIds.add(item.recordId);
    }

    await this.store.set(
      StorageKeys.ledgerIndex(this.siteId, ledgerId),
      Array.from(recordIds).sort()
    );

    const ledgerIds = await this.listLedgerIds();
    await this.store.set(
      StorageKeys.ledgerCatalog(this.siteId),
      addUniqueSorted(ledgerIds, ledgerId)
    );
  }

  public async listByLedger(ledgerId: string): Promise<Evidence[]> {
    const recordIds = await this.listRecordIds(ledgerId);
    const out: Evidence[] = [];
    for (const recId of recordIds) {
      const rec = await this.get(ledgerId, recId);
      if (rec) out.push(rec);
    }
    return out;
  }

  public async listAll(): Promise<Evidence[]> {
    const ledgerIds = await this.listLedgerIds();
    const out: Evidence[] = [];
    for (const ledgerId of ledgerIds) {
      const recs = await this.listByLedger(ledgerId);
      out.push(...recs);
    }
    return out;
  }

  public async delete(ledgerId: string, recordId: string): Promise<void> {
    await this.store.delete(
      StorageKeys.ledgerRecord(this.siteId, ledgerId, recordId)
    );
    const recordIds = removeItem(await this.listRecordIds(ledgerId), recordId);
    if (recordIds.length === 0) {
      await this.store.delete(StorageKeys.ledgerIndex(this.siteId, ledgerId));
      const catalog = removeItem(await this.listLedgerIds(), ledgerId);
      await this.store.set(StorageKeys.ledgerCatalog(this.siteId), catalog);
    } else {
      await this.store.set(
        StorageKeys.ledgerIndex(this.siteId, ledgerId),
        recordIds
      );
    }
  }

  public async deleteLedger(ledgerId: string): Promise<number> {
    const recordIds = await this.listRecordIds(ledgerId);
    for (const recId of recordIds) {
      await this.store.delete(
        StorageKeys.ledgerRecord(this.siteId, ledgerId, recId)
      );
    }
    await this.store.delete(StorageKeys.ledgerIndex(this.siteId, ledgerId));
    const catalog = removeItem(await this.listLedgerIds(), ledgerId);
    await this.store.set(StorageKeys.ledgerCatalog(this.siteId), catalog);
    return recordIds.length;
  }
}

// ============================================================================
// 6. TriageRepository & ExceptionRepository
// ============================================================================

export class TriageRepository {
  private readonly store: KvStore;
  private readonly siteId: string;

  constructor(store: KvStore, siteId: string) {
    this.store = store;
    this.siteId = assertValidSiteId(siteId);
  }

  public async get(
    controlId: string,
    findingKey: string
  ): Promise<TriageDecision | null> {
    const found = await this.store.get<TriageDecision>(
      StorageKeys.triage(this.siteId, controlId, findingKey)
    );
    return found ?? null;
  }

  public async save(
    controlId: string,
    decision: TriageDecision
  ): Promise<void> {
    await this.store.set(
      StorageKeys.triage(this.siteId, controlId, decision.findingKey),
      decision
    );
    const keys =
      (await this.store.get<string[]>(
        StorageKeys.triageIndex(this.siteId, controlId)
      )) ?? [];
    await this.store.set(
      StorageKeys.triageIndex(this.siteId, controlId),
      addUniqueSorted(keys, decision.findingKey)
    );
  }

  public async listMap(
    controlId: string
  ): Promise<Record<string, TriageDecision>> {
    const keys =
      (await this.store.get<string[]>(
        StorageKeys.triageIndex(this.siteId, controlId)
      )) ?? [];
    const map: Record<string, TriageDecision> = {};
    for (const key of keys) {
      const decision = await this.get(controlId, key);
      if (decision) {
        map[key] = decision;
      }
    }
    return map;
  }

  public async delete(controlId: string, findingKey: string): Promise<void> {
    await this.store.delete(
      StorageKeys.triage(this.siteId, controlId, findingKey)
    );
    const keys =
      (await this.store.get<string[]>(
        StorageKeys.triageIndex(this.siteId, controlId)
      )) ?? [];
    await this.store.set(
      StorageKeys.triageIndex(this.siteId, controlId),
      removeItem(keys, findingKey)
    );
  }

  public async deleteForControl(controlId: string): Promise<void> {
    const keys =
      (await this.store.get<string[]>(
        StorageKeys.triageIndex(this.siteId, controlId)
      )) ?? [];
    for (const key of keys) {
      await this.store.delete(StorageKeys.triage(this.siteId, controlId, key));
    }
    await this.store.delete(StorageKeys.triageIndex(this.siteId, controlId));
  }
}

export class ExceptionRepository {
  private readonly store: KvStore;
  private readonly siteId: string;

  constructor(store: KvStore, siteId: string) {
    this.store = store;
    this.siteId = assertValidSiteId(siteId);
  }

  public async get(exceptionId: string): Promise<ExceptionRecord | null> {
    const found = await this.store.get<ExceptionRecord>(
      StorageKeys.exception(this.siteId, exceptionId)
    );
    return found ?? null;
  }

  public async save(record: ExceptionRecord): Promise<void> {
    await this.store.set(
      StorageKeys.exception(this.siteId, record.id),
      record
    );
    const ids =
      (await this.store.get<string[]>(
        StorageKeys.exceptionIndex(this.siteId)
      )) ?? [];
    await this.store.set(
      StorageKeys.exceptionIndex(this.siteId),
      addUniqueSorted(ids, record.id)
    );
  }

  public async list(controlId?: string): Promise<ExceptionRecord[]> {
    const ids =
      (await this.store.get<string[]>(
        StorageKeys.exceptionIndex(this.siteId)
      )) ?? [];
    const out: ExceptionRecord[] = [];
    for (const id of ids) {
      const rec = await this.get(id);
      if (!rec) continue;
      if (controlId && rec.controlId !== controlId) continue;
      out.push(rec);
    }
    return out;
  }

  public async delete(exceptionId: string): Promise<void> {
    await this.store.delete(StorageKeys.exception(this.siteId, exceptionId));
    const ids =
      (await this.store.get<string[]>(
        StorageKeys.exceptionIndex(this.siteId)
      )) ?? [];
    await this.store.set(
      StorageKeys.exceptionIndex(this.siteId),
      removeItem(ids, exceptionId)
    );
  }
}

// ============================================================================
// 7. ActionRepository (Idempotency, Draft Plans & Confluence Page Links)
// ============================================================================

export class ActionRepository {
  private readonly store: KvStore;
  private readonly siteId: string;

  constructor(store: KvStore, siteId: string) {
    this.store = store;
    this.siteId = assertValidSiteId(siteId);
  }

  public async getAction(idemKey: string): Promise<ActionRecord | null> {
    const found = await this.store.get<ActionRecord>(
      StorageKeys.action(this.siteId, idemKey)
    );
    return found ?? null;
  }

  public async saveAction(record: ActionRecord): Promise<void> {
    await this.store.set(
      StorageKeys.action(this.siteId, record.idemKey),
      record
    );
  }

  public async saveDraftPlan(draft: StoredDraftPlan): Promise<void> {
    await this.store.set(
      StorageKeys.draftPlan(this.siteId, draft.plan.planId),
      draft
    );
  }

  public async getDraftPlan(planId: string): Promise<StoredDraftPlan | null> {
    const found = await this.store.get<StoredDraftPlan>(
      StorageKeys.draftPlan(this.siteId, planId)
    );
    return found ?? null;
  }

  public async deleteDraftPlan(planId: string): Promise<void> {
    await this.store.delete(StorageKeys.draftPlan(this.siteId, planId));
  }

  public async getEvidencePageLink(
    controlId: string
  ): Promise<ConfluenceEvidencePageLink | null> {
    const found = await this.store.get<ConfluenceEvidencePageLink>(
      StorageKeys.evidencePageLink(this.siteId, controlId)
    );
    return found ?? null;
  }

  public async saveEvidencePageLink(
    link: ConfluenceEvidencePageLink
  ): Promise<void> {
    await this.store.set(
      StorageKeys.evidencePageLink(this.siteId, link.controlId),
      link
    );
  }

  public async deleteEvidencePageLink(controlId: string): Promise<void> {
    await this.store.delete(
      StorageKeys.evidencePageLink(this.siteId, controlId)
    );
  }
}

// ============================================================================
// 8. AuditRepository (Monthly Partitioned Append-Only Trail)
// ============================================================================

export class AuditRepository {
  private readonly store: KvStore;
  private readonly siteId: string;

  constructor(store: KvStore, siteId: string) {
    this.store = store;
    this.siteId = assertValidSiteId(siteId);
  }

  public async append(
    input: Omit<AuditEvent, 'id'> & { id?: string }
  ): Promise<AuditEvent> {
    const yyyymm = toAuditYearMonth(input.at);
    const currentSeq =
      (await this.store.get<number>(
        StorageKeys.auditMonthCounter(this.siteId, yyyymm)
      )) ?? 0;
    const nextSeq = currentSeq + 1;

    const event: AuditEvent = {
      ...input,
      id:
        input.id ??
        `aud_${yyyymm}_${String(nextSeq).padStart(6, '0')}`,
    };

    await this.store.set(
      StorageKeys.auditEvent(this.siteId, yyyymm, nextSeq),
      event
    );
    await this.store.set(
      StorageKeys.auditMonthCounter(this.siteId, yyyymm),
      nextSeq
    );

    const months =
      (await this.store.get<string[]>(
        StorageKeys.auditMonthsIndex(this.siteId)
      )) ?? [];
    if (!months.includes(yyyymm)) {
      // Keep newest month first for fast recent-first listing.
      const sortedDesc = [...months, yyyymm].sort((a, b) => b.localeCompare(a));
      await this.store.set(
        StorageKeys.auditMonthsIndex(this.siteId),
        sortedDesc
      );
    }

    return event;
  }

  /**
   * List audit events newest-first with optional filters.
   */
  public async list(filter: AuditQueryFilter = {}): Promise<AuditEvent[]> {
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
    const months = filter.yyyymm
      ? [filter.yyyymm]
      : ((await this.store.get<string[]>(
          StorageKeys.auditMonthsIndex(this.siteId)
        )) ?? []);

    const results: AuditEvent[] = [];

    for (const month of months) {
      const seqMax =
        (await this.store.get<number>(
          StorageKeys.auditMonthCounter(this.siteId, month)
        )) ?? 0;

      for (let seq = seqMax; seq >= 1; seq -= 1) {
        const ev = await this.store.get<AuditEvent>(
          StorageKeys.auditEvent(this.siteId, month, seq)
        );
        if (!ev) continue;
        if (filter.controlId && ev.controlId !== filter.controlId) continue;
        if (filter.type && ev.type !== filter.type) continue;

        results.push(ev);
        if (results.length >= limit) {
          return results;
        }
      }
    }

    return results;
  }
}

// ============================================================================
// 9. PackRepository & JobRepository (With Run Lock & Stale Markers)
// ============================================================================

export class PackRepository {
  private readonly store: KvStore;
  private readonly siteId: string;

  constructor(store: KvStore, siteId: string) {
    this.store = store;
    this.siteId = assertValidSiteId(siteId);
  }

  public async getManifest(packId: string): Promise<PackManifestRecord | null> {
    const found = await this.store.get<PackManifestRecord>(
      StorageKeys.packManifest(this.siteId, packId)
    );
    return found ?? null;
  }

  public async saveManifest(manifest: PackManifestRecord): Promise<void> {
    await this.store.set(
      StorageKeys.packManifest(this.siteId, manifest.packId),
      manifest
    );
  }

  public async deleteManifest(packId: string): Promise<void> {
    await this.store.delete(StorageKeys.packManifest(this.siteId, packId));
  }
}

export class JobRepository {
  private readonly store: KvStore;
  private readonly siteId: string;

  constructor(store: KvStore, siteId: string) {
    this.store = store;
    this.siteId = assertValidSiteId(siteId);
  }

  public async get(jobId: string): Promise<JobRecord | null> {
    const found = await this.store.get<JobRecord>(
      StorageKeys.job(this.siteId, jobId)
    );
    return found ?? null;
  }

  public async save(job: JobRecord): Promise<void> {
    await this.store.set(StorageKeys.job(this.siteId, job.jobId), job);
  }

  public async requestCancel(
    jobId: string,
    updatedAt = new Date().toISOString()
  ): Promise<JobRecord | null> {
    const job = await this.get(jobId);
    if (!job) return null;
    if (
      job.status === 'completed' ||
      job.status === 'failed' ||
      job.status === 'cancelled'
    ) {
      return job;
    }
    const updated: JobRecord = {
      ...job,
      cancelRequested: true,
      updatedAt,
    };
    await this.save(updated);
    return updated;
  }

  public async getControlLock(controlId: string): Promise<JobControlLock | null> {
    const lock = await this.store.get<JobControlLock>(
      StorageKeys.jobControlLock(this.siteId, controlId)
    );
    return lock ?? null;
  }

  /**
   * Prevent duplicate concurrent evaluations on double-clicks (F04).
   * Returns `{ acquired: true }` if acquired or `{ acquired: false, activeLock }`
   * if an unexpired lock is already held by another job.
   */
  public async acquireControlLock(
    controlId: string,
    jobId: string,
    nowIso = new Date().toISOString(),
    ttlMs = 5 * 60 * 1000
  ): Promise<{ acquired: boolean; activeLock: JobControlLock }> {
    const nowMs = Date.parse(nowIso);
    if (Number.isNaN(nowMs)) {
      throw new StorageError('invalid_key', `Invalid lock timestamp "${nowIso}".`);
    }

    const existing = await this.getControlLock(controlId);
    if (existing && existing.jobId !== jobId) {
      const expMs = Date.parse(existing.expiresAt);
      if (!Number.isNaN(expMs) && expMs > nowMs) {
        return { acquired: false, activeLock: existing };
      }
    }

    const lock: JobControlLock = {
      controlId,
      jobId,
      acquiredAt: nowIso,
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
    };
    await this.store.set(StorageKeys.jobControlLock(this.siteId, controlId), lock);
    return { acquired: true, activeLock: lock };
  }

  public async releaseControlLock(
    controlId: string,
    jobId: string
  ): Promise<void> {
    const existing = await this.getControlLock(controlId);
    if (existing && existing.jobId === jobId) {
      await this.store.delete(StorageKeys.jobControlLock(this.siteId, controlId));
    }
  }

  // Stale-evidence markers (P1 F18)
  public async markStale(marker: StaleMarkerRecord): Promise<void> {
    await this.store.set(
      StorageKeys.staleMarker(this.siteId, marker.controlId),
      marker
    );
  }

  public async getStaleMarker(
    controlId: string
  ): Promise<StaleMarkerRecord | null> {
    const found = await this.store.get<StaleMarkerRecord>(
      StorageKeys.staleMarker(this.siteId, controlId)
    );
    return found ?? null;
  }

  public async clearStaleMarker(controlId: string): Promise<void> {
    await this.store.delete(StorageKeys.staleMarker(this.siteId, controlId));
  }
}

// ============================================================================
// 10. Unified Repository Bundle Factory
// ============================================================================

export interface ControlTraceRepositories {
  siteId: string;
  controls: ControlRepository;
  evaluations: EvaluationRepository;
  ledger: LedgerRepository;
  triage: TriageRepository;
  exceptions: ExceptionRepository;
  actions: ActionRepository;
  audit: AuditRepository;
  packs: PackRepository;
  jobs: JobRepository;
}

/**
 * Construct all tenant-scoped repositories bound to a single `KvStore` and
 * Atlassian site `cloudId`.
 */
export function createRepositories(
  store: KvStore,
  siteId: string
): ControlTraceRepositories {
  const validSiteId = assertValidSiteId(siteId);
  return {
    siteId: validSiteId,
    controls: new ControlRepository(store, validSiteId),
    evaluations: new EvaluationRepository(store, validSiteId),
    ledger: new LedgerRepository(store, validSiteId),
    triage: new TriageRepository(store, validSiteId),
    exceptions: new ExceptionRepository(store, validSiteId),
    actions: new ActionRepository(store, validSiteId),
    audit: new AuditRepository(store, validSiteId),
    packs: new PackRepository(store, validSiteId),
    jobs: new JobRepository(store, validSiteId),
  };
}