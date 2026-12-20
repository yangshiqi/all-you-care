import { expect, it, vi } from 'vitest';
import type { StepContext } from '../../src/cli.js';
import { run } from '../../src/steps/merge.js';
import { claimRecentAiMerge, finishAiMergeClaim } from '../../src/lib/db.js';

const mock = vi.hoisted(() => ({ admit: vi.fn(), cover: vi.fn() }));
vi.mock('../../src/lib/freshnessEvidence.js', () => ({ admitDailyClaims: mock.admit }));
vi.mock('../../src/lib/coverImage.js', () => ({ pickCoverImage: mock.cover }));

it('moves beyond a held first batch, then releases it without charging retries', async () => {
  mock.admit.mockResolvedValueOnce([]).mockImplementationOnce(async (_ctx, _rows, _start, _end, _past, _fingerprints, accepted: Set<number>) => {
    accepted.add(51);
    return [{
    title: 'A qualifying fact', fact: 'A qualifying fact happened.', eventDate: '2026-12-18',
    sourceUrl: 'https://example.com/news', persona: null, score: 7,
    }];
  });
  mock.cover.mockResolvedValue({ url: null });
  const older = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, claim_id: 'older-' + i, attempt_count: 2 }));
  const newer = [{ id: 51, claim_id: 'newer', attempt_count: 0 },
    { id: 52, claim_id: 'outside-review-cap', attempt_count: 0 }];
  const rpc = vi.fn().mockResolvedValueOnce({ data: 80 });
  const values = vi.fn();
  const unlock = vi.fn();
  const order = vi.fn();
  const filters = vi.fn();
  const queued = [older, newer];
  const from = vi.fn((table: string) => {
    const data = [{ id: 42, title: 'old draft', published: false, claimed_at: null, content_md: '{}' }];
    const q = { select: () => q, eq: () => q, gte: () => q, order: () => q,
      then: (resolve: (value: unknown) => unknown) => resolve({ data, error: null }),
    };
    if (table !== 'scored_drafts') return q;
    const picks = {
      eq: () => picks, lt: () => picks, or: () => picks,
      order: (key: string, value: unknown) => { order(key, value); return picks; },
      limit: async () => ({ data: queued[0]?.map(row => ({ id: row.id })) ?? [], error: null }),
    };
    const take = {
      in: (key: string, value: unknown) => { filters(key, value); return take; },
      eq: () => take, lt: () => take, or: () => take,
      select: async () => ({ data: queued.shift(), error: null }),
    };
    const release = {
      eq: (k: string, v: unknown) => { if (k === 'claim_id') unlock(v); return release; },
      then: (resolve: (value: unknown) => unknown) => resolve({ error: null }),
    };
    return { select: () => picks, update: (value: { claim_id: string | null }) => {
      if (value.claim_id !== null) return take;
      values(value); return release;
    } };
  });
  const ctx = { channel: { name: 'ai' }, db: { from, rpc },
    log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() }, now: new Date('2026-12-18T01:00:00Z'),
  } as unknown as StepContext;
  await expect(run(ctx)).resolves.toMatchObject({ rowId: 80, processed: 1, skipped: 51, failed: 0 });
  expect(rpc.mock.calls.map(call => call[0])).toEqual(['merge_commit_ai_page']);
  expect(rpc.mock.calls[0]![1].p_rows).toEqual([{ id: 51, claim_id: 'newer', continuation: null }]);
  expect(values).toHaveBeenCalledTimes(51);
  expect(order).toHaveBeenCalledWith('editorial_queue_at', { ascending: true });
  expect(filters.mock.calls).toEqual([['id', older.map(row => row.id)], ['id', [51, 52]]]);
  for (const [value] of values.mock.calls) {
    expect(value).toEqual({ claimed_at: null, claim_id: null, editorial_queue_at: expect.any(String) });
  }
  expect(unlock.mock.calls.flat()).toEqual([...older.map(row => row.claim_id), 'outside-review-cap']);
});


it('rotates beyond 250 holds across runs without letting later arrivals leapfrog', async () => {
  const rows = Array.from({ length: 251 }, (_, i) => ({
    id: i + 1, editorial_queue_at: '2026-12-17T00:00:00.000Z',
    claimed_at: null as string | null, claim_id: null as string | null, attempt_count: 0,
  }));
  const db = { from: () => ({
    select: () => {
      const ordering: string[] = [];
      const q = {
        eq: () => q, lt: () => q, or: () => q,
        order: (key: string) => { ordering.push(key); return q; },
        limit: async (n: number) => {
          expect(ordering).toEqual(['editorial_queue_at', 'id']);
          return { error: null, data: rows.filter(r => !r.claim_id)
            .sort((a, b) => a.editorial_queue_at.localeCompare(b.editorial_queue_at) || a.id - b.id).slice(0, n) };
        },
      };
      return q;
    },
    update: (values: Record<string, unknown>) => {
      let ids: number[] = [];
      let token: string | null = null;
      const matching = () => rows.filter(row => ids.includes(row.id) &&
        (values.claim_id === null ? row.claim_id === token : !row.claim_id));
      const q = {
        eq: (key: string, value: unknown) => { if (key === 'id') ids = [value as number]; if (key === 'claim_id') token = value as string; return q; },
        in: (_key: string, picked: number[]) => { ids = picked; return q; }, lt: () => q, or: () => q,
        select: async () => ({ error: null, data: matching().map(row => ({ ...Object.assign(row, values) })) }),
        then: (resolve: (value: unknown) => unknown) => { matching().forEach(row => Object.assign(row, values)); return resolve({ error: null }); },
      };
      return q;
    },
  }) } as unknown as StepContext['db'];
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-12-18T00:00:00Z'));
    const held = [];
    for (let i = 0; i < 5; i++) held.push(...await claimRecentAiMerge(db, 50));
    expect(held.map(r => r.id)).toEqual(Array.from({ length: 250 }, (_, i) => i + 1));
    await Promise.all(held.map(row => finishAiMergeClaim(db, row)));
    rows.push(...Array.from({ length: 250 }, (_, i) => ({
      id: 252 + i, editorial_queue_at: '2026-12-18T00:01:00.000Z',
      claimed_at: null, claim_id: null, attempt_count: 0,
    })));
    vi.setSystemTime(new Date('2026-12-18T00:02:00Z'));
    const next = await claimRecentAiMerge(db, 50);
    expect(next.map(row => row.id).sort((a, b) => a - b)).toEqual([...Array.from({ length: 49 }, (_, i) => i + 1), 251]);
    expect(rows.every(row => row.attempt_count === 0)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
