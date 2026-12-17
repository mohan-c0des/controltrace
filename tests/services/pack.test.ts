/**
 * ControlTrace v3 — Sample Pack Golden (G2) & Mutation Table (G3) Test Suite (WP11B)
 *
 * Implements Sections 11 and 12.3–12.4 of the Master Build Plan v3:
 * 1. Guard G2 (Golden Verification): installs `IDENTITY_SECURITY_PACK_V1`
 *    through `PackInstallerService` against stateful Jira REST v3 & Confluence
 *    REST v2 transports (including realistic Jira Cloud `issuelinks` that omit
 *    linked issues' `created` dates) and asserts all 4 controls (C1–C4) match
 *    every golden expectation.
 * 2. Idempotent Double-Install & Health Check / Repair: verifies clicking
 *    Install twice creates zero duplicate Jira issues, links, Confluence pages,
 *    or controls; deleting 1 Jira issue is caught by `getHealth()` and cleanly
 *    repaired by re-running `install()`.
 * 3. Team-Managed Project Adaptation: when `createmeta` omits `Critical`
 *    priority and hides `duedate`, verifies automatic `sev-critical` label
 *    filtering and clean installation with zero invalid field errors.
 * 4. Guard G3 (All 10 Rows of the Section 12.4 Mutation Table): mutates real
 *    Jira, Ledger, Confluence, and control cap state and verifies every single
 *    expected evaluation transition.
 * 5. Clean Manifest-Scoped Reset: verifies `reset()` removes ONLY pack objects
 *    (leaving user-owned Jira issues, Confluence pages, controls, and ledgers
 *    untouched) and gracefully falls back to `ct-pack-retired` on HTTP 403.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { InMemoryKvStore } from '../../src/storage/keys';
import { createRepositories } from '../../src/storage/repo';
import { createCoreServices } from '../../src/services/core';
import { EvaluationService } from '../../src/services/evaluation';
import { LedgerService } from '../../src/services/ledger';
import { PackInstallerService } from '../../src/services/pack';
import {
  IDENTITY_SECURITY_PACK_V1,
  PACK_RETIRED_LABEL,
} from '../../src/packs/identitySecurityV1';
import { createConfluenceCollector } from '../../src/adapters/confluence';
import {
  JiraClient,
  type JiraTransport,
  type JiraTransportRequest,
  type JiraTransportResponse,
  type RawJiraIssueDto,
} from '../../src/integrations/jiraClient';
import {
  ConfluenceClient,
  type ConfluencePageDto,
  type ConfluenceTransport,
  type ConfluenceTransportRequest,
  type ConfluenceTransportResponse,
} from '../../src/integrations/confluenceClient';

const SITE_ID = 'site-wp11-pack-test';
const SITE_URL = 'https://mohanonnly.atlassian.net';
const BASE_TIME = '2026-12-18T10:00:00.000Z';

// ============================================================================
// 1. Stateful In-Memory Jira REST v3 & Confluence REST v2 Simulators
// ============================================================================

function jsonResponse(status: number, body: unknown): JiraTransportResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async text(): Promise<string> {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

interface MockJiraConfig {
  supportsCriticalPriority?: boolean;
  dueDateOnCreateScreen?: boolean;
  denyDeleteWith403?: boolean;
  forceSearchStatus?: number;
}

class StatefulJiraMock {
  public issues = new Map<string, RawJiraIssueDto>();
  public linkRecords: { typeName: string; inward: string; outward: string }[] = [];
  public createCalls = 0;
  public deleteCalls = 0;
  public config: MockJiraConfig;
  private nextNum = 1;
  private readonly clock: () => string;

  constructor(clock: () => string, config: MockJiraConfig = {}) {
    this.clock = clock;
    this.config = {
      supportsCriticalPriority: true,
      dueDateOnCreateScreen: true,
      denyDeleteWith403: false,
      ...config,
    };
  }

  public addUserIssue(key: string, summary: string): void {
    const projectKey = key.split('-')[0] ?? 'KAN';
    this.issues.set(key, {
      id: `99${this.nextNum++}`,
      key,
      self: `${SITE_URL}/rest/api/3/issue/${key}`,
      fields: {
        project: { id: '10000', key: projectKey, name: 'Kanban' },
        issuetype: { id: '10003', name: 'Task', subtask: false },
        summary,
        status: { id: '1', name: 'To Do', statusCategory: { key: 'new' } },
        priority: { id: '2', name: 'High' },
        labels: ['user-owned'],
        components: [],
        assignee: { accountId: 'acc-mohan', displayName: 'Mohan Krishna' },
        reporter: { accountId: 'acc-mohan', displayName: 'Mohan Krishna' },
        duedate: '2026-12-30',
        created: this.clock(),
        resolutiondate: null,
        updated: this.clock(),
        issuelinks: [],
      },
    });
  }

  public findBySlot(slot: string): RawJiraIssueDto {
    const tag = `ct-slot:${slot}`;
    for (const issue of this.issues.values()) {
      const labels = (issue.fields.labels as string[]) ?? [];
      if (labels.includes(tag)) return issue;
    }
    throw new Error(`Mock Jira issue for slot "${slot}" not found.`);
  }

  public addLink(typeName: string, inwardKey: string, outwardKey: string): void {
    const inward = this.issues.get(inwardKey);
    const outward = this.issues.get(outwardKey);
    if (!inward || !outward) return;

    this.linkRecords.push({ typeName, inward: inwardKey, outward: outwardKey });

    // Mirrors real Jira Cloud behavior: `issuelinks` sub-object omits `created`!
    const inLinks = (inward.fields.issuelinks as unknown[]) ?? [];
    inLinks.push({
      id: String(this.linkRecords.length * 2 - 1),
      type: { name: typeName },
      outwardIssue: {
        id: outward.id,
        key: outward.key,
        fields: {
          summary: outward.fields.summary,
          issuetype: outward.fields.issuetype,
          status: outward.fields.status,
        },
      },
    });
    inward.fields.issuelinks = inLinks;

    const outLinks = (outward.fields.issuelinks as unknown[]) ?? [];
    outLinks.push({
      id: String(this.linkRecords.length * 2),
      type: { name: typeName },
      inwardIssue: {
        id: inward.id,
        key: inward.key,
        fields: {
          summary: inward.fields.summary,
          issuetype: inward.fields.issuetype,
          status: inward.fields.status,
        },
      },
    });
    outward.fields.issuelinks = outLinks;
  }

  private matchesJql(issue: RawJiraIssueDto, jql: string): boolean {
    const projectObj = issue.fields.project as { key?: string } | undefined;
    const issueProj = (projectObj?.key ?? '').toUpperCase();
    const issueLabels = ((issue.fields.labels as string[]) ?? []).map((l) =>
      l.toLowerCase()
    );

    // key in ("KAN-1", "KAN-2")
    const keyInMatch = jql.match(/key\s+in\s*\(([^)]+)\)/i);
    if (keyInMatch) {
      const keys = Array.from(
        (keyInMatch[1] ?? '').matchAll(/"([A-Z][A-Z0-9_]+-\d+)"/g)
      ).map((m) => (m[1] ?? '').toUpperCase());
      return keys.includes(issue.key.toUpperCase());
    }

    // project = "KAN" or project in ("KAN")
    const projInMatch = jql.match(/project\s+in\s*\(([^)]+)\)/i);
    if (projInMatch) {
      const projs = Array.from(
        (projInMatch[1] ?? '').matchAll(/"([A-Z][A-Z0-9_]+)"/g)
      ).map((m) => (m[1] ?? '').toUpperCase());
      if (projs.length > 0 && !projs.includes(issueProj)) return false;
    }
    const projEqMatch = jql.match(/project\s*=\s*"([A-Z][A-Z0-9_]+)"/i);
    if (projEqMatch && issueProj !== (projEqMatch[1] ?? '').toUpperCase()) {
      return false;
    }

    // labels = "..."
    for (const m of jql.matchAll(/labels\s*=\s*"([^"]+)"/gi)) {
      const required = (m[1] ?? '').toLowerCase();
      if (!issueLabels.includes(required)) return false;
    }

    // labels != "..."
    for (const m of jql.matchAll(/labels\s*!=\s*"([^"]+)"/gi)) {
      const excluded = (m[1] ?? '').toLowerCase();
      if (issueLabels.includes(excluded)) return false;
    }

    return true;
  }

  public createTransport(): JiraTransport {
    return {
      request: async (req: JiraTransportRequest): Promise<JiraTransportResponse> => {
        if (req.method === 'GET' && req.path === '/rest/api/3/myself') {
          return jsonResponse(200, {
            accountId: 'acc-mohan',
            displayName: 'Mohan Krishna',
          });
        }

        if (req.method === 'GET' && req.path.startsWith('/rest/api/3/mypermissions')) {
          return jsonResponse(200, {
            permissions: {
              BROWSE_PROJECTS: { id: '1', key: 'BROWSE_PROJECTS', name: 'Browse', havePermission: true },
              CREATE_ISSUES: { id: '2', key: 'CREATE_ISSUES', name: 'Create', havePermission: true },
              LINK_ISSUES: { id: '3', key: 'LINK_ISSUES', name: 'Link', havePermission: true },
              EDIT_ISSUES: { id: '4', key: 'EDIT_ISSUES', name: 'Edit', havePermission: true },
            },
          });
        }

        if (req.method === 'GET' && req.path.includes('/createmeta/') && req.path.endsWith('/issuetypes')) {
          return jsonResponse(200, {
            issueTypes: [
              { id: '10002', name: 'Sub-task', subtask: true },
              { id: '10003', name: 'Task', subtask: false },
              { id: '10004', name: 'Bug', subtask: false },
            ],
          });
        }

        if (req.method === 'GET' && req.path.includes('/createmeta/') && req.path.includes('/issuetypes/')) {
          const allowedPriorities = this.config.supportsCriticalPriority
            ? [{ name: 'Critical' }, { name: 'High' }, { name: 'Medium' }, { name: 'Low' }]
            : [{ name: 'Highest' }, { name: 'High' }, { name: 'Medium' }, { name: 'Low' }];

          const fields = [
            { fieldId: 'summary', name: 'Summary', required: true },
            { fieldId: 'description', name: 'Description', required: false },
            { fieldId: 'labels', name: 'Labels', required: false },
            { fieldId: 'assignee', name: 'Assignee', required: false },
            { fieldId: 'priority', name: 'Priority', required: false, allowedValues: allowedPriorities },
          ];
          if (this.config.dueDateOnCreateScreen) {
            fields.push({ fieldId: 'duedate', name: 'Due date', required: false });
          }
          return jsonResponse(200, { fields });
        }

        if (req.method === 'GET' && req.path === '/rest/api/3/issueLinkType') {
          return jsonResponse(200, {
            issueLinkTypes: [
              { id: '10', name: 'Relates', inward: 'relates to', outward: 'relates to' },
            ],
          });
        }

        if (req.method === 'POST' && req.path === '/rest/api/3/search/jql') {
          if (this.config.forceSearchStatus) {
            return jsonResponse(this.config.forceSearchStatus, {
              errorMessages: [`Simulated Jira search HTTP ${this.config.forceSearchStatus}`],
            });
          }
          const body = (req.body ?? {}) as {
            jql?: string;
            maxResults?: number;
            nextPageToken?: string;
          };
          const all = Array.from(this.issues.values()).filter((i) =>
            this.matchesJql(i, body.jql ?? '')
          );
          const offset = body.nextPageToken?.startsWith('offset:')
            ? Number(body.nextPageToken.slice('offset:'.length)) || 0
            : 0;
          const limit = Math.max(1, Math.min(100, body.maxResults ?? 50));
          const slice = all.slice(offset, offset + limit);
          const nextOffset = offset + slice.length;
          const hasMore = nextOffset < all.length;

          return jsonResponse(200, {
            issues: slice,
            nextPageToken: hasMore ? `offset:${nextOffset}` : undefined,
            isLast: !hasMore,
          });
        }

        if (req.method === 'POST' && req.path === '/rest/api/3/issue') {
          this.createCalls += 1;
          const body = (req.body ?? {}) as { fields: Record<string, unknown> };
          const project = body.fields.project as { key: string };
          const key = `${project.key}-${this.nextNum++}`;
          const nowIso = this.clock();

          if (!this.config.dueDateOnCreateScreen && 'duedate' in body.fields) {
            return jsonResponse(400, {
              errors: { duedate: "Field 'duedate' cannot be set. It is not on the appropriate screen." },
            });
          }

          const rawAssignee = body.fields.assignee as { accountId?: string } | undefined;
          const rawPriority = body.fields.priority as { name?: string } | undefined;
          const fields: Record<string, unknown> = {
            project: { id: '10000', key: project.key, name: project.key },
            issuetype: { id: '10003', name: 'Task', subtask: false },
            summary: body.fields.summary ?? '',
            status: { id: '1', name: 'To Do', statusCategory: { key: 'new' } },
            priority: rawPriority?.name ? { name: rawPriority.name } : null,
            labels: Array.isArray(body.fields.labels) ? [...body.fields.labels] : [],
            components: [],
            assignee: rawAssignee?.accountId
              ? { accountId: rawAssignee.accountId, displayName: 'Mohan Krishna' }
              : null,
            reporter: { accountId: 'acc-mohan', displayName: 'Mohan Krishna' },
            created: nowIso,
            resolutiondate: null,
            updated: nowIso,
            issuelinks: [],
          };
          if (this.config.dueDateOnCreateScreen) {
            fields.duedate = (body.fields.duedate as string | undefined) ?? null;
          }

          const dto: RawJiraIssueDto = {
            id: String(50000 + this.nextNum),
            key,
            self: `${SITE_URL}/rest/api/3/issue/${key}`,
            fields,
          };
          this.issues.set(key, dto);
          return jsonResponse(201, { id: dto.id, key: dto.key, self: dto.self });
        }

        const transMatch = req.path.match(/^\/rest\/api\/3\/issue\/([^/?]+)\/transitions/);
        if (transMatch) {
          const key = decodeURIComponent(transMatch[1] ?? '').toUpperCase();
          const issue = this.issues.get(key);
          if (!issue) return jsonResponse(404, { errorMessages: ['Not found'] });

          if (req.method === 'GET') {
            return jsonResponse(200, {
              transitions: [
                {
                  id: '31',
                  name: 'Done',
                  to: { id: '10001', name: 'Done', statusCategory: { key: 'done' } },
                },
              ],
            });
          }
          if (req.method === 'POST') {
            issue.fields.status = {
              id: '10001',
              name: 'Done',
              statusCategory: { key: 'done' },
            };
            issue.fields.resolutiondate = this.clock();
            issue.fields.updated = this.clock();
            return jsonResponse(204, '');
          }
        }

        if (req.method === 'POST' && req.path === '/rest/api/3/issueLink') {
          const body = (req.body ?? {}) as {
            type: { name: string };
            inwardIssue: { key: string };
            outwardIssue: { key: string };
          };
          this.addLink(body.type.name, body.inwardIssue.key, body.outwardIssue.key);
          return jsonResponse(201, {});
        }

        const issueMatch = req.path.match(/^\/rest\/api\/3\/issue\/([^/?]+)/);
        if (issueMatch) {
          const key = decodeURIComponent(issueMatch[1] ?? '').toUpperCase();
          const issue = this.issues.get(key);
          if (!issue) return jsonResponse(404, { errorMessages: [`Issue ${key} not found`] });

          if (req.method === 'GET') {
            return jsonResponse(200, issue);
          }
          if (req.method === 'PUT') {
            const body = (req.body ?? {}) as {
              update?: { labels?: { add?: string }[] };
            };
            const adds = body.update?.labels ?? [];
            const labels = (issue.fields.labels as string[]) ?? [];
            for (const op of adds) {
              if (op.add && !labels.includes(op.add)) labels.push(op.add);
            }
            issue.fields.labels = labels;
            return jsonResponse(204, '');
          }
          if (req.method === 'DELETE') {
            this.deleteCalls += 1;
            if (this.config.denyDeleteWith403) {
              return jsonResponse(403, { errorMessages: ['Delete issue permission denied'] });
            }
            this.issues.delete(key);
            return jsonResponse(204, '');
          }
        }

        return jsonResponse(404, { message: `Unhandled Jira path ${req.method} ${req.path}` });
      },
    };
  }
}

class StatefulConfluenceMock {
  public pages = new Map<string, ConfluencePageDto>();
  public labelsByPage = new Map<string, string[]>();
  public createCalls = 0;
  public deleteCalls = 0;
  private nextId = 8001;
  private readonly clock: () => string;

  constructor(clock: () => string) {
    this.clock = clock;
  }

  public addUserPage(id: string, title: string): void {
    this.pages.set(id, {
      id,
      spaceId: '65827',
      title,
      status: 'current',
      version: { number: 1, createdAt: this.clock() },
      _links: { webui: `/spaces/SD/pages/${id}` },
    });
    this.labelsByPage.set(id, ['user-doc']);
  }

  public createTransport(): ConfluenceTransport {
    return {
      request: async (
        req: ConfluenceTransportRequest
      ): Promise<ConfluenceTransportResponse> => {
        if (req.method === 'GET' && req.path.startsWith('/wiki/api/v2/spaces?')) {
          return jsonResponse(200, {
            results: [
              {
                id: '65827',
                key: 'SD',
                name: 'Security Docs',
                type: 'global',
                status: 'current',
              },
            ],
            _links: { base: `${SITE_URL}/wiki` },
          });
        }

        if (req.method === 'GET' && req.path.startsWith('/wiki/api/v2/spaces/65827/pages?')) {
          return jsonResponse(200, {
            results: Array.from(this.pages.values()),
            _links: { base: `${SITE_URL}/wiki` },
          });
        }

        const labelGetMatch = req.path.match(/^\/wiki\/api\/v2\/pages\/(\d+)\/labels/);
        if (req.method === 'GET' && labelGetMatch) {
          const id = labelGetMatch[1] ?? '';
          const labels = this.labelsByPage.get(id) ?? [];
          return jsonResponse(200, { results: labels.map((name) => ({ name })) });
        }

        const labelPostMatch = req.path.match(/^\/wiki\/rest\/api\/content\/(\d+)\/label/);
        if (req.method === 'POST' && labelPostMatch) {
          const id = labelPostMatch[1] ?? '';
          const entries = (req.body as { name: string }[]) ?? [];
          const existing = new Set(this.labelsByPage.get(id) ?? []);
          for (const e of entries) existing.add(e.name);
          this.labelsByPage.set(id, Array.from(existing));
          return jsonResponse(200, { results: entries });
        }

        if (req.method === 'POST' && req.path === '/wiki/api/v2/pages') {
          this.createCalls += 1;
          const body = req.body as {
            spaceId: string;
            title: string;
            body: { value: string };
          };
          const id = String(this.nextId++);
          const dto: ConfluencePageDto = {
            id,
            spaceId: body.spaceId,
            title: body.title,
            status: 'current',
            version: { number: 1, createdAt: this.clock() },
            body: { storage: { representation: 'storage', value: body.body.value } },
            _links: { webui: `/spaces/SD/pages/${id}` },
          };
          this.pages.set(id, dto);
          this.labelsByPage.set(id, []);
          return jsonResponse(200, dto);
        }

        const pageMatch = req.path.match(/^\/wiki\/api\/v2\/pages\/(\d+)/);
        if (pageMatch) {
          const id = pageMatch[1] ?? '';
          if (req.method === 'GET') {
            const found = this.pages.get(id);
            if (!found) return jsonResponse(404, { message: 'Page not found' });
            return jsonResponse(200, found);
          }
          if (req.method === 'DELETE') {
            this.deleteCalls += 1;
            this.pages.delete(id);
            this.labelsByPage.delete(id);
            return jsonResponse(204, '');
          }
        }

        return jsonResponse(404, { message: `Unhandled Confluence path ${req.method} ${req.path}` });
      },
    };
  }
}

function createPackHarness(jiraConfig: MockJiraConfig = {}) {
  let currentMs = Date.parse(BASE_TIME);
  const clock = () => {
    currentMs += 1000;
    return new Date(currentMs).toISOString();
  };
  const advanceClockByHours = (hours: number) => {
    currentMs += hours * 60 * 60 * 1000;
  };

  const kvStore = new InMemoryKvStore();
  const repos = createRepositories(kvStore, SITE_ID);
  const core = createCoreServices(repos, clock);
  const ledger = new LedgerService(repos, core.audit, clock);

  const jiraMock = new StatefulJiraMock(clock, jiraConfig);
  const confluenceMock = new StatefulConfluenceMock(clock);

  const jiraClient = new JiraClient({
    transport: jiraMock.createTransport(),
    siteBaseUrl: SITE_URL,
    maxRetries: 0,
    sleep: async () => {},
  });

  const confluenceClient = new ConfluenceClient({
    transport: confluenceMock.createTransport(),
    siteBaseUrl: SITE_URL,
    maxRetries: 0,
    sleep: async () => {},
  });

  const packService = new PackInstallerService({
    repos,
    audit: core.audit,
    controls: core.controls,
    ledger,
    jiraClient,
    confluenceClient,
    siteBaseUrl: SITE_URL,
    now: clock,
  });

  const evalService = new EvaluationService({
    repos,
    audit: core.audit,
    jiraClient,
    confluenceCollector: createConfluenceCollector(confluenceClient, SITE_URL),
    siteBaseUrl: SITE_URL,
    now: clock,
  });

  return {
    repos,
    core,
    ledger,
    jiraMock,
    confluenceMock,
    packService,
    evalService,
    advanceClockByHours,
  };
}

// ============================================================================
// 2. Guard G2: Golden Pack Verification, Idempotent Double-Install & Repair
// ============================================================================

test('G2: Sample Pack installs through public services, passes all 4 golden expectations (C1–C4), is idempotent, and repairs missing objects', async () => {
  const h = createPackHarness();

  // First install
  const res1 = await h.packService.install({
    projectKey: 'KAN',
    confluenceSpaceKey: 'SD',
    actorAccountId: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });

  assert.equal(res1.overallStatus, 'completed');
  assert.equal(res1.verified, true, JSON.stringify(res1.verifications, null, 2));
  assert.equal(res1.usesLabelCriticalityFallback, false);
  assert.equal(res1.dueDateAvailableOnCreateScreen, true);
  assert.equal(res1.manifest.jiraIssueKeys.length, IDENTITY_SECURITY_PACK_V1.jiraIssues.length);
  assert.equal(res1.manifest.confluencePageIds.length, 3);
  assert.equal(res1.manifest.controlIds.length, 4);

  // Verify each golden evaluation in storage directly
  const c1Eval = await h.repos.evaluations.getLatest(IDENTITY_SECURITY_PACK_V1.golden.c1.controlId);
  assert.equal(c1Eval?.state, 'degraded');
  assert.equal(c1Eval?.confidence, 'high');
  assert.equal(c1Eval?.scopeSummary.evaluated, 8);
  assert.equal(c1Eval?.counts.passed, 2);
  assert.equal(c1Eval?.counts.failed, 6);

  const c2Eval = await h.repos.evaluations.getLatest(IDENTITY_SECURITY_PACK_V1.golden.c2.controlId);
  assert.equal(c2Eval?.state, 'degraded');
  assert.equal(c2Eval?.confidence, 'moderate');
  assert.equal(c2Eval?.scopeSummary.evaluated, 7);
  assert.equal(c2Eval?.counts.passed, 3);
  assert.equal(c2Eval?.counts.failed, 4);

  const c3Eval = await h.repos.evaluations.getLatest(IDENTITY_SECURITY_PACK_V1.golden.c3.controlId);
  assert.equal(c3Eval?.state, 'at_risk');
  assert.equal(c3Eval?.confidence, 'high');
  assert.equal(c3Eval?.counts.passed, 2);
  assert.equal(c3Eval?.counts.failed, 1);

  const c4Eval = await h.repos.evaluations.getLatest(IDENTITY_SECURITY_PACK_V1.golden.c4.controlId);
  assert.equal(c4Eval?.state, 'at_risk');
  assert.equal(c4Eval?.confidence, 'high');
  assert.equal(c4Eval?.counts.passed, 1);
  assert.equal(c4Eval?.counts.failed, 1);
  assert.equal(c4Eval?.counts.notApplicable, 1);

  // Health check reports healthy
  const health1 = await h.packService.getHealth();
  assert.equal(health1.installed, true);
  assert.equal(health1.healthy, true);

  // Second install (idempotent double-click) -> ZERO new Jira issues, links, or Confluence pages!
  const jiraCreatesAfter1 = h.jiraMock.createCalls;
  const confCreatesAfter1 = h.confluenceMock.createCalls;
  const linksAfter1 = h.jiraMock.linkRecords.length;

  const res2 = await h.packService.install({
    projectKey: 'KAN',
    confluenceSpaceKey: 'SD',
    actorAccountId: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });
  assert.equal(res2.verified, true);
  assert.equal(h.jiraMock.createCalls, jiraCreatesAfter1, 'Double install must create 0 duplicate Jira issues');
  assert.equal(h.confluenceMock.createCalls, confCreatesAfter1, 'Double install must create 0 duplicate Confluence pages');
  assert.equal(h.jiraMock.linkRecords.length, linksAfter1, 'Double install must create 0 duplicate Jira links');

  // Simulate deleting 1 pack issue externally -> health check flags missing key -> Repair recreates ONLY 1 issue!
  const deletedIssue = h.jiraMock.findBySlot('c1-03');
  h.jiraMock.issues.delete(deletedIssue.key);

  const healthBroken = await h.packService.getHealth();
  assert.equal(healthBroken.healthy, false);
  assert.deepEqual(healthBroken.missingJiraKeys, [deletedIssue.key]);

  const repaired = await h.packService.install({
    projectKey: 'KAN',
    confluenceSpaceKey: 'SD',
    actorAccountId: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });
  assert.equal(repaired.verified, true);
  assert.equal(h.jiraMock.createCalls, jiraCreatesAfter1 + 1, 'Repair recreates only the missing slot');
});

// ============================================================================
// 3. Team-Managed Project Fallback (No Critical Priority & Hidden duedate)
// ============================================================================

test('PackInstaller adapts to team-managed Jira createmeta (sev-critical label fallback & hidden duedate)', async () => {
  const h = createPackHarness({
    supportsCriticalPriority: false,
    dueDateOnCreateScreen: false,
  });

  const res = await h.packService.install({
    projectKey: 'KAN',
    confluenceSpaceKey: 'SD',
    actorAccountId: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });

  assert.equal(res.overallStatus, 'completed');
  assert.equal(res.usesLabelCriticalityFallback, true);
  assert.equal(res.dueDateAvailableOnCreateScreen, false);
  assert.equal(res.verified, true);

  const c1Ctrl = await h.core.controls.get(IDENTITY_SECURITY_PACK_V1.golden.c1.controlId);
  assert.deepEqual(c1Ctrl?.scope.populationFilter, [
    { field: 'labels', op: 'contains', value: 'sev-critical' },
  ]);
});

// ============================================================================
// 4. Guard G3: Complete 10-Row Mutation Table (Section 12.4)
// ============================================================================

test('G3: all 10 Section 12.4 mutation table cases produce exact deterministic evaluation changes', async () => {
  const h = createPackHarness();

  const installRes = await h.packService.install({
    projectKey: 'KAN',
    confluenceSpaceKey: 'SD',
    actorAccountId: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });
  assert.equal(installRes.verified, true);

  const c1Id = IDENTITY_SECURITY_PACK_V1.golden.c1.controlId;
  const c2Id = IDENTITY_SECURITY_PACK_V1.golden.c2.controlId;
  const c3Id = IDENTITY_SECURITY_PACK_V1.golden.c3.controlId;

  // Mutation 1: Assign an owner to C1 issue 3 -> R02 passes, failed 6 becomes 5, finding resolved
  const c1Issue3 = h.jiraMock.findBySlot('c1-03');
  c1Issue3.fields.assignee = { accountId: 'acc-priya', displayName: 'Priya Nair' };
  const m1 = await h.evalService.startEvaluation({ controlId: c1Id, actor: 'acc-mohan' });
  assert.equal(m1.evaluation?.counts.failed, 5);
  assert.equal(m1.evaluation?.counts.passed, 3);
  assert.equal(m1.diff?.resolved.length, 1);

  // Mutation 2: Add a due date to issue 4; add a remediation link to issue 5 -> failed 5 becomes 3
  const c1Issue4 = h.jiraMock.findBySlot('c1-04');
  c1Issue4.fields.duedate = '2026-12-28';
  const c1Issue5 = h.jiraMock.findBySlot('c1-05');
  const tracker = h.jiraMock.findBySlot('c1-remediation-tracker');
  h.jiraMock.addLink('Relates', c1Issue5.key, tracker.key);
  const m2 = await h.evalService.startEvaluation({ controlId: c1Id, actor: 'acc-mohan' });
  assert.equal(m2.evaluation?.counts.failed, 3);
  assert.equal(m2.evaluation?.counts.passed, 5);
  assert.ok((m2.diff?.resolved.length ?? 0) >= 3);

  // Mutation 3: Move issue 6's due date into the future -> R05 passes (open, not yet due), failed 3 becomes 2
  const c1Issue6 = h.jiraMock.findBySlot('c1-06');
  c1Issue6.fields.duedate = '2026-12-29';
  const m3 = await h.evalService.startEvaluation({ controlId: c1Id, actor: 'acc-mohan' });
  assert.equal(m3.evaluation?.counts.failed, 2);
  assert.equal(m3.evaluation?.counts.passed, 6);
  assert.equal(m3.diff?.resolved.length, 1);

  // Mutation 4: Add a valid approval before merge to PR-103 -> R10 passes, failed 4 becomes 3
  const pr103Rec = await h.repos.ledger.get(IDENTITY_SECURITY_PACK_V1.ledgerId, 'PR-103');
  if (!pr103Rec || pr103Rec.kind !== 'change') {
    throw new Error('Expected PR-103 to be a change evidence record');
  }
  await h.ledger.upsertManualRecord(
    {
      ledgerId: IDENTITY_SECURITY_PACK_V1.ledgerId,
      record: {
        kind: 'change',
        changeId: 'PR-103',
        repository: pr103Rec.repository,
        title: pr103Rec.title,
        changedPaths: pr103Rec.changedPaths,
        linkedJiraKeys: pr103Rec.linkedJiraKeys,
        mergedAt: pr103Rec.mergedAt,
        approvals: [
          { by: 'priya-sec', group: 'security-reviewers', at: '2026-12-16T00:00:00.000Z' },
        ],
        checks: pr103Rec.checks,
      },
    },
    'Mohan Krishna'
  );
  const m4 = await h.evalService.startEvaluation({ controlId: c2Id, actor: 'acc-mohan' });
  assert.equal(m4.evaluation?.counts.failed, 3);
  assert.equal(m4.evaluation?.counts.passed, 4);
  assert.equal(m4.diff?.resolved.length, 1);

  // Mutation 5: Extend PR-104's exception expiry beyond merge time & activate -> R12 passes, R10 overlaid, state stays degraded while PR-105 & PR-107 fail
  const exc = (await h.repos.exceptions.get('EXC-PACK-09'))!;
  await h.repos.exceptions.save({
    ...exc,
    expiresAt: '2027-01-15T00:00:00.000Z',
    status: 'active',
  });
  const m5 = await h.evalService.startEvaluation({ controlId: c2Id, actor: 'acc-mohan' });
  assert.equal(m5.evaluation?.counts.failed, 2);
  assert.equal(m5.evaluation?.counts.passed, 5);
  assert.equal(m5.evaluation?.state, 'degraded');

  // Mutation 6: Fix remaining failing C2 records (PR-105 & PR-107) -> state becomes ready_for_review, confidence STAYS moderate!
  const secIssueKey = h.jiraMock.findBySlot('c2-sec-01').key;
  for (const prId of ['PR-105', 'PR-107']) {
    const rec = await h.repos.ledger.get(IDENTITY_SECURITY_PACK_V1.ledgerId, prId);
    if (!rec || rec.kind !== 'change') {
      throw new Error(`Expected ${prId} to be a change evidence record`);
    }
    await h.ledger.upsertManualRecord(
      {
        ledgerId: IDENTITY_SECURITY_PACK_V1.ledgerId,
        record: {
          kind: 'change',
          changeId: prId,
          repository: rec.repository,
          title: rec.title,
          changedPaths: rec.changedPaths,
          linkedJiraKeys: [secIssueKey],
          mergedAt: rec.mergedAt,
          approvals: [
            { by: 'priya-sec', group: 'security-reviewers', at: '2026-12-16T00:00:00.000Z' },
          ],
          checks: rec.checks,
        },
      },
      'Mohan Krishna'
    );
  }
  const m6 = await h.evalService.startEvaluation({ controlId: c2Id, actor: 'acc-mohan' });
  assert.equal(m6.evaluation?.state, 'ready_for_review');
  assert.equal(m6.evaluation?.confidence, 'moderate');
  assert.equal(m6.evaluation?.counts.passed, 7);
  assert.equal(m6.evaluation?.counts.failed, 0);

  // Mutation 7: Remove approval timestamp from PR-101 -> R11 returns unknown (never pass!), confidence drops
  const pr101 = await h.repos.ledger.get(IDENTITY_SECURITY_PACK_V1.ledgerId, 'PR-101');
  if (!pr101 || pr101.kind !== 'change') {
    throw new Error('Expected PR-101 to be a change evidence record');
  }
  await h.ledger.upsertManualRecord(
    {
      ledgerId: IDENTITY_SECURITY_PACK_V1.ledgerId,
      record: {
        kind: 'change',
        changeId: 'PR-101',
        repository: pr101.repository,
        title: pr101.title,
        changedPaths: pr101.changedPaths,
        linkedJiraKeys: pr101.linkedJiraKeys,
        mergedAt: pr101.mergedAt,
        approvals: [{ by: 'priya-sec', group: 'security-reviewers' }], // `at` omitted!
        checks: pr101.checks,
      },
    },
    'Mohan Krishna'
  );
  const m7 = await h.evalService.startEvaluation({ controlId: c2Id, actor: 'acc-mohan' });
  const r11Check = m7.evaluation?.checks.find(
    (c) => c.recordId === 'ledger:PR-101' && c.ruleId === 'r11_before_merge'
  );
  assert.equal(r11Check?.status, 'unknown');
  assert.notEqual(m7.evaluation?.state, 'ready_for_review');

  // Mutation 8: Set C1 control record cap to 3 -> truncated, never ready_for_review, confidence low
  const c1Ctrl = await h.core.controls.getOrThrow(c1Id);
  await h.core.controls.update(
    c1Id,
    { scope: { ...c1Ctrl.scope, maxRecords: 3 } },
    'acc-mohan'
  );
  const m8 = await h.evalService.startEvaluation({ controlId: c1Id, actor: 'acc-mohan' });
  assert.equal(m8.evaluation?.scopeSummary.truncated, true);
  assert.equal(m8.evaluation?.confidence, 'low');
  assert.notEqual(m8.evaluation?.state, 'ready_for_review');

  // Mutation 9: Set C3 freshness window to 0 days & advance clock -> every page fails R07 for freshness
  const c3Ctrl = await h.core.controls.getOrThrow(c3Id);
  if (!('op' in c3Ctrl.rules)) {
    throw new Error('Expected C3 rules to be a RuleGroup');
  }
  await h.core.controls.update(
    c3Id,
    {
      rules: {
        ...c3Ctrl.rules,
        children: c3Ctrl.rules.children.map((r) =>
          !('op' in r) && r.type === 'freshness'
            ? { ...r, params: { ...r.params, maxAgeDays: 0 } }
            : r
        ),
      },
    },
    'acc-mohan'
  );
  h.advanceClockByHours(2);
  const m9 = await h.evalService.startEvaluation({ controlId: c3Id, actor: 'acc-mohan' });
  const r07Checks = (m9.evaluation?.checks ?? []).filter((c) => c.ruleId === 'r07_policy_fresh');
  assert.equal(r07Checks.length, 3);
  assert.ok(r07Checks.every((c) => c.status === 'fail'));
  assert.equal(m9.evaluation?.counts.failed, 3);

  // Mutation 10: Break Jira search (HTTP 403 -> blocked; HTTP 500 -> failed job preserving prior eval, never 0 findings)
  h.jiraMock.config.forceSearchStatus = 403;
  const m10Blocked = await h.evalService.startEvaluation({ controlId: c1Id, actor: 'acc-mohan' });
  assert.equal(m10Blocked.evaluation?.state, 'blocked');
  assert.equal(m10Blocked.evaluation?.confidence, 'unknown');

  h.jiraMock.config.forceSearchStatus = 500;
  const m10Err = await h.evalService.startEvaluation({ controlId: c1Id, actor: 'acc-mohan' });
  assert.equal(m10Err.job.status, 'failed');
  assert.equal(m10Err.evaluation, undefined);
});

// ============================================================================
// 5. Clean Manifest-Scoped Reset & HTTP 403 Delete Fallback
// ============================================================================

test('PackInstaller.reset removes ONLY manifest objects (preserving user data) and falls back to ct-pack-retired on HTTP 403', async () => {
  // Part A: Full delete with user-owned objects present
  const h = createPackHarness();
  h.jiraMock.addUserIssue('KAN-999', 'User-owned roadmap item');
  h.confluenceMock.addUserPage('7777', 'User Architecture Handbook');
  await h.core.controls.create(
    {
      id: 'ctl_user_custom',
      name: 'User custom control',
      statement: 'User control must survive sample pack reset untouched.',
      severity: 'medium',
      reviewWindowDays: 30,
      scope: { jira: { projects: ['KAN'] }, maxRecords: 50 },
      rules: {
        op: 'all',
        children: [
          {
            id: 'r_u_owner',
            type: 'owner_required',
            label: 'Owner set',
            severity: 'medium',
            appliesTo: 'jira_issue',
            params: { ownerField: 'assignee' },
          },
        ],
      },
    },
    'acc-mohan'
  );
  await h.ledger.upsertManualRecord(
    {
      ledgerId: 'user-ledger',
      record: {
        kind: 'change',
        changeId: 'PR-USER-1',
        repository: 'billing',
        title: 'User PR',
        changedPaths: ['billing/pay.ts'],
        linkedJiraKeys: [],
      },
    },
    'Mohan Krishna'
  );

  await h.packService.install({
    projectKey: 'KAN',
    confluenceSpaceKey: 'SD',
    actorAccountId: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });

  const resetOut = await h.packService.reset('acc-mohan');
  assert.equal(resetOut.hadManifest, true);
  assert.equal(resetOut.jiraDeleted.length, IDENTITY_SECURITY_PACK_V1.jiraIssues.length);
  assert.equal(resetOut.confluenceDeleted.length, 3);
  assert.equal(resetOut.controlsDeleted.length, 4);
  assert.equal(resetOut.ledgerRecordsDeleted, 8);
  assert.deepEqual(resetOut.exceptionsDeleted, ['EXC-PACK-09']);

  // Every user-owned object survived completely untouched!
  assert.ok(h.jiraMock.issues.has('KAN-999'));
  assert.equal(h.jiraMock.issues.size, 1);
  assert.ok(h.confluenceMock.pages.has('7777'));
  assert.equal(h.confluenceMock.pages.size, 1);
  assert.ok(await h.core.controls.get('ctl_user_custom'));
  assert.equal((await h.core.controls.list()).length, 1);
  assert.equal((await h.ledger.listRecords('user-ledger')).length, 1);
  assert.equal((await h.packService.getHealth()).installed, false);

  // Part B: HTTP 403 on Jira DELETE -> retires issues with `ct-pack-retired` label cleanly
  const h403 = createPackHarness({ denyDeleteWith403: true });
  await h403.packService.install({
    projectKey: 'KAN',
    confluenceSpaceKey: 'SD',
    actorAccountId: 'acc-mohan',
    actorDisplayName: 'Mohan Krishna',
  });

  const reset403 = await h403.packService.reset('acc-mohan');
  assert.equal(reset403.jiraDeleted.length, 0);
  assert.equal(reset403.jiraRetiredFallback.length, IDENTITY_SECURITY_PACK_V1.jiraIssues.length);
  assert.equal(reset403.jiraFailed.length, 0);
  for (const key of reset403.jiraRetiredFallback) {
    const labels = (h403.jiraMock.issues.get(key)?.fields.labels as string[]) ?? [];
    assert.ok(labels.includes(PACK_RETIRED_LABEL));
  }
});