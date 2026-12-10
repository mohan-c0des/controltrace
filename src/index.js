import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { Queue } from '@forge/events';

const resolver = new Resolver();
const spikeQueue = new Queue({ key: 'spike-queue' });

async function safeJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 300) };
  }
}

resolver.define('runReadSpike', async ({ context }) => {
  const projectKey = context.extension?.project?.key;
  const siteId = context.cloudId;
  const results = {};

  // 1. KVS round-trip
  const pingKey = `ct:${siteId}:spike:ping`;
  const now = new Date().toISOString();
  await kvs.set(pingKey, now);
  results.kvs = { ok: (await kvs.get(pingKey)) === now, key: pingKey };

  // 2. Jira projects
  const projRes = await api.asUser().requestJira(route`/rest/api/3/project/search?maxResults=5`);
  const projData = await safeJson(projRes);
  results.jiraProjects = {
    ok: projRes.ok,
    status: projRes.status,
    count: projData.values?.length ?? 0,
    currentProjectKey: projectKey,
  };

  // 3. Jira permissions check
  const permRes = await api
    .asUser()
    .requestJira(route`/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=BROWSE_PROJECTS,CREATE_ISSUES,LINK_ISSUES`);
  const permData = await safeJson(permRes);
  results.jiraPermissions = {
    ok: permRes.ok,
    status: permRes.status,
    createIssues: permData.permissions?.CREATE_ISSUES?.havePermission,
    linkIssues: permData.permissions?.LINK_ISSUES?.havePermission,
  };

  // 4. Jira create metadata (issue types) + fields + link types
  const metaRes = await api
    .asUser()
    .requestJira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`);
  const metaData = await safeJson(metaRes);
  const linkRes = await api.asUser().requestJira(route`/rest/api/3/issueLinkType`);
  const linkData = await safeJson(linkRes);
  results.jiraMetadata = {
    ok: metaRes.ok && linkRes.ok,
    issueTypes: (metaData.issueTypes || metaData.values || []).map((t) => ({ id: t.id, name: t.name, subtask: t.subtask })),
    linkTypes: (linkData.issueLinkTypes || []).map((l) => l.name),
  };

  // 5. Bounded Jira JQL search with token paging
  const searchRes = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql: `project = "${projectKey}" ORDER BY created DESC`,
      maxResults: 2,
      fields: ['summary', 'status', 'priority', 'assignee', 'duedate', 'issuelinks', 'labels', 'issuetype'],
    }),
  });
  const searchData = await safeJson(searchRes);
  results.jiraBoundedSearch = {
    ok: searchRes.ok,
    status: searchRes.status,
    returned: searchData.issues?.length ?? 0,
    hasNextPageToken: Boolean(searchData.nextPageToken),
    error: searchRes.ok ? undefined : searchData,
  };

  // 6. Confluence spaces
  const spaceRes = await api.asUser().requestConfluence(route`/wiki/api/v2/spaces?limit=5`);
  const spaceData = await safeJson(spaceRes);
  results.confluenceSpaces = {
    ok: spaceRes.ok,
    status: spaceRes.status,
    spaces: (spaceData.results || []).map((s) => ({ id: s.id, key: s.key, name: s.name })),
    error: spaceRes.ok ? undefined : spaceData,
  };

  return results;
});

resolver.define('runWriteSpike', async ({ context }) => {
  const projectKey = context.extension?.project?.key;
  const results = {};

  // Find a valid non-subtask issue type dynamically
  const metaRes = await api
    .asUser()
    .requestJira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`);
  const metaData = await safeJson(metaRes);
  const issueTypes = metaData.issueTypes || metaData.values || [];
  const taskType = issueTypes.find((t) => !t.subtask && t.name === 'Task') || issueTypes.find((t) => !t.subtask);

  if (!taskType) {
    return { ok: false, error: 'No standard issue type found in project', metaData };
  }

  // 1. Create two Jira issues
  const makeIssue = async (summary) => {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          project: { key: projectKey },
          issuetype: { id: taskType.id },
          summary,
          labels: ['ct-spike'],
        },
      }),
    });
    return { ok: res.ok, status: res.status, data: await safeJson(res) };
  };

  const issueA = await makeIssue('[ControlTrace WP00] Spike Issue A');
  const issueB = await makeIssue('[ControlTrace WP00] Spike Issue B');
  results.createJiraIssues = {
    ok: issueA.ok && issueB.ok,
    issueA: issueA.data?.key || issueA,
    issueB: issueB.data?.key || issueB,
  };

  // 2. Link the two Jira issues + read transitions
  if (issueA.ok && issueB.ok) {
    const linkTypesRes = await api.asUser().requestJira(route`/rest/api/3/issueLinkType`);
    const linkTypesData = await safeJson(linkTypesRes);
    const linkType =
      (linkTypesData.issueLinkTypes || []).find((l) => l.name.toLowerCase() === 'relates') ||
      (linkTypesData.issueLinkTypes || [])[0];

    const linkRes = await api.asUser().requestJira(route`/rest/api/3/issueLink`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: { name: linkType.name },
        inwardIssue: { key: issueA.data.key },
        outwardIssue: { key: issueB.data.key },
      }),
    });
    results.linkJiraIssues = { ok: linkRes.ok, status: linkRes.status, linkType: linkType.name };

    const transRes = await api
      .asUser()
      .requestJira(route`/rest/api/3/issue/${issueA.data.key}/transitions`);
    const transData = await safeJson(transRes);
    results.jiraTransitions = {
      ok: transRes.ok,
      transitions: (transData.transitions || []).map((t) => ({ id: t.id, name: t.name, category: t.to?.statusCategory?.key })),
    };
  }

  // 3. Create & read back a Confluence page in the first available space
  const spaceRes = await api.asUser().requestConfluence(route`/wiki/api/v2/spaces?limit=5`);
  const spaceData = await safeJson(spaceRes);
  const targetSpace = (spaceData.results || [])[0];

  if (targetSpace) {
    const pageRes = await api.asUser().requestConfluence(route`/wiki/api/v2/pages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spaceId: targetSpace.id,
        status: 'current',
        title: `ControlTrace WP00 Spike (${new Date().toISOString()})`,
        body: {
          representation: 'storage',
          value: '<p>ControlTrace Gate 0 platform spike verification page.</p>',
        },
      }),
    });
    const pageData = await safeJson(pageRes);

    let readBackOk = false;
    if (pageRes.ok && pageData.id) {
      const getRes = await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${pageData.id}`);
      readBackOk = getRes.ok;
    }

    results.confluencePageCreateAndRead = {
      ok: pageRes.ok && readBackOk,
      status: pageRes.status,
      spaceKey: targetSpace.key,
      pageId: pageData.id,
      readBackOk,
      error: pageRes.ok ? undefined : pageData,
    };
  } else {
    results.confluencePageCreateAndRead = { ok: false, error: 'No Confluence space found' };
  }

  return results;
});

resolver.define('startQueueSpike', async ({ context }) => {
  const siteId = context.cloudId;
  const runId = `run-${Date.now()}`;
  const pushedAt = new Date().toISOString();

  await kvs.set(`ct:${siteId}:spike:queue:${runId}`, { status: 'queued', pushedAt });
  const { jobId } = await spikeQueue.push({
    body: { runId, siteId, pushedAt },
  });

  return { runId, jobId, status: 'queued' };
});

resolver.define('pollQueueSpike', async ({ payload, context }) => {
  const siteId = context.cloudId;
  const record = await kvs.get(`ct:${siteId}:spike:queue:${payload.runId}`);
  return record || { status: 'not_found' };
});

export const handler = resolver.getDefinitions();