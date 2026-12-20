import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyAiScoreFreshness } from '../../src/lib/scoreFreshness.js';
import { parseScoredEvents } from '../../src/lib/eventDedup.js';
import { aiEditorialWindow } from '../../src/lib/time.js';
import { run } from '../../src/steps/score.js';
import type { StepContext } from '../../src/cli.js';

const call = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/llm.js', () => ({ callLlm: call }));
vi.mock('../../src/lib/usage.js', () => ({ trackUsage: vi.fn() }));

const url = 'https://example.invalid/report';
const old = 'NVIDIA signed the agreement on September 2, 2026.';
const fresh = 'On December 17, 2026, NVIDIA reaffirmed platform neutrality.';
const publication = 'Published on September 2, 2026 by the reporting team.';
const original = { id: 1, url, text: [old, fresh, publication].join(' ') };
const oldEvent = { title: '原签约', description: '9 月签署的协议', links: [url], score: null,
  event: { date: '2026-09-02', evidence: old, sourceId: 1 } };
const newEvent = { title: '重申平台中立', description: '此次只重申平台中立', links: [url], score: 8,
  event: { date: '2026-12-17', evidence: fresh, sourceId: 1 } };
const window = { start: '2026-12-17', end: '2026-12-18' };
const score = (...events: unknown[]) => applyAiScoreFreshness({ events }, [original], window.start, window.end, async () => [0]);

describe('AI scoring prefilter', () => {
  it('drops the expressly stale signed deal, not the independently dated new action in the same report', async () => {
    const result = await score(oldEvent, newEvent);
    expect(result).toMatchObject({ stale: 1, retained: 1, pending: 0 });
    expect(parseScoredEvents(result.content)).toEqual([{ title: newEvent.title, links: [url],
      description: newEvent.description, score: 8 }]);
  });
  it.each([
    { ...oldEvent, event: null },
    { ...oldEvent, event: { ...oldEvent.event, sourceId: 999 } },
    { ...oldEvent, links: ['https://example.invalid/different'] },
    { ...oldEvent, event: { ...oldEvent.event, evidence: publication } },
    { ...oldEvent, event: { ...oldEvent.event, evidence: old + ' ' + fresh } },
    { ...oldEvent, event: { ...oldEvent.event, evidence: 'NVIDIA signed the deal on September 2, 2026.' } },
    { ...oldEvent, event: { ...oldEvent.event, date: '2027-02-30' } },
  ])('keeps ambiguous or unbound events for independent verification', async event => {
    const result = await score(event);
    expect(result).toMatchObject({ stale: 0, retained: 1, pending: 1 });
    expect(result.content).toContain('待核实');
    expect(parseScoredEvents(result.content)[0]?.description).toBe(event.description);
  });
  it('does not use whitespace-only or malformed output as an empty editorial result', async () => {
    await expect(applyAiScoreFreshness({ events: [{ title: 'junk' }] }, [], window.start, window.end)).rejects.toThrow();
    await expect(applyAiScoreFreshness(null, [], window.start, window.end)).rejects.toThrow();
  });
  it('matches the Monday catch-up window and does not borrow publication timestamps', async () => {
    expect(aiEditorialWindow(new Date('2026-12-21T00:00:00Z'))).toEqual({ start: '2026-12-19', end: '2026-12-21' });
    expect(aiEditorialWindow(new Date('2026-12-22T00:00:00Z'))).toEqual({ start: '2026-12-21', end: '2026-12-22' });
    expect(await applyAiScoreFreshness({ events: [oldEvent] }, [], window.start, window.end)).toMatchObject({ pending: 1, stale: 0 });
  });
});

function context() {
  const selected = vi.fn();
  const rpc = vi.fn().mockResolvedValue({ data: [{ id: 8, source_item_ids: [1], content: url, claim_id: 'claim-8' }] });
  const update = vi.fn();
  const q = {
    select: () => q, eq: (key: string, value: unknown) => { selected(key, value); return q; }, in: () => q,
    update: (data: unknown) => { update(data); return q; },
    then: (resolve: Function) => resolve({ data: [{ id: 1, link: url, content: original.text }] }),
  };
  const ctx = { db: { rpc, from: () => q }, now: new Date('2026-12-18T01:30:00Z'),
    channelDir: new URL('../../src/channels/ai/', import.meta.url).pathname,
    log: { info: vi.fn(), warn: vi.fn() }, channel: { name: 'ai', thresholds: { score_batch_size: 10 },
      llm: { model: 'fixture', max_tokens: 2000 } },
  } as unknown as StepContext;
  return { ctx, rpc, update, selected };
}
describe('scoring step integration', () => {
  beforeEach(() => call.mockReset());
  it('commits only the retained event to the existing scored queue format', async () => {
    const { ctx, rpc, update } = context();
    call.mockResolvedValueOnce({ json: { events: [oldEvent, newEvent] } }).mockResolvedValueOnce({ json: { stale: [0] } });
    await expect(run(ctx)).resolves.toMatchObject({ processed: 1, failed: 0 });
    expect(rpc.mock.calls[1]).toEqual(['score_commit', expect.objectContaining({ p_scored_content: expect.stringContaining(newEvent.title) })]);
    expect(rpc.mock.calls[1]![1].p_scored_content).not.toContain(oldEvent.title);
    expect(call).toHaveBeenCalledWith(expect.objectContaining({ expectJson: true, prompt: expect.stringContaining(window.start) }));
    expect(update).not.toHaveBeenCalled();
  });
  it('completes an all-stale draft without an empty score row or retry penalty', async () => {
    const { ctx, rpc, selected, update } = context();
    call.mockResolvedValueOnce({ json: { events: [oldEvent] } }).mockResolvedValueOnce({ json: { stale: [0] } });
    await expect(run(ctx)).resolves.toMatchObject({ processed: 0, skipped: 1, failed: 0 });
    expect(rpc).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledWith({ scored: true, claimed_at: null, claim_id: null, last_error: null });
    expect(selected).toHaveBeenCalledWith('claim_id', 'claim-8');
  });
  it('retries empty extraction from a nonempty draft instead of discarding it', async () => {
    const { ctx, rpc, update } = context();
    call.mockResolvedValue({ json: { events: [] } });
    await expect(run(ctx)).resolves.toMatchObject({ processed: 0, skipped: 0, failed: 1 });
    expect(rpc.mock.calls.map(c => c[0])).toEqual(['claim_for_score', 'mark_failed_draft']);
    expect(update).not.toHaveBeenCalled();
  });
  it.each([false, true])('keeps the new action paired with the old signing quote (review down: %s)', async unavailable => {
    const { ctx, rpc, update } = context();
    call.mockResolvedValueOnce({ json: { events: [{ ...newEvent, event: oldEvent.event }] } });
    if (unavailable) call.mockRejectedValueOnce(new Error('429 fixture'));
    else call.mockResolvedValueOnce({ json: { stale: [] } });
    await expect(run(ctx)).resolves.toMatchObject({ processed: 1, failed: 0 });
    expect(call.mock.calls[1]![0].prompt).toContain(newEvent.title);
    expect(rpc.mock.calls[1]![1].p_scored_content).toContain(newEvent.title);
    expect(rpc.mock.calls[1]![1].p_scored_content).toContain('待核实');
    expect(update).not.toHaveBeenCalled();
  });
  it('treats invalid model output as a retryable failure, not an editorial discard', async () => {
    const { ctx, rpc, update } = context();
    call.mockResolvedValue({ json: {} });
    await expect(run(ctx)).resolves.toMatchObject({ processed: 0, skipped: 0, failed: 1 });
    expect(rpc.mock.calls[1]?.[0]).toBe('mark_failed_draft');
    expect(update).not.toHaveBeenCalled();
  });
});
