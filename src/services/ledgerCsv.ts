/**
 * ControlTrace v3 — RFC-4180 CSV Evidence Ledger Parser & Mapper (WP15B / WP27)
 *
 * Converts user-pasted or uploaded CSV files into normalized `LedgerRecordInput[]`
 * accepted by `LedgerService` with zero partial imports:
 * - Supports UTF-8 BOM (Excel exports), quoted fields with embedded commas or
 *   newlines, escaped `""` quotes, and both LF / CRLF line endings.
 * - Supports two record schemas in one unified CSV pipeline:
 *   1. Pull Request / Change CSV (`changeId`, `repository`, `title`,
 *      `changedPaths`, `linkedJiraKeys`, `approvals`, `checks`, `mergedAt`,
 *      `exceptionId`, `author`, `sourceUrl`).
 *   2. Generic / Access Review CSV (`kind=ledger` or `recordType` + `subject` +
 *      `occurredAt`, mapping all extra columns cleanly into `attributes`, e.g.
 *      for C5 90-day System Access Reviews).
 * - Preserves four-outcome fidelity on `approvals`:
 *   - Blank cell -> `undefined` (approval evidence absent -> `unknown` in R10/R11)
 *   - `none` or `[]` -> `[]` (explicitly zero approvals -> `fail` in R10)
 *   - `reviewer|group|isoTimestamp; ...` -> structured `ChangeApproval[]`
 */

import {
  MAX_LEDGER_IMPORT_BYTES,
  MAX_LEDGER_IMPORT_RECORDS,
  type ChangeRecordInput,
  type GenericLedgerRecordInput,
  type LedgerRecordInput,
} from './ledger';

// ============================================================================
// 1. Public Types
// ============================================================================

export interface CsvRowIssue {
  /** 1-based row number in the CSV (row 1 = header, first data row = 2). */
  rowNumber: number;
  message: string;
}

export interface CsvParseResult {
  ok: boolean;
  headers: string[];
  records: LedgerRecordInput[];
  issues: CsvRowIssue[];
  totalDataRows: number;
}

// ============================================================================
// 2. Low-Level RFC-4180 CSV Tokenizer
// ============================================================================

/**
 * Parse raw CSV text into a 2D array of string cells according to RFC-4180.
 * Strips optional UTF-8 BOM and skips completely blank trailing lines.
 */
export function parseRfc4180Csv(rawText: string): string[][] {
  const text = rawText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;

    if (inQuotes) {
      if (ch === '"') {
        const next = text[i + 1];
        if (next === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
      continue;
    }

    if (ch === ',') {
      row.push(cell);
      cell = '';
      continue;
    }

    if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      continue;
    }

    if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      continue;
    }

    cell += ch;
  }

  if (inQuotes) {
    throw new Error('Malformed CSV: unclosed quoted field at end of input.');
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  // Drop completely empty rows (e.g. trailing newline)
  return rows.filter((r) => r.some((c) => c.trim().length > 0));
}

// ============================================================================
// 3. Column & Field Parsing Helpers
// ============================================================================

function normalizeHeaderKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

function splitList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[;|]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Parse the `approvals` CSV cell while preserving three distinct states:
 * - blank -> `undefined` (unknown)
 * - `none` / `[]` / `0` -> `[]` (explicitly zero approvals -> fail)
 * - `alice|security-reviewers|2026-12-10T09:00:00Z; bob||2026-12-10T09:15:00Z`
 *   (or JSON array if user pasted JSON into the cell)
 */
function parseApprovalsCell(
  raw: string | undefined,
  rowNumber: number
): { value?: ChangeRecordInput['approvals']; error?: string } {
  if (raw === undefined) return { value: undefined };
  const trimmed = raw.trim();
  if (!trimmed) return { value: undefined };

  const lower = trimmed.toLowerCase();
  if (lower === 'none' || lower === '[]' || lower === '0') {
    return { value: [] };
  }

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return { value: parsed as ChangeRecordInput['approvals'] };
      }
    } catch {
      return {
        error: `Row ${rowNumber}: approvals JSON could not be parsed.`,
      };
    }
  }

  const entries = trimmed
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);

  const approvals: NonNullable<ChangeRecordInput['approvals']> = [];
  for (const entry of entries) {
    const parts = entry.split('|').map((p) => p.trim());
    const by = parts[0];
    if (!by) {
      return {
        error: `Row ${rowNumber}: approval entry "${entry}" is missing reviewer name.`,
      };
    }
    const group = parts[1] || undefined;
    const at = parts[2] || undefined;
    approvals.push({ by, group, at });
  }

  return { value: approvals };
}

/**
 * Parse the `checks` CSV cell:
 * - blank -> `undefined`
 * - `ci-security:pass; lint:pass` (or JSON array)
 */
function parseChecksCell(
  raw: string | undefined,
  rowNumber: number
): { value?: ChangeRecordInput['checks']; error?: string } {
  if (raw === undefined) return { value: undefined };
  const trimmed = raw.trim();
  if (!trimmed) return { value: undefined };

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return { value: parsed as ChangeRecordInput['checks'] };
      }
    } catch {
      return { error: `Row ${rowNumber}: checks JSON could not be parsed.` };
    }
  }

  const entries = trimmed
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);

  const checks: NonNullable<ChangeRecordInput['checks']> = [];
  for (const entry of entries) {
    const colonIdx = entry.lastIndexOf(':');
    if (colonIdx <= 0) {
      return {
        error: `Row ${rowNumber}: check "${entry}" must use "name:pass|fail|pending" format.`,
      };
    }
    const name = entry.slice(0, colonIdx).trim();
    const status = entry.slice(colonIdx + 1).trim().toLowerCase();
    if (status !== 'pass' && status !== 'fail' && status !== 'pending') {
      return {
        error: `Row ${rowNumber}: check "${name}" has invalid status "${status}" (expected pass, fail, or pending).`,
      };
    }
    checks.push({ name, status });
  }

  return { value: checks };
}

const RESERVED_GENERIC_KEYS = new Set<string>([
  'kind',
  'recordid',
  'sourceid',
  'recordtype',
  'subject',
  'system',
  'occurredat',
  'completedat',
  'reviewedat',
  'sourceurl',
  'capturedat',
  'displaytags',
]);

// ============================================================================
// 4. High-Level CSV-to-LedgerRecordInput Mapper
// ============================================================================

/**
 * Parse raw CSV text into typed `LedgerRecordInput[]` with row-level issue
 * diagnostics. Never returns partial records if any row has an error.
 */
export function parseLedgerCsv(csvText: string): CsvParseResult {
  const rawBytes = Buffer.byteLength(csvText ?? '', 'utf8');
  if (rawBytes === 0) {
    return {
      ok: false,
      headers: [],
      records: [],
      issues: [{ rowNumber: 1, message: 'CSV payload cannot be empty.' }],
      totalDataRows: 0,
    };
  }
  if (rawBytes > MAX_LEDGER_IMPORT_BYTES) {
    return {
      ok: false,
      headers: [],
      records: [],
      issues: [
        {
          rowNumber: 1,
          message: `CSV payload exceeds the ${Math.round(MAX_LEDGER_IMPORT_BYTES / 1024)} KiB safety limit.`,
        },
      ],
      totalDataRows: 0,
    };
  }

  let table: string[][];
  try {
    table = parseRfc4180Csv(csvText);
  } catch (err) {
    return {
      ok: false,
      headers: [],
      records: [],
      issues: [
        {
          rowNumber: 1,
          message: err instanceof Error ? err.message : String(err),
        },
      ],
      totalDataRows: 0,
    };
  }

  if (table.length < 2) {
    return {
      ok: false,
      headers: table[0] ?? [],
      records: [],
      issues: [
        {
          rowNumber: 1,
          message: 'CSV must include a header row and at least one data row.',
        },
      ],
      totalDataRows: 0,
    };
  }

  const rawHeaders = table[0]!.map((h) => h.trim());
  const normalizedHeaders = rawHeaders.map(normalizeHeaderKey);
  const dataRows = table.slice(1);

  if (dataRows.length > MAX_LEDGER_IMPORT_RECORDS) {
    return {
      ok: false,
      headers: rawHeaders,
      records: [],
      issues: [
        {
          rowNumber: 1,
          message: `CSV contains ${dataRows.length} rows, exceeding the ${MAX_LEDGER_IMPORT_RECORDS}-record batch limit.`,
        },
      ],
      totalDataRows: dataRows.length,
    };
  }

  const records: LedgerRecordInput[] = [];
  const issues: CsvRowIssue[] = [];

  for (let idx = 0; idx < dataRows.length; idx += 1) {
    const rowNumber = idx + 2; // 1-based line including header
    const cells = dataRows[idx]!;
    const byNorm = new Map<string, string>();
    const rawEntries: { originalHeader: string; normKey: string; value: string }[] = [];

    for (let col = 0; col < normalizedHeaders.length; col += 1) {
      const normKey = normalizedHeaders[col]!;
      const val = (cells[col] ?? '').trim();
      if (!normKey) continue;
      byNorm.set(normKey, val);
      rawEntries.push({
        originalHeader: rawHeaders[col]!,
        normKey,
        value: val,
      });
    }

    const get = (...aliases: string[]): string | undefined => {
      for (const alias of aliases) {
        const val = byNorm.get(normalizeHeaderKey(alias));
        if (val !== undefined && val.length > 0) return val;
      }
      return undefined;
    };

    const rawKind = (get('kind') ?? '').toLowerCase();
    const recordType = get('recordType');
    const isGenericRow =
      rawKind === 'ledger' ||
      (Boolean(recordType) && recordType!.toLowerCase() !== 'pull_request' && !get('changeId'));

    if (isGenericRow) {
      const subject = get('subject', 'system');
      const occurredAt = get('occurredAt', 'completedAt', 'reviewedAt');
      const finalRecordType = recordType || 'access_review';

      if (!subject) {
        issues.push({
          rowNumber,
          message: `Row ${rowNumber}: missing required "subject" (or "system") column.`,
        });
        continue;
      }
      if (!occurredAt) {
        issues.push({
          rowNumber,
          message: `Row ${rowNumber}: missing required "occurredAt" (or "completedAt") timestamp.`,
        });
        continue;
      }

      const attributes: Record<string, string | number | boolean | string[]> = {};
      for (const entry of rawEntries) {
        if (RESERVED_GENERIC_KEYS.has(entry.normKey)) continue;
        if (!entry.value) continue;
        const lowerVal = entry.value.toLowerCase();
        if (lowerVal === 'true') attributes[entry.originalHeader] = true;
        else if (lowerVal === 'false') attributes[entry.originalHeader] = false;
        else if (/^-?\d+(\.\d+)?$/.test(entry.value)) {
          attributes[entry.originalHeader] = Number(entry.value);
        } else {
          attributes[entry.originalHeader] = entry.value;
        }
      }

      const genericRecord: GenericLedgerRecordInput = {
        kind: 'ledger',
        recordId: get('recordId', 'sourceId'),
        recordType: finalRecordType,
        subject,
        occurredAt,
        attributes,
        sourceUrl: get('sourceUrl'),
        capturedAt: get('capturedAt'),
        displayTags: splitList(get('displayTags')).length
          ? splitList(get('displayTags'))
          : undefined,
      };
      records.push(genericRecord);
      continue;
    }

    // Change / Pull Request CSV row
    const changeId = get('changeId', 'sourceId', 'prId');
    const repository = get('repository', 'repo');
    const title = get('title', 'summary');

    if (!changeId || !repository || !title) {
      issues.push({
        rowNumber,
        message: `Row ${rowNumber}: pull_request row requires changeId, repository, and title.`,
      });
      continue;
    }

    const approvalsParsed = parseApprovalsCell(
      byNorm.get('approvals'),
      rowNumber
    );
    if (approvalsParsed.error) {
      issues.push({ rowNumber, message: approvalsParsed.error });
      continue;
    }

    const checksParsed = parseChecksCell(byNorm.get('checks'), rowNumber);
    if (checksParsed.error) {
      issues.push({ rowNumber, message: checksParsed.error });
      continue;
    }

    const changeRecord: ChangeRecordInput = {
      kind: 'change',
      changeId,
      repository,
      title,
      author: get('author'),
      changedPaths: splitList(get('changedPaths', 'paths')),
      linkedJiraKeys: splitList(get('linkedJiraKeys', 'jiraKeys')),
      approvals: approvalsParsed.value,
      checks: checksParsed.value,
      mergedAt: get('mergedAt'),
      exceptionId: get('exceptionId'),
      sourceUrl: get('sourceUrl'),
      capturedAt: get('capturedAt'),
      displayTags: splitList(get('displayTags')).length
        ? splitList(get('displayTags'))
        : undefined,
    };

    records.push(changeRecord);
  }

  return {
    ok: issues.length === 0 && records.length > 0,
    headers: rawHeaders,
    records: issues.length === 0 ? records : [],
    issues,
    totalDataRows: dataRows.length,
  };
}