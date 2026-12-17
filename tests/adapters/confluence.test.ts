/**
 * ControlTrace v3 — Confluence REST v2 Client, Adapter & Publisher Tests (WP10B)
 *
 * Verifies WP10 acceptance criteria (Sections 7.1, 8.2, 10 F09 & C3):
 * 1. Client validation (`assertValidSpaceKey`, `assertValidConfluenceId`,
 *    `extractConfluenceNextCursor`), Forge route namespace guard, HTTP 429
 *    read retries, and non-retryable write safety.
 * 2. Page normalization, `owner:<name>` label extraction, bounded excerpt
 *    stripping, and `fieldsReadable.labels = false` -> `unknown` (never fail).
 * 3. Multi-page cursor pagination (`_links.next`), `maxRecords` truncation
 *    enforcement, and HTTP 403 fail-closed behavior (`blocked`, `unknown`).
 * 4. End-to-end live `C3` Policy Freshness & Ownership evaluation via
 *    `EvaluationService` + `createConfluenceCollector`, including Confluence
 *    page update -> live Recheck diff.
 * 5. XSS/XML-injection-safe Storage Format XHTML rendering and Recheck History
 *    preservation across updates.
 * 6. Idempotent `ConfluenceEvidenceService` create -> reuse -> update-append,
 *    404 deleted-page recovery, `discoverConfluenceMetadata`, and WP08
 *    `RemediationService` repair-plan hook integration.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ConfluenceClient,
  assertValidConfluenceId,
  assertValidSpaceKey,
  createForgeConfluenceTransport,
  extractConfluenceNextCursor,
  type ConfluencePageDto,
  type ConfluenceSpaceDto,
  type ConfluenceTransport,
  type ConfluenceTransportRequest,
  type ConfluenceTransportResponse,
} from '../../src/integrations/confluenceClient';
import {
  ConfluenceEvidenceService,
  buildUpdatedEvidenceReportHtml,
  collectConfluenceEvidence,
  createConfluenceCollector,
  discoverConfluenceMetadata,
  escapeConfluenceXhtml,
  normalizeConfluencePage,
  renderEvidenceReportStorageHtml,
  stripStorageHtmlToExcerpt,
} from '../../src/adapters/confluence';
import { evaluateControl } from '../../src/domain/evaluator';
import type { Control } from '../../src/domain/types';
import { InMemoryKvStore } from '../../src/storage/keys';
import { createRepositories } from '../../src/storage/repo';
import {
  createCoreServices,
  type CreateControlInput,
} from '../../src/services/core';
import { EvaluationService } from '../../src/services/evaluation';
import { createGovernanceServices } from '../../src/services/remediation';
import { buildToolDataProvider } from '../../src/resolvers/index';
import { createToolHandlers } from '../../src/tools/contract';

const SITE_ID = 'site-wp10-confluence';
const SITE_URL = 'https://mohanonnly.atlassian.net';
const NOW = '2026-12-18T10:00:00.000Z';

// ============================================================================
// 1. Mock Transport & Recorded Confluence REST v2 Helpers
// ============================================================================

function jsonResponse(
  status: number,
  body: unknown,
  headersMap: Record<string, string> = {}
): ConfluenceTransportResponse {
  const lowerHeaders = new Map<string, string>(
    Object.entries(headersMap).map(([k, v]) => [k.toLowerCase(), v])
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name: string): string | null {
        return lowerHeaders.get(name.toLowerCase()) ?? null;
      },
    },
    async text(): Promise<string> {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

function makeSpace(overrides: Partial<ConfluenceSpaceDto> = {}): ConfluenceSpaceDto {
  return {
    id: overrides.id ?? '65827',
    key: overrides.key ?? 'SD',
    name: overrides.name ?? 'Security Documentation',
    type: overrides.type ?? 'global',
    status: overrides.status ?? 'current',
    _links: overrides._links ?? { webui: '/spaces/SD' },
  };
}

function makePage(overrides: Partial<ConfluencePageDto> = {}): ConfluencePageDto {
  const id = overrides.id ?? '1179650';
  return {
    id,
    status: overrides.status ?? 'current',
    title: overrides.title ?? 'Security & Vulnerability Policy',
    spaceId: overrides.spaceId ?? '65827',
    authorId: overrides.authorId ?? 'acc-mohan',
    ownerId: 'ownerId' in overrides ? overrides.ownerId : 'acc-mohan',
    createdAt: overrides.createdAt ?? '2026-01-10T09:00:00.000Z',
    version: overrides.version ?? {
      number: 3,
      createdAt: '2026-11-20T10:00:00.000Z',
      authorId: 'acc-mohan',
    },
    body: overrides.body ?? {
      storage: {
        representation: 'storage',
        value: '<p>All critical security issues must be remediated within 14 days.</p>',
      },
    },
    _links: overrides._links ?? {
      webui: `/spaces/SD/pages/${id}/Security+Policy`,
    },
  };
}

function makeC3ControlInput(
  overrides: Partial<CreateControlInput> = {}
): CreateControlInput {
  return {
    id: overrides.id ?? 'ctl_c3_policy_freshness',
    name: overrides.name ?? 'Security policies have named owners and annual review',
    statement:
      overrides.statement ??
      'Every Confluence page labeled "security-policy" in space SD must have an owner:<name> label and be updated within 365 days.',
    owner: 'sec-governance',
    severity: 'high',
    reviewWindowDays: 30,
    scope: overrides.scope ?? {
      confluence: { spaceKeys: ['SD'], labels: ['security-policy'] },
      maxRecords: 200,
    },
    rules: overrides.rules ?? {
      op: 'all',
      children: [
        {
          id: 'r02_policy_owner',
          type: 'owner_required',
          label: 'Policy has an owner label',
          severity: 'high',
          appliesTo: 'confluence_page',
          params: { ownerField: 'ownerLabel' },
        },
        {
          id: 'r07_policy_fresh',
          type: 'freshness',
          label: 'Policy reviewed within 365 days',
          severity: 'medium',
          appliesTo: 'confluence_page',
          params: { dateField: 'lastUpdatedAt', maxAgeDays: 365 },
        },
      ],
    },
    allowEmptyPopulation: false,
  };
}

// ============================================================================
// 2. Client Validators, Route Guard & Retry Semantics
// ============================================================================

test('ConfluenceClient validates IDs/keys, guards route namespace, retries 429 on reads, and never retries writes', async () => {
  assert.equal(assertValidSpaceKey('SD'), 'SD');
  assert.equal(assertValidSpaceKey('~personal_1'), '~personal_1');
  assert.throws(() => assertValidSpaceKey('SD/../../etc'), /Invalid Confluence space key/i);

  assert.equal(assertValidConfluenceId('1179650', 'pageId'), '1179650');
  assert.throws(() => assertValidConfluenceId('abc-123', 'pageId'), /Invalid Confluence pageId/i);

  assert.equal(
    extractConfluenceNextCursor('/wiki/api/v2/spaces/65827/pages?limit=50&cursor=eyJpZCI6Mn0%3D'),
    'eyJpZCI6Mn0='
  );
  assert.equal(extractConfluenceNextCursor(undefined), undefined);

  const forgeTransport = createForgeConfluenceTransport({
    api: {
      asUser: () => ({
        requestConfluence: async () => jsonResponse(200, {}),
      }),
    },
    assumeTrustedRoute: (p) => p,
  });

  await assert.rejects(
    () => forgeTransport.request({ method: 'GET', path: 'https://evil.example/leak' }),
    /Blocked Confluence request outside/i
  );

  const sleepCalls: number[] = [];
  const requests: ConfluenceTransportRequest[] = [];
  let listSpaceAttempts = 0;

  const transport: ConfluenceTransport = {
    async request(req: ConfluenceTransportRequest): Promise<ConfluenceTransportResponse> {
      requests.push(req);
      if (req.method === 'GET' && req.path.startsWith('/wiki/api/v2/spaces')) {
        listSpaceAttempts += 1;
        if (listSpaceAttempts === 1) {
          return jsonResponse(429, { message: 'Rate limited' }, { 'Retry-After': '1' });
        }
        return jsonResponse(200, { results: [makeSpace()], _links: { base: `${SITE_URL}/wiki` } });
      }
      if (req.method === 'POST' && req.path === '/wiki/api/v2/pages') {
        return jsonResponse(503, { message: 'Temporary Confluence write outage' });
      }
      return jsonResponse(404, { message: 'Not found' });
    },
  };

  const client = new ConfluenceClient({
    transport,
    siteBaseUrl: SITE_URL,
    maxRetries: 2,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
  });

  const spaces = await client.listSpaces({ keys: ['SD'] });
  assert.equal(spaces.results.length, 1);
  assert.deepEqual(sleepCalls, [1000]);

  const beforeWrites = requests.length;
  await assert.rejects(
    () =>
      client.createPage({
        spaceId: '65827',
        title: 'ControlTrace Evidence',
        storageHtml: '<p>Test</p>',
      }),
    /HTTP 503/
  );
  assert.equal(requests.length - beforeWrites, 1, 'POST createPage must never retry');
});

// ============================================================================
// 3. Normalization, Excerpt Stripping & fieldsReadable -> unknown
// ============================================================================

test('normalizeConfluencePage extracts ownerLabel, strips XHTML excerpts, and flags unreadable labels as unknown', () => {
  const excerpt = stripStorageHtmlToExcerpt(
    '<h2>Policy &amp; Scope</h2><p>Auth &lt;changes&gt; require &quot;review&quot;.</p>'
  );
  assert.equal(excerpt, 'Policy & Scope Auth <changes> require "review".');

  const normGood = normalizeConfluencePage(makePage(), {
    spaceKey: 'SD',
    capturedAt: NOW,
    labels: ['security-policy', 'owner:sec-lead'],
    labelsReadable: true,
    sourceUrl: `${SITE_URL}/wiki/spaces/SD/pages/1179650`,
  });
  assert.equal(normGood.id, 'confluence:1179650');
  assert.equal(normGood.provenance.mode, 'live');
  assert.equal(normGood.ownerLabel, 'sec-lead');
  assert.equal(normGood.fieldsReadable?.labels, true);
  assert.equal(normGood.fieldsReadable?.ownerLabel, true);

  // When labels fail to load, ownerLabel must be marked unreadable -> evaluator returns unknown (not fail)
  const normUnreadable = normalizeConfluencePage(makePage({ id: '1179651' }), {
    spaceKey: 'SD',
    capturedAt: NOW,
    labels: [],
    labelsReadable: false,
  });
  assert.equal(normUnreadable.fieldsReadable?.labels, false);
  assert.equal(normUnreadable.fieldsReadable?.ownerLabel, false);

  const control: Control = {
    id: 'ctl_c3_unreadable',
    name: 'Policy owner check',
    statement: 'Policies must have an owner label.',
    severity: 'high',
    reviewWindowDays: 30,
    scope: { confluence: { spaceKeys: ['SD'] }, maxRecords: 50 },
    rules: {
      op: 'all',
      children: [
        {
          id: 'r_owner',
          type: 'owner_required',
          label: 'Owner label set',
          severity: 'high',
          appliesTo: 'confluence_page',
          params: { ownerField: 'ownerLabel' },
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
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
  };

  const evalRes = evaluateControl(control, [normUnreadable], {
    now: NOW,
    evaluatedBy: 'acc-mohan',
    collection: { sources: [], errors: [], truncated: false },
    triage: {},
    exceptions: [],
  });
  assert.equal(evalRes.checks[0]?.status, 'unknown');
  assert.equal(evalRes.state, 'insufficient_evidence');
});

// ============================================================================
// 4. Cursor Pagination, Truncation Cap & HTTP 403 Fail-Closed
// ============================================================================

test('collectConfluenceEvidence paginates via cursor, reports truncation cap, and fails closed on HTTP 403', async () => {
  const space = makeSpace();
  const pages = [
    makePage({ id: '1001', title: 'Policy 1' }),
    makePage({ id: '1002', title: 'Policy 2' }),
    makePage({ id: '1003', title: 'Policy 3' }),
    makePage({ id: '1004', title: 'Policy 4' }),
  ];

  const pagedTransport: ConfluenceTransport = {
    async request(req: ConfluenceTransportRequest): Promise<ConfluenceTransportResponse> {
      if (req.path.startsWith('/wiki/api/v2/spaces?')) {
        return jsonResponse(200, { results: [space], _links: { base: `${SITE_URL}/wiki` } });
      }
      if (req.path.startsWith('/wiki/api/v2/spaces/65827/pages?')) {
        if (!req.path.includes('cursor=')) {
          return jsonResponse(200, {
            results: pages.slice(0, 2),
            _links: {
              base: `${SITE_URL}/wiki`,
              next: '/wiki/api/v2/spaces/65827/pages?limit=2&cursor=page2',
            },
          });
        }
        return jsonResponse(200, {
          results: pages.slice(2, 4),
          _links: {
            base: `${SITE_URL}/wiki`,
            next: '/wiki/api/v2/spaces/65827/pages?limit=2&cursor=page3',
          },
        });
      }
      if (req.path.includes('/labels')) {
        return jsonResponse(200, {
          results: [{ name: 'security-policy' }, { name: 'owner:sec-team' }],
        });
      }
      return jsonResponse(404, { message: `Unexpected ${req.path}` });
    },
  };

  const client = new ConfluenceClient({
    transport: pagedTransport,
    siteBaseUrl: SITE_URL,
    sleep: async () => {},
  });

  // Cap at 3 records across 2 pages -> truncated: true
  const collected = await collectConfluenceEvidence(client, {
    scope: { spaceKeys: ['SD'], labels: ['security-policy'] },
    maxRecords: 3,
    pageSize: 2,
    capturedAt: NOW,
    siteBaseUrl: SITE_URL,
  });

  assert.equal(collected.errors.length, 0);
  assert.equal(collected.truncated, true);
  assert.equal(collected.evidence.length, 3);
  assert.equal(collected.stats.pagesRead, 2);
  assert.ok(collected.stats.matched >= 4);

  // HTTP 403 on space page list -> fail closed with 0 partial records
  const forbiddenTransport: ConfluenceTransport = {
    async request(req: ConfluenceTransportRequest): Promise<ConfluenceTransportResponse> {
      if (req.path.startsWith('/wiki/api/v2/spaces?')) {
        return jsonResponse(200, { results: [space] });
      }
      return jsonResponse(403, {
        errors: [{ title: 'Forbidden', detail: 'Missing read:page:confluence scope' }],
      });
    },
  };
  const forbiddenClient = new ConfluenceClient({
    transport: forbiddenTransport,
    siteBaseUrl: SITE_URL,
    sleep: async () => {},
  });

  const blockedCol = await collectConfluenceEvidence(forbiddenClient, {
    scope: { spaceKeys: ['SD'] },
    capturedAt: NOW,
  });
  assert.equal(blockedCol.evidence.length, 0);
  assert.equal(blockedCol.errors[0]?.kind, 'permission_denied');
});

// ============================================================================
// 5. End-to-End Live C3 Evaluation + Confluence Edit -> Recheck Diff
// ============================================================================

test('C3 Policy Freshness & Ownership evaluates live Confluence pages and updates cleanly on Recheck', async () => {
  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  let tick = Date.parse(NOW);
  const clock = () => {
    tick += 1000;
    return new Date(tick).toISOString();
  };

  let policy2Labels = ['security-policy']; // Missing owner:<name> initially
  let policy2UpdatedAt = '2024-01-01T10:00:00.000Z'; // > 365 days stale initially

  const transport: ConfluenceTransport = {
    async request(req: ConfluenceTransportRequest): Promise<ConfluenceTransportResponse> {
      if (req.path.startsWith('/wiki/api/v2/spaces?')) {
        return jsonResponse(200, {
          results: [makeSpace()],
          _links: { base: `${SITE_URL}/wiki` },
        });
      }
      if (req.path.startsWith('/wiki/api/v2/spaces/65827/pages?')) {
        return jsonResponse(200, {
          results: [
            makePage({
              id: '2001',
              title: 'Vulnerability Management Policy',
              version: { number: 4, createdAt: '2026-11-15T10:00:00.000Z' },
            }),
            makePage({
              id: '2002',
              title: 'Access Control Policy',
              version: { number: 1, createdAt: policy2UpdatedAt },
            }),
            makePage({
              id: '2003',
              title: 'Team Meeting Notes (Out of Scope)',
              version: { number: 1, createdAt: '2023-01-01T10:00:00.000Z' },
            }),
          ],
          _links: { base: `${SITE_URL}/wiki` },
        });
      }
      if (req.path.includes('/pages/2001/labels')) {
        return jsonResponse(200, {
          results: [{ name: 'security-policy' }, { name: 'owner:sec-ops' }],
        });
      }
      if (req.path.includes('/pages/2002/labels')) {
        return jsonResponse(200, {
          results: policy2Labels.map((name) => ({ name })),
        });
      }
      if (req.path.includes('/pages/2003/labels')) {
        return jsonResponse(200, { results: [{ name: 'meeting-notes' }] });
      }
      return jsonResponse(404, { message: `Unhandled ${req.path}` });
    },
  };

  const confClient = new ConfluenceClient({
    transport,
    siteBaseUrl: SITE_URL,
    sleep: async () => {},
  });

  const core = createCoreServices(repos, clock);
  const c3 = await core.controls.create(makeC3ControlInput(), 'acc-mohan');

  const evalService = new EvaluationService({
    repos,
    audit: core.audit,
    confluenceCollector: createConfluenceCollector(confClient, SITE_URL),
    siteBaseUrl: SITE_URL,
    now: clock,
  });

  // Evaluation 1: Page 2003 excluded by label filter; 2001 passes; 2002 fails owner + freshness -> degraded
  const run1 = await evalService.startEvaluation({
    controlId: c3.id,
    actor: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });

  assert.equal(run1.evaluation?.scopeSummary.evaluated, 2);
  assert.equal(run1.evaluation?.counts.passed, 1);
  assert.equal(run1.evaluation?.counts.failed, 1);
  assert.equal(run1.evaluation?.state, 'degraded');
  assert.equal(run1.evaluation?.confidence, 'high');

  // Fix Page 2002 in Confluence (add owner label & update review timestamp) -> Recheck flips to ready_for_review!
  policy2Labels = ['security-policy', 'owner:iam-lead'];
  policy2UpdatedAt = '2026-12-17T09:00:00.000Z';

  const run2 = await evalService.startEvaluation({
    controlId: c3.id,
    actor: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });

  assert.equal(run2.evaluation?.state, 'ready_for_review');
  assert.equal(run2.evaluation?.confidence, 'high');
  assert.equal(run2.evaluation?.counts.passed, 2);
  assert.equal(run2.evaluation?.counts.failed, 0);
  assert.equal(run2.diff?.stateFrom, 'degraded');
  assert.equal(run2.diff?.stateTo, 'ready_for_review');
  assert.equal(run2.diff?.resolved.length, 2);

  // Also verify discoverConfluenceMetadata returns spaces and pages with URLs
  const meta = await discoverConfluenceMetadata(confClient, 'SD');
  assert.equal(meta.spaces.length, 1);
  assert.equal(meta.pages.length, 3);
  assert.ok(meta.pages[0]?.url?.startsWith(`${SITE_URL}/wiki/`));
});

// ============================================================================
// 6. XSS-Safe XHTML Rendering, Idempotent Publish -> Reuse -> Update & Repair Hook
// ============================================================================

test('ConfluenceEvidenceService escapes untrusted text, publishes idempotently, appends Recheck History, recovers on 404, and plugs into RemediationService', async () => {
  assert.equal(
    escapeConfluenceXhtml(`<script>alert("x")</script> & 'test'`),
    '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;test&#39;'
  );

  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  let tick = Date.parse(NOW);
  const clock = () => {
    tick += 1000;
    return new Date(tick).toISOString();
  };

  // Stateful mock Confluence server tracking pages, versions, and labels
  const storedPages = new Map<string, ConfluencePageDto>();
  const addedLabels: { pageId: string; names: string[] }[] = [];
  let nextPageId = 9001;
  let createCalls = 0;
  let updateCalls = 0;

  const space = makeSpace({ id: '65827', key: 'SD', name: 'Security Docs' });

  const transport: ConfluenceTransport = {
    async request(req: ConfluenceTransportRequest): Promise<ConfluenceTransportResponse> {
      if (req.method === 'GET' && req.path.startsWith('/wiki/api/v2/spaces?')) {
        return jsonResponse(200, { results: [space], _links: { base: `${SITE_URL}/wiki` } });
      }
      if (req.method === 'GET' && req.path.startsWith('/wiki/api/v2/spaces/65827/pages?')) {
        return jsonResponse(200, {
          results: [
            makePage({
              id: '3001',
              title: 'Security Policy <unsafe>',
              version: { number: 2, createdAt: '2026-12-10T10:00:00.000Z' },
            }),
          ],
          _links: { base: `${SITE_URL}/wiki` },
        });
      }
      if (req.method === 'GET' && req.path.includes('/pages/3001/labels')) {
        return jsonResponse(200, {
          results: [{ name: 'security-policy' }, { name: 'owner:sec-lead' }],
        });
      }
      if (req.method === 'POST' && req.path === '/wiki/api/v2/pages') {
        createCalls += 1;
        const body = req.body as {
          spaceId: string;
          title: string;
          body: { storage?: { value: string }; value?: string };
        };
        const id = String(nextPageId++);
        const html = (body.body as { value?: string })?.value ?? '';
        const dto: ConfluencePageDto = {
          id,
          spaceId: body.spaceId,
          title: body.title,
          status: 'current',
          version: { number: 1, createdAt: clock() },
          body: { storage: { representation: 'storage', value: html } },
          _links: { webui: `/spaces/SD/pages/${id}` },
        };
        storedPages.set(id, dto);
        return jsonResponse(200, dto);
      }
      if (req.method === 'GET' && req.path.startsWith('/wiki/api/v2/pages/')) {
        const match = req.path.match(/\/wiki\/api\/v2\/pages\/(\d+)/);
        const pageId = match?.[1] ?? '';
        const found = storedPages.get(pageId);
        if (!found) {
          return jsonResponse(404, { message: `Page ${pageId} not found` });
        }
        return jsonResponse(200, found);
      }
      if (req.method === 'PUT' && req.path.startsWith('/wiki/api/v2/pages/')) {
        updateCalls += 1;
        const match = req.path.match(/\/wiki\/api\/v2\/pages\/(\d+)/);
        const pageId = match?.[1] ?? '';
        const body = req.body as {
          title: string;
          version: { number: number };
          body: { value: string };
        };
        const existing = storedPages.get(pageId);
        if (!existing) {
          return jsonResponse(404, { message: `Page ${pageId} not found` });
        }
        const updated: ConfluencePageDto = {
          ...existing,
          title: body.title,
          version: { number: body.version.number, createdAt: clock() },
          body: { storage: { representation: 'storage', value: body.body.value } },
        };
        storedPages.set(pageId, updated);
        return jsonResponse(200, updated);
      }
      if (req.method === 'POST' && req.path.includes('/wiki/rest/api/content/')) {
        const match = req.path.match(/\/content\/(\d+)\/label/);
        const pageId = match?.[1] ?? '';
        const entries = req.body as { name: string }[];
        addedLabels.push({ pageId, names: entries.map((e) => e.name) });
        return jsonResponse(200, { results: entries });
      }
      return jsonResponse(404, { message: `Unhandled ${req.method} ${req.path}` });
    },
  };

  const confClient = new ConfluenceClient({
    transport,
    siteBaseUrl: SITE_URL,
    sleep: async () => {},
  });

  const core = createCoreServices(repos, clock);
  const control = await core.controls.create(
    makeC3ControlInput({
      id: 'ctl_c3_publish',
      name: 'Policy Review <script>alert(1)</script>',
    }),
    'acc-mohan'
  );

  const evalService = new EvaluationService({
    repos,
    audit: core.audit,
    confluenceCollector: createConfluenceCollector(confClient, SITE_URL),
    siteBaseUrl: SITE_URL,
    now: clock,
  });

  const run1 = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });
  const eval1 = run1.evaluation!;

  // Verify direct XHTML escaping on untrusted script tag
  const renderedHtml = renderEvidenceReportStorageHtml({
    control,
    evaluation: eval1,
    authorizedBy: 'Mohan Krishna',
    publishedAt: NOW,
    remediationNote: 'Note with <img src=x onerror=alert(1)>',
  });
  assert.ok(!renderedHtml.includes('<script>'));
  assert.ok(!renderedHtml.includes('<img src=x'));
  assert.ok(renderedHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  const publisher = new ConfluenceEvidenceService({
    repos,
    idempotency: core.idempotency,
    client: confClient,
    now: clock,
  });

  // 1. First publish creates Confluence page v1 and tags it
  const pub1 = await publisher.publishForControl({
    controlId: control.id,
    spaceKey: 'SD',
    actor: 'Mohan Krishna',
    note: 'Initial baseline evidence report',
  });
  assert.equal(pub1.action, 'created');
  assert.equal(pub1.link.pageId, '9001');
  assert.equal(pub1.link.versionNumber, 1);
  assert.equal(createCalls, 1);
  assert.equal(updateCalls, 0);
  assert.ok(addedLabels[0]?.names.includes('controltrace-evidence'));

  // 2. Duplicate publish for the exact same evaluation -> strictly idempotent ('reused', 0 new writes)
  const pubDup = await publisher.publishForControl({
    controlId: control.id,
    spaceKey: 'SD',
    actor: 'Mohan Krishna',
  });
  assert.equal(pubDup.action, 'reused');
  assert.equal(createCalls, 1);
  assert.equal(updateCalls, 0);

  // 3. Run Recheck -> second evaluation -> publish updates bound page to v2 preserving BOTH eval IDs in history!
  const run2 = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });
  const eval2 = run2.evaluation!;

  const pub2 = await publisher.publishForControl({
    controlId: control.id,
    spaceKey: 'SD',
    actor: 'Mohan Krishna',
    note: 'Post-recheck update',
  });
  assert.equal(pub2.action, 'updated');
  assert.equal(pub2.link.pageId, '9001');
  assert.equal(pub2.link.versionNumber, 2);
  assert.equal(updateCalls, 1);

  const pageV2Html = storedPages.get('9001')?.body?.storage?.value ?? '';
  assert.ok(pageV2Html.includes(eval1.id), 'Prior evaluation history entry must be preserved');
  assert.ok(pageV2Html.includes(eval2.id), 'New evaluation history entry must be prepended');
  assert.ok(
    buildUpdatedEvidenceReportHtml(pageV2Html, {
      control,
      evaluation: eval2,
      authorizedBy: 'Mohan Krishna',
      publishedAt: NOW,
    }).includes('<hr />')
  );

  // 4. Simulate someone deleting page 9001 in Confluence -> new eval publish gracefully creates page 9002
  storedPages.delete('9001');
  const run3 = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });
  const pub3 = await publisher.publishForControl({
    controlId: control.id,
    spaceKey: 'SD',
    actor: 'Mohan Krishna',
  });
  assert.equal(pub3.action, 'created');
  assert.equal(pub3.link.pageId, '9002');
  assert.equal(createCalls, 2);

  // 5. WP08 Two-Step Repair Plan hook: confirm_repair_plan publishes Confluence page automatically
  const run4 = await evalService.startEvaluation({
    controlId: control.id,
    actor: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });
  assert.ok(run3.evaluation && run4.evaluation);

  const governance = createGovernanceServices({
    repos,
    audit: core.audit,
    idempotency: core.idempotency,
    confluencePublisher: publisher.asRepairPlanPublisher(),
    now: clock,
  });

  const tools = createToolHandlers(
    buildToolDataProvider({
      repos,
      now: clock,
      executeRepairPlan: (draft, auth) =>
        governance.remediation.executeRepairPlan(draft, auth),
    })
  );

  const draft = await tools.draftRepairPlan({
    controlId: control.id,
    targetSpaceKey: 'SD',
    includeConfluenceEvidencePage: true,
  });
  assert.equal(draft.actions.length, 1);
  assert.equal(draft.actions[0]?.actionType, 'confluence_page');

  const confirmed = await tools.confirmRepairPlan({
    planId: draft.planId,
    confirmed: true,
    authorizedBy: 'Mohan Krishna',
  });
  assert.equal(confirmed.overallStatus, 'completed');
  assert.equal(confirmed.completedCount, 1);
  assert.equal(confirmed.results[0]?.targetId, '9002');
});