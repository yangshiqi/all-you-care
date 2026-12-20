import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepContext } from '../../src/cli.js';
import type { ScoredDraftRow } from '../../src/lib/db.js';

const { llm } = vi.hoisted(() => ({ llm: vi.fn() }));
vi.mock('../../src/lib/llm.js', () => ({ callLlm: llm }));
vi.mock('../../src/lib/usage.js', () => ({ trackUsage: vi.fn() }));
import { admitDailyClaims } from '../../src/lib/freshnessEvidence.js';

const url = 'https://example.com/article/update';
const old = 'NVIDIA signed the agreement with Hugging Face on September 2, 2026.';
const current = 'On December 17, 2026, NVIDIA reaffirmed platform neutrality.';
const inputs = [{ id: 7, draft_id: 6, content: `#### NVIDIA 新签收购协议\n**链接**: ${url}\n**热度**: 9` }] as ScoredDraftRow[];
const proposal = {
  candidateId: 1, sourceId: 4, eventDate: '2026-12-17', evidence: current, topic: 'nvidia-hf',
  stage: 'reaffirmed-neutrality', title: '英伟达重申平台中立', fact: '英伟达重申维持平台中立。', persona: null,
};
const response = (json: unknown) => ({ json, provider: 'fixture', model: 'fixture', inputTokens: 1, outputTokens: 1 });

function context(sourceType: 'rss' | 'email' = 'rss') {
  const data: Record<string, unknown> = {
    drafts: [{ id: 6, source_item_ids: [4] }],
    news_items: [{ id: 4, content: old + ' ' + current, link: url, source_type: sourceType,
      pub_date: '2026-12-18T00:00:00Z', fetched_at: '2026-12-18T01:00:00Z' }],
  };
  return {
    channel: { name: 'ai', llm: { model: 'fixture', max_tokens: 2000 } },
    db: { from: (table: string) => ({
      select: () => ({ eq: () => ({ in: async () => ({ data: data[table], error: null }) }) }),
    }) },
    log: { info: vi.fn() },
  } as unknown as StepContext;
}
const run = (ctx = context()) => admitDailyClaims(ctx, inputs, '2026-12-17', '2026-12-18', new Set());

describe('article-to-editorial gate with offline provider and database fixtures', () => {
  beforeEach(() => llm.mockReset());

  it('allows the new action only; scorer and reviewer free-text titles cannot replace it', async () => {
    llm.mockResolvedValueOnce(response({ proposals: [
      { ...proposal, eventDate: '2026-09-02', evidence: old, stage: 'signed' },
      { ...proposal, title: '英伟达新签收购协议' },
      proposal,
    ] })).mockResolvedValueOnce(response({ approved: [1], headline: '回退模型重新写入已签协议' }));
    const selected = await run();
    expect(selected.map(s => s.title)).toEqual([proposal.title]);
    expect(llm).toHaveBeenCalledTimes(2);
  });

  it('rejects a fresh date inferred solely from the report date', async () => {
    llm.mockResolvedValueOnce(response({ proposals: [{ ...proposal, eventDate: '2026-12-18', evidence: old }] }));
    expect(await run()).toEqual([]);
    expect(llm).toHaveBeenCalledTimes(1);
  });

  it('does not silently bypass failed review when a provider returns 429', async () => {
    llm.mockResolvedValueOnce(response({ proposals: [proposal] }))
      .mockRejectedValueOnce(new Error('429: review providers unavailable'));
    await expect(run()).rejects.toThrow('429');
  });

  it('does not equate a fresh email digest with an original report', async () => {
    expect(await run(context('email'))).toEqual([]);
    expect(llm).not.toHaveBeenCalled();
  });
});


it('processes candidate 41 in a separately bounded extract batch', async () => {
  llm.mockReset();
  for (let i = 0; i < 4; i++) llm.mockResolvedValueOnce(response({ proposals: [] }));
  llm.mockResolvedValueOnce(response({ proposals: [{ ...proposal, candidateId: 41 }] }))
    .mockResolvedValueOnce(response({ approved: [0] }));
  const many = Array.from({ length: 41 }, (_, i) => ({
    ...inputs[0],
    id: i + 1,
    content: `#### Candidate ${i + 1}\n**链接**: ${url}\n**热度**: 9`,
  })) as ScoredDraftRow[];
  const result = await admitDailyClaims(context(), many, '2026-12-17', '2026-12-18', new Set());
  expect(result.map(x => x.candidateId)).toEqual([41]);
  expect(llm).toHaveBeenCalledTimes(6);
  expect(llm.mock.calls.slice(0, 5).map(([arg]) => JSON.parse(arg.prompt.split('数据：').at(-1)).candidates.length))
    .toEqual([10, 10, 10, 10, 1]);
});

it('fails on malformed extract and review responses, but honors explicit empty arrays', async () => {
  llm.mockReset().mockResolvedValueOnce(response({}));
  await expect(run()).rejects.toThrow('invalid proposals array');
  llm.mockReset().mockResolvedValueOnce(response({ proposals: [] }));
  await expect(run()).resolves.toEqual([]);
  llm.mockReset().mockResolvedValueOnce(response({ proposals: [proposal] })).mockResolvedValueOnce(response({}));
  await expect(run()).rejects.toThrow('invalid approved array');
  llm.mockReset().mockResolvedValueOnce(response({ proposals: [proposal] })).mockResolvedValueOnce(response({ approved: [] }));
  await expect(run()).resolves.toEqual([]);
});

it('continues past the persistent cursor for an oversized scored row', async () => {
  llm.mockReset();
  const one = [{ ...inputs[0], content: Array.from({ length: 51 }, (_, i) =>
    `#### Candidate ${i + 1}\n**链接**: ${url}\n**热度**: 9`).join('\n') }] as ScoredDraftRow[];
  for (let i = 0; i < 5; i++) llm.mockResolvedValueOnce(response({ proposals: [] }));
  const cursors = new Map<number, number>();
  const submit = (rows: ScoredDraftRow[]) => admitDailyClaims(context(), rows,
    '2026-12-17', '2026-12-18', new Set(), new Set(), new Set(), cursors);
  await expect(submit(one)).resolves.toEqual([]);
  expect(cursors.get(7)).toBe(50);
  expect(llm).toHaveBeenCalledTimes(5);
  llm.mockResolvedValueOnce(response({ proposals: [proposal] })).mockResolvedValueOnce(response({ approved: [0] }));
  await expect(submit([{ ...one[0]!, editorial_candidate_offset: cursors.get(7) }])).resolves.toHaveLength(1);
  expect(JSON.parse(llm.mock.calls[5]![0].prompt.split('数据：').at(-1)).candidates[0].title).toBe('Candidate 51');
  expect(cursors.get(7)).toBe(0);
});

it('carries only the unseen action when the first action from its row is retained', async () => {
  llm.mockReset().mockResolvedValueOnce(response({ proposals: [proposal] }))
    .mockResolvedValueOnce(response({ approved: [0] }));
  for (let i = 0; i < 4; i++) llm.mockResolvedValueOnce(response({ proposals: [] }));
  const heading = (name: string, score: number) => [
    '#### ' + name, '**链接**: ' + url, '**热度**: ' + score,
  ].join('\n');
  const rows = Array.from({ length: 50 }, (_, i) => ({
    ...inputs[0]!, id: i + 7, content: heading('First action ' + i, 9),
  }));
  rows[0]!.content += '\n' + heading('Unseen independent action', 8);
  const accepted = new Set<number>();
  const continuations = new Map<number, string>();
  const selected = await admitDailyClaims(context(), rows, '2026-12-17', '2026-12-18',
    new Set(), new Set(), accepted, new Map(), continuations);
  expect(selected.map(c => c.title)).toEqual([proposal.title]);
  expect([...accepted]).toEqual([7]);
  expect(continuations.get(7)).toContain('Unseen independent action');
  expect(continuations.get(7)).not.toContain('First action');
  expect(continuations.size).toBe(1);
});
