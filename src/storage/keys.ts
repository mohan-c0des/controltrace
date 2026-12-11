/**
 * ControlTrace v3 — Tenant-Isolated Storage Keys & KV Abstraction (WP05A)
 *
 * Implements Sections 7.6, 8.4, and 13 (Layer 2 Tenant Isolation & Layer 8 Safe Failure):
 * 1. Deterministic, strictly validated tenant-namespaced key builders (`ct:{siteId}:...`).
 *    No tenant data may ever be written to a global key.
 * 2. Strict enforcement of Atlassian `@forge/kvs` constraints:
 *    - Key length <= 500 characters
 *    - Allowed key charset `/^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/`
 *    - Value byte limit guarded at 220 KiB (safe headroom under Forge's 240 KiB cap)
 * 3. `KvStore` interface with two interchangeable backends:
 *    - `InMemoryKvStore` (deep-clones JSON on read/write for faithful offline tests)
 *    - `createForgeKvStore` (thin, fail-closed wrapper around `@forge/kvs`)
 */

// ============================================================================
// 1. Forge KVS Limits & Validation Constants
// ============================================================================

export const FORGE_KVS_MAX_KEY_LENGTH = 500;

/**
 * Guard value writes at 220 KiB UTF-8 bytes so we fail loudly before hitting
 * Forge's hard 240 KiB per-key value limit (evidence is chunked in `repo.ts`).
 */
export const FORGE_KVS_SAFE_VALUE_BYTES = 220 * 1024;

const FORGE_KVS_KEY_RE = /^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._#-]+$/;
const YYYYMM_RE = /^\d{6}$/;

export class StorageError extends Error {
  public readonly code: 'invalid_key' | 'value_too_large' | 'backend_error';

  constructor(
    code: 'invalid_key' | 'value_too_large' | 'backend_error',
    message: string,
    cause?: unknown
  ) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

// ============================================================================
// 2. Key Segment Sanitization & Tenant-Scoped Key Builders (Section 8.4)
// ============================================================================

/**
 * Validate a single key segment (disallows colons, whitespace, and path traversal).
 */
export function assertValidKeySegment(raw: string, label: string): string {
  if (typeof raw !== 'string') {
    throw new StorageError('invalid_key', `Storage ${label} must be a string.`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160) {
    throw new StorageError(
      'invalid_key',
      `Storage ${label} must be between 1 and 160 characters.`
    );
  }
  if (!SAFE_SEGMENT_RE.test(trimmed)) {
    throw new StorageError(
      'invalid_key',
      `Storage ${label} "${trimmed}" contains disallowed characters.`
    );
  }
  return trimmed;
}

/**
 * Validate the tenant/installation site identifier (Forge `cloudId`).
 */
export function assertValidSiteId(siteId: string): string {
  return assertValidKeySegment(siteId, 'siteId');
}

/**
 * Validate a complete Forge KVS key before any read, write, or delete.
 */
export function assertValidKvsKey(key: string): string {
  if (!key || key.length > FORGE_KVS_MAX_KEY_LENGTH) {
    throw new StorageError(
      'invalid_key',
      `Storage key length (${key?.length ?? 0}) exceeds limit (${FORGE_KVS_MAX_KEY_LENGTH}).`
    );
  }
  if (!FORGE_KVS_KEY_RE.test(key)) {
    throw new StorageError(
      'invalid_key',
      `Storage key "${key}" contains characters unsupported by Forge KVS.`
    );
  }
  if (!key.startsWith('ct:')) {
    throw new StorageError(
      'invalid_key',
      `Storage key "${key}" violates tenant namespace prefix "ct:{siteId}:".`
    );
  }
  return key;
}

function buildTenantKey(siteId: string, ...segments: string[]): string {
  const validSite = assertValidSiteId(siteId);
  const validSegments = segments.map((seg, idx) =>
    assertValidKeySegment(seg, `segment[${idx}]`)
  );
  return assertValidKvsKey(`ct:${validSite}:${validSegments.join(':')}`);
}

function assertValidYearMonth(yyyymm: string): string {
  const trimmed = yyyymm.trim();
  if (!YYYYMM_RE.test(trimmed)) {
    throw new StorageError(
      'invalid_key',
      `Audit month "${yyyymm}" must match YYYYMM format.`
    );
  }
  return trimmed;
}

function formatSeq(seq: number): string {
  if (!Number.isInteger(seq) || seq < 0) {
    throw new StorageError(
      'invalid_key',
      `Sequence number "${seq}" must be a non-negative integer.`
    );
  }
  return String(seq).padStart(6, '0');
}

/**
 * Format an ISO-8601 timestamp into UTC `YYYYMM` for audit partitioning.
 */
export function toAuditYearMonth(isoTimestamp: string): string {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) {
    throw new StorageError(
      'invalid_key',
      `Invalid ISO timestamp "${isoTimestamp}" for audit month key.`
    );
  }
  const year = String(date.getUTCFullYear());
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}${month}`;
}

/**
 * Complete deterministic key builder catalogue aligned with Section 8.4.
 * Every tenant key is prefixed with `ct:{siteId}:` and accessed via strictly
 * consistent `get()` / `set()` calls (never eventually consistent `query()`).
 */
export const StorageKeys = {
  // Controls & version snapshots (F03)
  control(siteId: string, controlId: string): string {
    return buildTenantKey(siteId, 'control', controlId);
  },
  controlVersion(siteId: string, controlId: string, version: number): string {
    if (!Number.isInteger(version) || version < 1) {
      throw new StorageError('invalid_key', `Invalid control version "${version}".`);
    }
    return buildTenantKey(siteId, 'controlver', controlId, String(version));
  },
  controlIndex(siteId: string): string {
    return buildTenantKey(siteId, 'ctrlidx');
  },

  // Evaluations & newest-first index (Section 8.4)
  evaluation(siteId: string, controlId: string, evalId: string): string {
    return buildTenantKey(siteId, 'eval', controlId, evalId);
  },
  evaluationIndex(siteId: string, controlId: string): string {
    return buildTenantKey(siteId, 'evalidx', controlId);
  },
  evaluationDetailChunk(
    siteId: string,
    evalId: string,
    part: 'checks' | 'rollups' | 'findings',
    chunk: number
  ): string {
    if (!Number.isInteger(chunk) || chunk < 0) {
      throw new StorageError(
        'invalid_key',
        `Invalid evaluation detail chunk index "${chunk}".`
      );
    }
    return buildTenantKey(siteId, 'evalpart', evalId, part, String(chunk));
  },

  // Chunked normalized evidence per evaluation (Section 7.6 & 8.4)
  evidenceManifest(siteId: string, evalId: string): string {
    return buildTenantKey(siteId, 'evidencemeta', evalId);
  },
  evidenceChunk(siteId: string, evalId: string, chunk: number): string {
    if (!Number.isInteger(chunk) || chunk < 0) {
      throw new StorageError('invalid_key', `Invalid evidence chunk index "${chunk}".`);
    }
    return buildTenantKey(siteId, 'evidence', evalId, String(chunk));
  },

  // Evidence Ledger (F11)
  ledgerRecord(siteId: string, ledgerId: string, recordId: string): string {
    return buildTenantKey(siteId, 'ledger', ledgerId, recordId);
  },
  ledgerIndex(siteId: string, ledgerId: string): string {
    return buildTenantKey(siteId, 'ledgeridx', ledgerId);
  },
  ledgerCatalog(siteId: string): string {
    return buildTenantKey(siteId, 'ledgercat');
  },

  // Triage decisions (F07)
  triage(siteId: string, controlId: string, findingKey: string): string {
    return buildTenantKey(siteId, 'triage', controlId, findingKey);
  },
  triageIndex(siteId: string, controlId: string): string {
    return buildTenantKey(siteId, 'triageidx', controlId);
  },

  // Exceptions (F13)
  exception(siteId: string, exceptionId: string): string {
    return buildTenantKey(siteId, 'exception', exceptionId);
  },
  exceptionIndex(siteId: string): string {
    return buildTenantKey(siteId, 'excidx');
  },

  // Write action idempotency & two-step draft repair plans (F08 & MCP)
  action(siteId: string, idemKey: string): string {
    return buildTenantKey(siteId, 'action', idemKey);
  },
  draftPlan(siteId: string, planId: string): string {
    return buildTenantKey(siteId, 'draft', planId);
  },
  evidencePageLink(siteId: string, controlId: string): string {
    return buildTenantKey(siteId, 'evpage', controlId);
  },

  // Audit trail partitioned by YYYYMM (F14)
  auditEvent(siteId: string, yyyymm: string, seq: number): string {
    return buildTenantKey(siteId, 'audit', assertValidYearMonth(yyyymm), formatSeq(seq));
  },
  auditMonthCounter(siteId: string, yyyymm: string): string {
    return buildTenantKey(siteId, 'auditseq', assertValidYearMonth(yyyymm));
  },
  auditMonthsIndex(siteId: string): string {
    return buildTenantKey(siteId, 'auditmonths');
  },

  // Sample Pack manifest (Section 11)
  packManifest(siteId: string, packId: string): string {
    return buildTenantKey(siteId, 'pack', packId, 'manifest');
  },

  // Async evaluation & pack install jobs (Section 7.3)
  job(siteId: string, jobId: string): string {
    return buildTenantKey(siteId, 'job', jobId);
  },
  jobControlLock(siteId: string, controlId: string): string {
    return buildTenantKey(siteId, 'joblock', controlId);
  },

  // Stale-evidence marker (P1 F18)
  staleMarker(siteId: string, controlId: string): string {
    return buildTenantKey(siteId, 'stale', controlId);
  },
} as const;

// ============================================================================
// 3. Value Byte-Size Guard & KvStore Interface
// ============================================================================

/**
 * Serialize a value to JSON and verify its UTF-8 byte size is safely below
 * Forge KVS's 240 KiB limit.
 */
export function serializeAndCheckValueSize(key: string, value: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch (err) {
    throw new StorageError(
      'backend_error',
      `Failed to serialize storage value for key "${key}".`,
      err
    );
  }

  if (serialized === undefined) {
    throw new StorageError(
      'backend_error',
      `Cannot store undefined value at key "${key}". Use delete() instead.`
    );
  }

  const byteLen = Buffer.byteLength(serialized, 'utf8');
  if (byteLen > FORGE_KVS_SAFE_VALUE_BYTES) {
    throw new StorageError(
      'value_too_large',
      `Value for key "${key}" is ${byteLen} bytes, exceeding the safe ${FORGE_KVS_SAFE_VALUE_BYTES}-byte chunk limit.`
    );
  }

  return serialized;
}

export interface KvStore {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
}

// ============================================================================
// 4. InMemoryKvStore (Faithful JSON-Cloned Backend for Tests)
// ============================================================================

export class InMemoryKvStore implements KvStore {
  private readonly store = new Map<string, string>();

  async get<T>(key: string): Promise<T | undefined> {
    assertValidKvsKey(key);
    const raw = this.store.get(key);
    if (raw === undefined) return undefined;
    return JSON.parse(raw) as T;
  }

  async set<T>(key: string, value: T): Promise<void> {
    assertValidKvsKey(key);
    const serialized = serializeAndCheckValueSize(key, value);
    this.store.set(key, serialized);
  }

  async delete(key: string): Promise<void> {
    assertValidKvsKey(key);
    this.store.delete(key);
  }

  /** Inspection helper strictly for tests. */
  public keys(): string[] {
    return Array.from(this.store.keys()).sort();
  }

  /** Inspection helper strictly for tests. */
  public size(): number {
    return this.store.size;
  }
}

// ============================================================================
// 5. ForgeKvStore (Fail-Closed Wrapper Over `@forge/kvs`)
// ============================================================================

/**
 * Structural subset of `@forge/kvs`'s `kvs` object so the wrapper can be
 * verified against fake/recorded bindings in Node tests and directly bound to
 * `import { kvs } from '@forge/kvs'` in Forge resolvers.
 */
export interface ForgeKvsLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Create a strictly validated, fail-closed `KvStore` backed by `@forge/kvs`.
 */
export function createForgeKvStore(forgeKvs: ForgeKvsLike): KvStore {
  return {
    async get<T>(key: string): Promise<T | undefined> {
      assertValidKvsKey(key);
      try {
        const value = await forgeKvs.get<T>(key);
        return value === undefined || value === null ? undefined : value;
      } catch (err) {
        throw new StorageError(
          'backend_error',
          `Forge KVS get failed for key "${key}".`,
          err
        );
      }
    },

    async set<T>(key: string, value: T): Promise<void> {
      assertValidKvsKey(key);
      serializeAndCheckValueSize(key, value);
      try {
        await forgeKvs.set(key, value);
      } catch (err) {
        throw new StorageError(
          'backend_error',
          `Forge KVS set failed for key "${key}".`,
          err
        );
      }
    },

    async delete(key: string): Promise<void> {
      assertValidKvsKey(key);
      try {
        await forgeKvs.delete(key);
      } catch (err) {
        throw new StorageError(
          'backend_error',
          `Forge KVS delete failed for key "${key}".`,
          err
        );
      }
    },
  };
}