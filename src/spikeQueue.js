import { kvs } from '@forge/kvs';

export const handler = async (event) => {
  const { runId, siteId, pushedAt } = event.body || {};
  if (!runId || !siteId) {
    console.error('Missing runId or siteId in queue event body');
    return;
  }

  await kvs.set(`ct:${siteId}:spike:queue:${runId}`, {
    status: 'consumed',
    pushedAt,
    consumedAt: new Date().toISOString(),
  });
};