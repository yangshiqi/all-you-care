import { describe, expect, it } from 'vitest';
import {
  blocksAiPeriod, daysBefore, eventKey, evidenceKey, issueEditorial, positiveRowId, readFreshness, selectFreshClaims,
  validateProposal, weeklyFreshClaims, type EvidenceSource, type FreshCandidate, type FreshClaim, type Proposal,
} from '../../src/lib/freshness.js';

// Synthetic source excerpts based on the incident timeline, not verbatim quotations.
// The source publication / collection timestamps deliberately differ from event dates.
const anth = 'Anthropic publicly filed its S-1 on October 26, 2026.';
const ipoListed = 'Anthropic began trading on Nasdaq on November 19, 2026.';
const agreed = 'NVIDIA signed the agreement with Hugging Face on September 2, 2026.';
const reaffirmed = 'On December 17, 2026, NVIDIA reaffirmed its commitment to platform neutrality.';
const items: EvidenceSource[] = [
  { id: 1, url: 'https://www.anthropic.com/news/s1-sec', publishedAt: '2026-12-18T00:00:00Z', collectedAt: '2026-12-18T01:00:00Z', text: anth },
  { id: 2, url: 'https://www.anthropic.com/news/ipo-close', publishedAt: null, collectedAt: '2026-11-19T20:00:00Z', text: ipoListed },
  { id: 3, url: 'https://example.com/article/platform-neutrality', publishedAt: '2026-12-18T00:00:00Z', collectedAt: '2026-12-18T01:00:00Z', text: agreed + ' ' + reaffirmed },
];
const sources = new Map(items.map(s => [s.id, s]));
const candidates = new Map<number, FreshCandidate>([[1, { id: 1, score: 9, sourceIds: [1, 2] }],
  [2, { id: 2, score: 8, sourceIds: [3] }]]);
const filing: Proposal = {
  candidateId: 1, sourceId: 1, eventDate: '2026-10-26', evidence: anth,
  topic: 'anthropic-ipo', stage: 's1-filed', title: 'Anthropic 公开提交 S-1', fact: 'Anthropic 已公开提交 S-1。', persona: null,
};
const listing: Proposal = {
  ...filing, sourceId: 2, eventDate: '2026-11-19', evidence: ipoListed,
  stage: 'listed', title: 'Anthropic 在纳斯达克上市', fact: 'Anthropic 股票开始在纳斯达克交易。',
};
const newUpdate: Proposal = {
  candidateId: 2, sourceId: 3, eventDate: '2026-12-17', evidence: reaffirmed,
  topic: 'nvidia-hf-platform', stage: 'neutrality-reaffirmed', title: '英伟达重申平台中立', fact: '英伟达重申维持平台中立。', persona: null,
};
const admit = (p: unknown, start = '2026-12-17', end = '2026-12-18') =>
  validateProposal(p, candidates, sources, start, end);
const receipt = (...claims: FreshClaim[]) => JSON.stringify({ freshness: { version: 1, claims } });

describe('evidence-bound AI editorial admission', () => {
  it('#268: does not use today’s publication or collection date to admit an old filing', () => {
    expect(admit(filing)).toBeNull();
    expect(admit({ ...filing, eventDate: '2026-12-18' })).toBeNull();
    expect(selectFreshClaims([], [], new Set())).toEqual([]);
  });

  it('accepts a new stage even if another stage of the same IPO has already appeared', () => {
    const first = admit(filing, '2026-10-25', '2026-10-26')!;
    const second = admit(listing, '2026-11-18', '2026-11-19')!;
    expect(selectFreshClaims([second], [0], new Set([eventKey(first)]))).toEqual([second]);
    expect(second.sourcePublishedAt).toBeNull();
    expect(second.eventDate).toBe('2026-11-19');
  });

  it('#269: keeps the reaffirmation, not the old deal or fabricated new signing', () => {
    expect(admit({ ...newUpdate, eventDate: '2026-09-02', evidence: agreed })).toBeNull();
    const valid = admit(newUpdate)!;
    const reviewRejectsUnsupportedTitle = { ...valid, title: '英伟达新签收购协议' };
    const selected = selectFreshClaims([reviewRejectsUnsupportedTitle, valid], [1], new Set());
    const { headline, summary, top } = issueEditorial(selected);
    expect(headline).toBe('英伟达重申平台中立');
    expect(summary).not.toContain('收购');
    expect(top.map(c => c.title)).toEqual([valid.title]);
  });

  it('rejects URLs without evidence lineage and rejects invented/date-only evidence', () => {
    expect(admit({ ...newUpdate, sourceId: 1 })).toBeNull();
    expect(admit({ ...newUpdate, evidence: 'On December 17, 2026, NVIDIA signed an agreement.' })).toBeNull();
    expect(admit({ ...newUpdate, evidence: 'December 17, 2026' })).toBeNull();
    expect(admit({ ...newUpdate, eventDate: '2026-02-30' }, '2026-02-27', '2026-03-01')).toBeNull();
    expect(admit(newUpdate, '2026-12-18', '2026-12-20')).toBeNull();
  });

  it('fails closed on missing/invalid review (including provider failure/fallback output)', () => {
    const valid = admit(newUpdate)!;
    for (const response of [undefined, null, [], { headline: valid.title }, ['0', -1, 2]]) {
      expect(selectFreshClaims([valid], response, new Set())).toEqual([]);
    }
    expect(selectFreshClaims([valid, valid], [0, 1], new Set())).toEqual([valid]);
    expect(selectFreshClaims([valid], [0], new Set([eventKey(valid)]))).toEqual([]);
  });

  it('#270: weekly refuses legacy text and uses event date, not issue date', () => {
    const oldFiling = admit(filing, '2026-10-25', '2026-10-26')!;
    const current = admit(newUpdate)!;
    const legacy = JSON.stringify({ date: '2026-12-18', top_picks: [filing] });
    expect(readFreshness(legacy)).toBeNull();
    expect(weeklyFreshClaims([legacy, receipt(oldFiling)], '2026-12-14', '2026-12-19')).toEqual([]);
    expect(weeklyFreshClaims([legacy, receipt(oldFiling, current), receipt(current)], '2026-12-14', '2026-12-19')).toEqual([current]);
  });

  it('rejects missing and malformed workflow row identifiers', () => {
    for (const value of [undefined, '', '0', '-1', '1.2', '1e2', '9007199254740992']) {
      expect(positiveRowId(value)).toBeUndefined();
    }
    expect(positiveRowId('270')).toBe(270);
    expect(daysBefore('2027-01-01', 2)).toBe('2026-12-30');
  });
});

it('recognizes the same dated source evidence across issues even when model aliases change', () => {
  const first = admit(newUpdate)!;
  const alias = { ...first, topic: 'hf-news', stage: 'restated' };
  const next = { ...alias, eventDate: '2026-12-18', evidence: 'A separate follow-up on December 18, 2026.' };
  expect(selectFreshClaims([alias, next], [0, 1], new Set([eventKey(first)]), new Set([evidenceKey(first)]))).toEqual([next]);
});

it('does not reserve a new period for an unpublished legacy row, but retains valid receipts and active claims', () => {
  const now = new Date('2026-12-18T01:00:00Z');
  const legacy = { content_md: '{"title":"legacy"}', published: false, claimed_at: null };
  expect(blocksAiPeriod(legacy, now)).toBe(false);
  expect(blocksAiPeriod({ ...legacy, published: true }, now)).toBe(true);
  expect(blocksAiPeriod({ ...legacy, claimed_at: '2026-12-18T00:55:00Z' }, now)).toBe(true);
  expect(blocksAiPeriod({ ...legacy, content_md: receipt(admit(newUpdate)!) }, now)).toBe(true);
});
