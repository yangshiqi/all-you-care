import { afterEach, expect, it, vi } from 'vitest';
import { run } from '../../src/steps/deliver.js';
import type { StepContext } from '../../src/cli.js';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const receipt = JSON.stringify({ freshness: { version: 1, claims: [{
  title: 'Verified fact', fact: 'The verified action happened.',
  evidence: 'On December 18, 2026, the verified action happened.',
  eventDate: '2026-12-18', topic: 'test-topic', stage: 'released',
  sourceUrl: 'https://example.invalid/article', sourceId: 1, score: 9,
}] } });

function context(response: Response) {
  const effects: Record<string, unknown>[] = [];
  const keys: unknown[] = [];
  const q = {
    eq: (key: string, val: unknown) => { if (key === 'id') keys.push(val); return q; },
    gte: () => q, or: () => q, order: () => q, limit: () => q,
    select: () => q, maybeSingle: async () => ({ data: { pre_publish_id: 72, content_md: receipt } }),
    update: (value: Record<string, unknown>) => { effects.push(value); return q; },
    then: (resolve: (value: unknown) => unknown) => resolve({ data: [{ id: 73, delivery_attempt_count: 2 }] }),
  };
  const fetcher = vi.fn(async () => response);
  vi.stubGlobal('fetch', fetcher);
  vi.stubEnv('DELIVER_LIVE', '1');
  return {
    effects, keys, fetcher,
    ctx: {
      rowId: 73, channel: { name: 'ai', deliver: { url: 'https://example.invalid/send?type=ai' } },
      db: { from: () => q }, now: new Date('2026-12-19T02:00:00Z'),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as StepContext,
  };
}

it('persists zero-success 502 counts and per-recipient errors without acknowledging delivery', async () => {
  const summary = { success: false, results: [{ mode: 'ai', success: false,
    successCount: 0, failedCount: 2, errors: [{ email: 'one@example.invalid', error: 'provider refused' }] }] };
  const { ctx, effects, keys, fetcher } = context(Response.json(summary, { status: 502 }));
  await expect(run(ctx)).resolves.toMatchObject({ processed: 0, failed: 1 });
  expect(fetcher.mock.calls).toHaveLength(1);
  expect(keys).toContain(73);
  expect(effects.at(-1)).toMatchObject({
    delivering_at: null, delivery_attempt_count: 3,
    delivery_success_count: 0, delivery_failed_count: 2, delivery_response: summary,
  });
  expect(effects.some(e => e.delivered === true)).toBe(false);
});

it('does not treat a non-2xx response as delivered even if the body alleges success', async () => {
  const { ctx, effects } = context(Response.json({ success: true, results: [
    { mode: 'ai', success: true, successCount: 1, failedCount: 0 },
  ] }, { status: 503 }));
  await expect(run(ctx)).resolves.toMatchObject({ processed: 0, failed: 1 });
  expect(effects.some(e => e.delivered === true)).toBe(false);
});

it('leaves failure counts unset when a gateway 502 has no structured diagnostics', async () => {
  const { ctx, effects } = context(new Response('bad gateway', { status: 502 }));
  await expect(run(ctx)).resolves.toMatchObject({ processed: 0, failed: 1 });
  expect(effects.at(-1)).toMatchObject({ delivery_success_count: null, delivery_failed_count: null, delivery_response: null });
});
