/**
 * ControlTrace v3 — CSV Ledger Import & C5 Access Review Tests (WP15B)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateControl } from '../../src/domain/evaluator';
import type { Control } from '../../src/domain/types';
import type { KvStore } from '../../src/storage/keys';
import { createRepositories } from '../../src/storage/repo';
import { AuditService } from '../../src/services/core';
import { LedgerService } from '../../src/services/ledger';
import { parseLedgerCsv } from '../../src/services/ledgerCsv';

class TestKvStore implements KvStore {
  private readonly map = new Map<string, string>();

  public async get<T = unknown>(key: string): Promise<T | undefined> {
    const raw = this.map.get(key);
    if (raw === undefined) return undefined;
    return JSON.parse(raw) as T;
  }

  public async set(key: string, value: unknown): Promise<void> {
    this.map.set(key, JSON.stringify(value));
  }

  public async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

describe('WP15B — CSV Evidence Ledger Parser & C5 Access Review', () => {
  it('parses pull_request CSV preserving four-outcome approval fidelity (approved vs none vs absent)', () => {
    const csv = [
      '\uFEFFchangeId,repository,title,changedPaths,linkedJiraKeys,approvals,checks,mergedAt',
      'PR-301,identity-service,"Harden OAuth, callback",auth/oauth.ts;identity/session.ts,SEC-10,"priya|security-reviewers|2026-12-10T08:00:00Z",ci-security:pass,2026-12-10T09:00:00Z',
      'PR-302,identity-service,Bypass login check,auth/login.ts,SEC-11,none,ci-security:fail,2026-12-10T09:30:00Z',
      'PR-303,identity-service,Missing approval metadata,auth/token.ts,SEC-12,,,2026-12-10T10:00:00Z',
    ].join('\r\n');

    const parsed = parseLedgerCsv(csv);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.records.length, 3);

    const [r1, r2, r3] = parsed.records;
    assert.equal(r1?.kind, 'change');
    if (r1?.kind === 'change') {
      assert.equal(r1.title, 'Harden OAuth, callback');
      assert.deepEqual(r1.changedPaths, ['auth/oauth.ts', 'identity/session.ts']);
      assert.equal(r1.approvals?.length, 1);
      assert.equal(r1.approvals?.[0]?.by, 'priya');
      assert.equal(r1.approvals?.[0]?.group, 'security-reviewers');
    }

    // "none" -> [] (fail)
    if (r2?.kind === 'change') {
      assert.deepEqual(r2.approvals, []);
      assert.equal(r2.checks?.[0]?.status, 'fail');
    }

    // blank -> undefined (unknown)
    if (r3?.kind === 'change') {
      assert.equal(r3.approvals, undefined);
      assert.equal(r3.checks, undefined);
    }
  });

  it('rejects malformed CSV atomically with 1-based row numbers', () => {
    const csv = [
      'changeId,repository,title,checks',
      'PR-401,identity-service,Valid row,ci-security:pass',
      'PR-402,,Missing repo,ci-security:pass',
      'PR-403,identity-service,Bad check,ci-security:maybe',
    ].join('\n');

    const parsed = parseLedgerCsv(csv);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.records.length, 0);
    assert.equal(parsed.issues.length, 2);
    assert.equal(parsed.issues[0]?.rowNumber, 3);
    assert.equal(parsed.issues[1]?.rowNumber, 4);
  });

  it('imports C5 access_review CSV through LedgerService and evaluates 90-day freshness deterministically', async () => {
    const kvStore = new TestKvStore();
    const repos = createRepositories(kvStore, 'site-c5');
    const audit = new AuditService(repos, () => '2026-12-20T00:00:00Z');
    const ledger = new LedgerService(repos, audit, () => '2026-12-20T00:00:00Z');

    const csv = [
      'kind,recordId,recordType,subject,occurredAt,reviewer,status',
      'ledger,ar-prod-aws,access_review,prod-aws,2026-11-15T00:00:00Z,ciso-team,completed',
      'ledger,ar-prod-db,access_review,prod-postgres,2026-06-01T00:00:00Z,ciso-team,completed',
      'ledger,ar-sso-idp,access_review,okta-idp,2026-12-01T00:00:00Z,,completed',
    ].join('\n');

    const res = await ledger.importCsv(
      { ledgerId: 'q4-access-reviews', csvText: csv },
      'sec-manager'
    );

    assert.equal(res.importedCount, 3);
    assert.equal(res.mode, 'imported');

    const c5Control: Control = {
      id: 'ctl_c5_access_reviews',
      name: 'In-scope systems have quarterly access reviews (90 days)',
      statement:
        'Every in-scope system must have a completed access review with a named reviewer within the last 90 days.',
      severity: 'high',
      reviewWindowDays: 90,
      scope: {
        ledger: { recordTypes: ['access_review'] },
        maxRecords: 200,
      },
      rules: {
        op: 'all',
        children: [
          {
            id: 'r07_ar_fresh',
            type: 'freshness',
            label: 'Access review completed within 90 days',
            severity: 'high',
            appliesTo: 'ledger',
            params: { dateField: 'occurredAt', maxAgeDays: 90 },
          },
          {
            id: 'r01_ar_reviewer',
            type: 'field_required',
            label: 'Access review has a named reviewer',
            severity: 'medium',
            appliesTo: 'ledger',
            params: { field: 'reviewer' },
          },
        ],
      },
      exceptionPolicy: {
        allowExceptions: true,
        requireDistinctApprover: true,
        maxDurationDays: 30,
        expiringSoonDays: 14,
      },
      allowEmptyPopulation: false,
      createdAt: '2026-12-20T00:00:00Z',
      updatedAt: '2026-12-20T00:00:00Z',
      version: 1,
    };

    const allEvidence = await repos.ledger.listAll();
    const evalResult = evaluateControl(c5Control, allEvidence, {
      now: '2026-12-20T00:00:00Z',
      evaluatedBy: 'sec-manager',
      collection: {
        sources: [
          {
            system: 'ledger',
            mode: 'imported',
            matched: allEvidence.length,
            collected: allEvidence.length,
            pagesRead: 1,
            truncated: false,
            capturedAt: '2026-12-20T00:00:00Z',
          },
        ],
        errors: [],
        truncated: false,
      },
      triage: {},
      exceptions: [],
    });

    // prod-aws passes both; prod-postgres fails freshness (>90d); okta-idp fails reviewer field_required
    assert.equal(evalResult.scopeSummary.evaluated, 3);
    assert.equal(evalResult.counts.passed, 1);
    assert.equal(evalResult.counts.failed, 2);
    assert.equal(evalResult.state, 'degraded');
    assert.equal(evalResult.confidence, 'moderate');
  });
});