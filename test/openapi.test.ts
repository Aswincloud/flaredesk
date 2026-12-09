import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import spec from '../docs/openapi.json';
import { createApiKey } from '../src/lib/apikeys';
import { scoped } from '../src/lib/db';
import { BASE, makeWorkspace } from './helpers';

describe('OpenAPI spec', () => {
  it('documents only endpoints that exist', async () => {
    const w = await makeWorkspace();
    const { key } = await createApiKey(scoped(env.DB, w.workspaceId), 'spec', w.userId);
    const paths = Object.keys((spec as { paths: Record<string, Record<string, unknown>> }).paths);
    expect(paths.length).toBeGreaterThanOrEqual(10);
    for (const p of paths) {
      const methods = Object.keys((spec as { paths: Record<string, Record<string, unknown>> }).paths[p]!).filter((m) => ['get', 'post', 'patch'].includes(m));
      const url = p.replace(/\{[^}]+\}/g, '999999');
      for (const m of methods) {
        const res = await exports.default.fetch(
          new Request(`${BASE}/api/v1${url}`, {
            method: m.toUpperCase(),
            headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
            ...(m === 'get' ? {} : { body: '{}' }),
          }),
        );
        const body = (await res.json()) as { error?: { message?: string } };
        // The router's catch-all says "Unknown endpoint."; real routes answer with their own errors.
        expect(body.error?.message, `${m.toUpperCase()} ${p}`).not.toBe('Unknown endpoint.');
      }
    }
  });
});
