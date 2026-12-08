import Resolver from '@forge/resolver';
import { kvs } from '@forge/kvs';

const resolver = new Resolver();

resolver.define('healthCheck', async ({ context }) => {
  const now = new Date().toISOString();
  await kvs.set('controltrace:lastPing', now);
  const stored = await kvs.get('controltrace:lastPing');

  return {
    status: 'ok',
    projectKey: context.extension?.project?.key || 'UNKNOWN',
    cloudId: context.cloudId,
    kvsVerifiedAt: stored,
  };
});

export const handler = resolver.getDefinitions();