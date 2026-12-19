/**
 * ControlTrace v3 — User-Owned Evidence Ledger Service (WP09A)
 *
 * Implements Sections 7.1, 10 (F11), 13 (Defense-in-Depth Layers 3, 5, 9), and
 * 15.2 (WP09) on top of `LedgerRepository` and `AuditService`:
 *
 * 1. Validates and normalizes user-imported JSON batches (PR / code change
 *    records and generic ledger entries) with `provenance.mode = 'imported'`.
 * 2. Supports manual creation and inline editing of ledger records with
 *    `provenance.mode = 'manual'`, `editedBy`, and `lastEditedAt`.
 * 3. Preserves four-outcome fidelity: an omitted `approvals` field remains
 *    `undefined` (`unknown` on R10/R11), while an empty array `[]` explicitly
 *    indicates zero approvals (`fail` on R10).
 * 4. Enforces strict payload size limits, safe KVS key segments, URL validation,
 *    and append-only audit logging for every import, upsert, and deletion.
 */

import { z, ZodError } from 'zod';
import { redactSecrets } from '../adapters/errors';
import type {
  ChangeApproval,
  ChangeCheck,
  ChangeEvidence,
  Evidence,
  LedgerEvidence,
  Mode,
} from '../domain/types';
import { assertValidKeySegment } from '../storage/keys';
import type { ControlTraceRepositories } from '../storage/repo';
import {
  AuditService,
  ServiceValidationError,
  type ClockFn,
} from './core';
import { parseLedgerCsv } from './ledgerCsv';

// ============================================================================
// 1. Constants & Strict Zod Validation Schemas (Defense-in-Depth Layer 5)
// ============================================================================

/** Hard cap on raw JSON import text (512 KiB) to protect Forge memory & KVS. */
export const MAX_LEDGER_IMPORT_BYTES = 512 * 1024;

/** Maximum number of records accepted in a single import call. */
export const MAX_LEDGER_IMPORT_RECORDS = 200;

const defaultClock: ClockFn = () => new Date().toISOString();

const SafeSegmentSchema = z
  .string()
  .trim()
  .min(1, 'Identifier is required.')
  .max(120, 'Identifier must be 120 characters or fewer.')
  .regex(
    /^[a-zA-Z0-9._#-]+$/,
    'Identifier may contain only letters, numbers, dots, underscores, hashes, and hyphens.'
  );

const OptionalUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine(
    (val) => {
      if (!val) return true;
      try {
        const parsed = new URL(val);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
      } catch {
        return false;
      }
    },
    { message: 'sourceUrl must be a valid http(s) URL.' }
  )
  .optional();

const ChangeApprovalInputSchema = z.object({
  by: z.string().trim().min(1, 'Approval "by" reviewer is required.').max(120),
  group: z.string().trim().min(1).max(120).optional(),
  at: z.string().trim().min(1).max(40).optional(),
});

const ChangeCheckInputSchema = z.object({
  name: z.string().trim().min(1, 'Check name is required.').max(120),
  status: z.enum(['pass', 'fail', 'pending']),
  at: z.string().trim().min(1).max(40).optional(),
});

export const ChangeRecordInputSchema = z.object({
  kind: z.literal('change').optional(),
  changeId: SafeSegmentSchema,
  repository: z.string().trim().min(1, 'Repository name is required.').max(160),
  title: z.string().trim().min(1, 'Change title is required.').max(300),
  author: z.string().trim().min(1).max(120).optional(),
  changedPaths: z.array(z.string().trim().min(1).max(300)).max(200).default([]),
  linkedJiraKeys: z
    .array(z.string().trim().min(1).max(40))
    .max(50)
    .default([]),
  /**
   * Preserved intentionally as optional:
   * - `undefined` -> approval evidence missing (`unknown` in R10/R11)
   * - `[]`        -> explicitly zero approvals (`fail` in R10)
   */
  approvals: z.array(ChangeApprovalInputSchema).max(50).optional(),
  checks: z.array(ChangeCheckInputSchema).max(50).optional(),
  mergedAt: z.string().trim().min(1).max(40).optional(),
  exceptionId: SafeSegmentSchema.optional(),
  sourceUrl: OptionalUrlSchema,
  capturedAt: z.string().trim().min(1).max(40).optional(),
  displayTags: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
});

const LedgerAttributeValueSchema = z.union([
  z.string().max(500),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(200)).max(50),
]);

export const GenericLedgerRecordInputSchema = z.object({
  kind: z.literal('ledger'),
  recordId: SafeSegmentSchema.optional(),
  recordType: z.string().trim().min(1, 'recordType is required.').max(80),
  subject: z.string().trim().min(1, 'subject is required.').max(160),
  occurredAt: z.string().trim().min(1, 'occurredAt is required.').max(40),
  attributes: z.record(z.string().min(1).max(80), LedgerAttributeValueSchema).default({}),
  sourceUrl: OptionalUrlSchema,
  capturedAt: z.string().trim().min(1).max(40).optional(),
  displayTags: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
});

export type ChangeRecordInput = z.infer<typeof ChangeRecordInputSchema>;
export type GenericLedgerRecordInput = z.infer<typeof GenericLedgerRecordInputSchema>;
export type LedgerRecordInput = ChangeRecordInput | GenericLedgerRecordInput;

// ============================================================================
// 2. Service Output View Models
// ============================================================================

export interface LedgerRecordEnvelope {
  ledgerId: string;
  recordId: string;
  record: Evidence;
}

export interface LedgerSummary {
  ledgerId: string;
  recordCount: number;
  changeCount: number;
  genericCount: number;
  modes: Mode[];
  lastCapturedAt?: string;
}

export interface LedgerImportResult {
  ledgerId: string;
  mode: 'imported' | 'manual';
  importedCount: number;
  updatedCount: number;
  totalProcessed: number;
  records: LedgerRecordEnvelope[];
}

// ============================================================================
// 3. Normalization Helpers
// ============================================================================

function sanitizeActor(actor: string): string {
  const trimmed = actor.trim();
  return trimmed.length > 0 ? trimmed : 'unknown-user';
}

function normalizeIsoTimestamp(
  raw: string | undefined,
  label: string
): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    throw new ServiceValidationError(
      `Invalid ${label} timestamp "${trimmed}". Expected ISO-8601 date or timestamp.`,
      [`Invalid ${label} timestamp.`]
    );
  }
  return trimmed;
}

function dedupeStrings(items: readonly string[]): string[] {
  return Array.from(new Set(items.map((s) => s.trim()).filter(Boolean)));
}

function normalizeJiraKeys(keys: readonly string[]): string[] {
  return Array.from(
    new Set(
      keys
        .map((k) => k.trim().toUpperCase())
        .filter(Boolean)
    )
  );
}

function formatZodIssues(err: ZodError, indexPrefix = ''): string[] {
  return err.issues.map((issue) => {
    const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    return redactSecrets(`${indexPrefix}${path}${issue.message}`);
  });
}

function buildGenericRecordId(input: GenericLedgerRecordInput): string {
  if (input.recordId) {
    return assertValidKeySegment(input.recordId, 'recordId');
  }
  const slug = `${input.recordType}_${input.subject}`
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  const stamp = input.occurredAt.replace(/[^0-9]/g, '').slice(0, 14) || '0';
  return assertValidKeySegment(`${slug || 'rec'}_${stamp}`, 'recordId');
}

function normalizeSingleRecord(params: {
  raw: unknown;
  mode: 'imported' | 'manual';
  actor: string;
  nowIso: string;
  existing?: Evidence | null;
  indexLabel?: string;
}): { recordId: string; record: Evidence } {
  const { raw, mode, actor, nowIso, existing, indexLabel = '' } = params;

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ServiceValidationError(
      `${indexLabel}Record must be a JSON object.`,
      [`${indexLabel}Record must be a JSON object.`]
    );
  }

  const candidate = raw as Record<string, unknown>;
  const isGeneric = candidate.kind === 'ledger';

  if (isGeneric) {
    const parsed = GenericLedgerRecordInputSchema.safeParse(raw);
    if (!parsed.success) {
      const issues = formatZodIssues(parsed.error, indexLabel);
      throw new ServiceValidationError(
        issues[0] ?? 'Invalid generic ledger record.',
        issues
      );
    }

    const data = parsed.data;
    const occurredAt = normalizeIsoTimestamp(data.occurredAt, `${indexLabel}occurredAt`)!;
    const capturedAt =
      normalizeIsoTimestamp(data.capturedAt, `${indexLabel}capturedAt`) ??
      existing?.provenance.capturedAt ??
      nowIso;
    const recordId = buildGenericRecordId(data);

    const record: LedgerEvidence = {
      id: `ledger:${recordId}`,
      kind: 'ledger',
      provenance: {
        mode,
        system: 'ledger',
        sourceId: recordId,
        sourceUrl: data.sourceUrl?.trim() || undefined,
        capturedAt,
        lastEditedAt: mode === 'manual' ? nowIso : undefined,
        editedBy: mode === 'manual' ? actor : undefined,
        displayTags: data.displayTags?.length ? dedupeStrings(data.displayTags) : undefined,
      },
      recordType: data.recordType,
      subject: data.subject,
      occurredAt,
      attributes: data.attributes,
    };

    return { recordId, record };
  }

  // Default: `ChangeEvidence` (pull request / code change record for C2 rules R09–R14)
  const parsed = ChangeRecordInputSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = formatZodIssues(parsed.error, indexLabel);
    throw new ServiceValidationError(
      issues[0] ?? 'Invalid change evidence record.',
      issues
    );
  }

  const data = parsed.data;
  const recordId = assertValidKeySegment(data.changeId, 'changeId');
  const mergedAt = normalizeIsoTimestamp(data.mergedAt, `${indexLabel}mergedAt`);
  const capturedAt =
    normalizeIsoTimestamp(data.capturedAt, `${indexLabel}capturedAt`) ??
    existing?.provenance.capturedAt ??
    nowIso;

  const approvals: ChangeApproval[] | undefined =
    data.approvals === undefined
      ? undefined
      : data.approvals.map((a, idx) => ({
          by: a.by,
          group: a.group,
          at: normalizeIsoTimestamp(a.at, `${indexLabel}approvals[${idx}].at`),
        }));

  const checks: ChangeCheck[] | undefined =
    data.checks === undefined
      ? undefined
      : data.checks.map((c, idx) => ({
          name: c.name,
          status: c.status,
          at: normalizeIsoTimestamp(c.at, `${indexLabel}checks[${idx}].at`),
        }));

  const record: ChangeEvidence = {
    id: `ledger:${recordId}`,
    kind: 'change',
    provenance: {
      mode,
      system: 'ledger',
      sourceId: recordId,
      sourceUrl: data.sourceUrl?.trim() || undefined,
      capturedAt,
      lastEditedAt: mode === 'manual' ? nowIso : undefined,
      editedBy: mode === 'manual' ? actor : undefined,
      displayTags: data.displayTags?.length ? dedupeStrings(data.displayTags) : undefined,
    },
    repository: data.repository,
    changeId: recordId,
    title: data.title,
    author: data.author,
    changedPaths: dedupeStrings(data.changedPaths),
    linkedJiraKeys: normalizeJiraKeys(data.linkedJiraKeys),
    approvals,
    checks,
    mergedAt,
    exceptionId: data.exceptionId,
  };

  return { recordId, record };
}

// ============================================================================
// 4. LedgerService Implementation
// ============================================================================

export class LedgerService {
  private readonly repos: ControlTraceRepositories;
  private readonly audit: AuditService;
  private readonly now: ClockFn;

  constructor(
    repos: ControlTraceRepositories,
    audit: AuditService,
    now: ClockFn = defaultClock
  ) {
    this.repos = repos;
    this.audit = audit;
    this.now = now;
  }

  /**
   * List all ledgers in the current tenant along with counts and provenance modes.
   */
  public async listLedgers(): Promise<LedgerSummary[]> {
    const ledgerIds = await this.repos.ledger.listLedgerIds();
    const summaries: LedgerSummary[] = [];

    for (const ledgerId of ledgerIds) {
      const records = await this.repos.ledger.listByLedger(ledgerId);
      const modeSet = new Set<Mode>();
      let changeCount = 0;
      let genericCount = 0;
      let lastCapturedAt: string | undefined;

      for (const rec of records) {
        modeSet.add(rec.provenance.mode);
        if (rec.kind === 'change') changeCount += 1;
        else if (rec.kind === 'ledger') genericCount += 1;

        if (!lastCapturedAt || rec.provenance.capturedAt > lastCapturedAt) {
          lastCapturedAt = rec.provenance.capturedAt;
        }
      }

      summaries.push({
        ledgerId,
        recordCount: records.length,
        changeCount,
        genericCount,
        modes: Array.from(modeSet).sort(),
        lastCapturedAt,
      });
    }

    return summaries;
  }

  /**
   * List records in a single ledger or across all ledgers, returning each
   * record wrapped with its `(ledgerId, recordId)` key pair for editing/deletion.
   */
  public async listRecords(ledgerId?: string): Promise<LedgerRecordEnvelope[]> {
    const targetLedgers = ledgerId
      ? [assertValidKeySegment(ledgerId, 'ledgerId')]
      : await this.repos.ledger.listLedgerIds();

    const envelopes: LedgerRecordEnvelope[] = [];
    for (const lid of targetLedgers) {
      const recIds = await this.repos.ledger.listRecordIds(lid);
      for (const recId of recIds) {
        const record = await this.repos.ledger.get(lid, recId);
        if (record) {
          envelopes.push({ ledgerId: lid, recordId: recId, record });
        }
      }
    }

    return envelopes;
  }

  /**
   * Parse and import a JSON string containing one record, an array of records,
   * or a `{ records: [...] }` bundle into a named ledger.
   *
   * Fails atomically before writing if any record fails validation so partial
   * corrupt batches are never persisted.
   */
  public async importJson(
    params: {
      ledgerId: string;
      jsonText: string;
      mode?: 'imported' | 'manual';
    },
    actor: string
  ): Promise<LedgerImportResult> {
    const ledgerId = assertValidKeySegment(params.ledgerId, 'ledgerId');
    const mode = params.mode ?? 'imported';
    const actorClean = sanitizeActor(actor);

    const rawBytes = Buffer.byteLength(params.jsonText ?? '', 'utf8');
    if (rawBytes === 0) {
      throw new ServiceValidationError('JSON import payload cannot be empty.');
    }
    if (rawBytes > MAX_LEDGER_IMPORT_BYTES) {
      throw new ServiceValidationError(
        `JSON import exceeds the ${Math.round(MAX_LEDGER_IMPORT_BYTES / 1024)} KiB safety limit.`
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(params.jsonText);
    } catch (caught) {
      const msg = caught instanceof Error ? caught.message : 'Syntax error';
      throw new ServiceValidationError(`Invalid JSON syntax: ${redactSecrets(msg)}`);
    }

    let rawItems: unknown[];
    if (Array.isArray(parsedJson)) {
      rawItems = parsedJson;
    } else if (
      parsedJson &&
      typeof parsedJson === 'object' &&
      Array.isArray((parsedJson as { records?: unknown }).records)
    ) {
      rawItems = (parsedJson as { records: unknown[] }).records;
    } else if (parsedJson && typeof parsedJson === 'object') {
      rawItems = [parsedJson];
    } else {
      throw new ServiceValidationError(
        'JSON import must be a record object, an array of records, or { "records": [...] }.'
      );
    }

    if (rawItems.length === 0) {
      throw new ServiceValidationError('JSON import contains zero records.');
    }
    if (rawItems.length > MAX_LEDGER_IMPORT_RECORDS) {
      throw new ServiceValidationError(
        `JSON import contains ${rawItems.length} records, exceeding the ${MAX_LEDGER_IMPORT_RECORDS}-record batch limit.`
      );
    }

    const nowIso = this.now();
    const existingIds = new Set(await this.repos.ledger.listRecordIds(ledgerId));
    const normalizedItems: { recordId: string; record: Evidence }[] = [];
    const allIssues: string[] = [];

    for (let i = 0; i < rawItems.length; i += 1) {
      try {
        const normalized = normalizeSingleRecord({
          raw: rawItems[i],
          mode,
          actor: actorClean,
          nowIso,
          indexLabel: `Record #${i + 1}: `,
        });
        normalizedItems.push(normalized);
      } catch (caught) {
        if (caught instanceof ServiceValidationError) {
          allIssues.push(...(caught.issues.length > 0 ? caught.issues : [caught.message]));
        } else {
          allIssues.push(
            `Record #${i + 1}: ${redactSecrets(
              caught instanceof Error ? caught.message : String(caught)
            )}`
          );
        }
      }
    }

    if (allIssues.length > 0) {
      throw new ServiceValidationError(
        `Import rejected (${allIssues.length} validation issue(s)): ${allIssues[0]}`,
        allIssues
      );
    }

    // Deduplicate within the same batch (last entry wins deterministically).
    const dedupedById = new Map<string, Evidence>();
    for (const item of normalizedItems) {
      dedupedById.set(item.recordId, item.record);
    }

    const toWrite = Array.from(dedupedById.entries()).map(([recordId, record]) => ({
      recordId,
      record,
    }));

    let importedCount = 0;
    let updatedCount = 0;
    for (const item of toWrite) {
      if (existingIds.has(item.recordId)) updatedCount += 1;
      else importedCount += 1;
    }

    await this.repos.ledger.upsertMany(ledgerId, toWrite);

    await this.audit.record({
      actor: actorClean,
      type: 'ledger_imported',
      target: ledgerId,
      after: {
        ledgerId,
        mode,
        importedCount,
        updatedCount,
        recordIds: toWrite.map((x) => x.recordId).slice(0, 50),
      },
      at: nowIso,
    });

    return {
      ledgerId,
      mode,
      importedCount,
      updatedCount,
      totalProcessed: toWrite.length,
      records: toWrite.map((x) => ({
        ledgerId,
        recordId: x.recordId,
        record: x.record,
      })),
    };
  }

  /**
   * Parse and atomically import a CSV batch of PR/change or generic ledger
   * records (e.g. C5 access reviews) into a named ledger (WP15B / WP27).
   */
  public async importCsv(
    params: {
      ledgerId: string;
      csvText: string;
      mode?: 'imported' | 'manual';
    },
    actor: string
  ): Promise<LedgerImportResult> {
    const parsed = parseLedgerCsv(params.csvText);
    if (!parsed.ok) {
      const issues = parsed.issues.map((i) => i.message);
      throw new ServiceValidationError(
        `CSV import rejected (${issues.length} issue(s)): ${issues[0] ?? 'Invalid CSV.'}`,
        issues
      );
    }
    return this.importJson(
      {
        ledgerId: params.ledgerId,
        jsonText: JSON.stringify(parsed.records),
        mode: params.mode ?? 'imported',
      },
      actor
    );
  }

  /**
   * Create or edit a single manual Evidence Ledger record (F11).
   * Always stamps `provenance.mode = 'manual'`, `editedBy`, and `lastEditedAt`.
   */
  public async upsertManualRecord(
    params: {
      ledgerId: string;
      record: LedgerRecordInput;
    },
    actor: string
  ): Promise<LedgerRecordEnvelope> {
    const ledgerId = assertValidKeySegment(params.ledgerId, 'ledgerId');
    const actorClean = sanitizeActor(actor);
    const nowIso = this.now();

    // Peek at existing record if editing by changeId/recordId so capturedAt is preserved.
    const rawObj = params.record as Record<string, unknown>;
    const candidateId =
      typeof rawObj.changeId === 'string'
        ? rawObj.changeId.trim()
        : typeof rawObj.recordId === 'string'
          ? rawObj.recordId.trim()
          : undefined;

    let existing: Evidence | null = null;
    if (candidateId) {
      try {
        existing = await this.repos.ledger.get(
          ledgerId,
          assertValidKeySegment(candidateId, 'recordId')
        );
      } catch {
        existing = null;
      }
    }

    const normalized = normalizeSingleRecord({
      raw: params.record,
      mode: 'manual',
      actor: actorClean,
      nowIso,
      existing,
    });

    await this.repos.ledger.upsert(ledgerId, normalized.recordId, normalized.record);

    await this.audit.record({
      actor: actorClean,
      type: existing ? 'ledger_record_updated' : 'ledger_record_created',
      target: `${ledgerId}:${normalized.recordId}`,
      before: existing ?? undefined,
      after: normalized.record,
      at: nowIso,
    });

    return {
      ledgerId,
      recordId: normalized.recordId,
      record: normalized.record,
    };
  }

  /**
   * Delete a single record from a ledger.
   */
  public async deleteRecord(
    ledgerId: string,
    recordId: string,
    actor: string
  ): Promise<{ deleted: boolean }> {
    const validLedger = assertValidKeySegment(ledgerId, 'ledgerId');
    const validRecord = assertValidKeySegment(recordId, 'recordId');
    const existing = await this.repos.ledger.get(validLedger, validRecord);
    if (!existing) {
      return { deleted: false };
    }

    await this.repos.ledger.delete(validLedger, validRecord);

    await this.audit.record({
      actor: sanitizeActor(actor),
      type: 'ledger_record_deleted',
      target: `${validLedger}:${validRecord}`,
      before: existing,
      at: this.now(),
    });

    return { deleted: true };
  }

  /**
   * Delete an entire ledger and all records within it.
   */
  public async deleteLedger(
    ledgerId: string,
    actor: string
  ): Promise<{ deletedCount: number }> {
    const validLedger = assertValidKeySegment(ledgerId, 'ledgerId');
    const deletedCount = await this.repos.ledger.deleteLedger(validLedger);
    if (deletedCount > 0) {
      await this.audit.record({
        actor: sanitizeActor(actor),
        type: 'ledger_deleted',
        target: validLedger,
        after: { deletedCount },
        at: this.now(),
      });
    }
    return { deletedCount };
  }
}