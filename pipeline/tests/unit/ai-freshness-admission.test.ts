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
