import { expect, it, vi } from 'vitest';
import type { StepContext } from '../../src/cli.js';
import { run } from '../../src/steps/merge.js';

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
  expect(rpc.mock.calls.map(call => call[0])).toEqual(['merge_commit']);
  expect(rpc.mock.calls[0]![1].p_source_scored_ids).toEqual([51]);
  expect(values).toHaveBeenCalledTimes(51);
  expect(order).toHaveBeenCalledWith('created_at', { ascending: false });
  expect(filters.mock.calls).toEqual([['id', older.map(row => row.id)], ['id', [51, 52]]]);
  expect(values.mock.calls.every(([value]) => JSON.stringify(value) === '{"claimed_at":null,"claim_id":null}')).toBe(true);
  expect(unlock.mock.calls.flat()).toEqual([...older.map(row => row.claim_id), 'outside-review-cap']);
});
