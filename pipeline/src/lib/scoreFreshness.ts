import sanitizeHtml from 'sanitize-html';
import { z } from 'zod';
import { mentionsDay, normalizeEvidence, sourceUrl, validDay } from './freshness.js';

// Only complete dates can support a discard. Multiple dates in the quote are
// ambiguous at this stage; the independent merge gate can resolve them.
const ABSOLUTE_DATE = /\b\d{4}-\d{2}-\d{2}\b|\d{4}年\s*\d{1,2}月\s*\d{1,2}日|\b(?:(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*|\s+)\d{4}|\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{4})\b/gi;
// Timestamp labels and datelines are never event evidence on their own.
const PUBLICATION_LABEL = /^(?:\[?\s*(?:published|posted|updated|last updated|publication date|发布时间|发布日期|发稿时间|更新时间)\s*(?:on\b|[:：]|\d))/i;
const eventLine = (limit: number) => z.string().trim().min(1).max(limit).regex(/^[^\r\n<>]+$/);
const resultSchema = z.object({
  events: z.array(z.object({
    title: eventLine(180),
    description: eventLine(500),
    links: z.array(z.url()).max(8),
    score: z.number().min(0).max(10).nullable(),
    event: z.object({
      date: z.string(),
      evidence: z.string().min(18).max(600),
      sourceId: z.number().int().positive(),
    }).nullable(),
  })).max(100),
});

export type ScoreEvidence = { id: number; url: string; text: string };

export function scoreEvidenceForDraft(rows: { id: number; link: string | null;
  link_canonical: string | null; content: string | null }[], draftContent: string): ScoreEvidence[] {
  const excerpts = rows.flatMap(row => {
    const url = sourceUrl(row.link_canonical ?? row.link);
    const text = normalizeEvidence(sanitizeHtml((row.content ?? '').replace(/<\/[^>]+>/g, '$& '),
      { allowedTags: [], allowedAttributes: {} })).slice(0, 1100);
    return url && text ? [{ id: row.id, url, text,
      referenced: draftContent.includes(url) || (!!row.link && draftContent.includes(row.link)) }] : [];
  });
  return excerpts.sort((a, b) => Number(b.referenced) - Number(a.referenced)).slice(0, 24)
    .map(({ id, url, text }) => ({ id, url, text }));
}

export type StaleProposal = {
  index: number; title: string; description: string; date: string; quote: string; source: ScoreEvidence;
};

export async function applyAiScoreFreshness(output: unknown, sources: ScoreEvidence[], start: string, end: string,
  reviewStale?: (proposals: StaleProposal[]) => Promise<unknown>,
) {
  const { events } = resultSchema.parse(output);
  const byId = new Map(sources.map(source => [source.id, source]));
  if (events.length === 0) throw new Error('AI score returned no candidates; not a verified all-stale draft');
  const proposals: StaleProposal[] = [];
  const candidates = events.map((evt, index) => {
    const ref = evt.event;
    const original = ref ? byId.get(ref.sourceId) : undefined;
    const links = new Set(evt.links.map(sourceUrl).filter((url): url is string => !!url));
    const quote = ref ? normalizeEvidence(ref.evidence) : '';
    const backed = ref && original && links.has(original.url) && validDay(ref.date)
      && original.text.includes(quote) && quote.length >= 18 && !PUBLICATION_LABEL.test(quote)
      && [...quote.matchAll(ABSOLUTE_DATE)].length === 1 && mentionsDay(quote, ref.date);
    const old = !!backed && ref.date < start;
    if (old && proposals.length < 16) {
      proposals.push({ index, title: evt.title, description: evt.description, date: ref.date, quote, source: original });
    }
    return { evt, index, links, old, needsReview: !backed || ref.date > end };
  });
  // Source, literal quote and date nominate an event; an independent reviewer
  // must match that quote to this exact action before scoring can discard it.
  const accepted = proposals.length ? await reviewStale?.(proposals) : undefined;
  const eligible = new Set(proposals.map(p => p.index));
  const approved = Array.isArray(accepted) && accepted.every(i => Number.isSafeInteger(i) && eligible.has(i))
    ? new Set<number>(accepted) : new Set<number>();
  let stale = 0;
  let pending = 0;
  const blocks: string[] = [];
  for (const candidate of candidates) {
    const { evt, links, index, old } = candidate;
    if (old && approved.has(index)) { stale++; continue; }
    const needsReview = candidate.needsReview || old;
    if (needsReview) pending++;
    // Preserve the existing scored_drafts Markdown contract; a score can only
    // order candidates, never give editorial permission to publish.
    blocks.push([
      `#### ${evt.title}`,
      `**原文**: ${evt.description}`,
      `**链接**: ${[...links].join(' | ')}`,
      ...(needsReview ? ['**时间状态**: 待核实'] : []),
      `**热度**: ${evt.score ?? 6}/10`,
    ].join('\n'));
  }
  return { content: blocks.join('\n\n'), retained: blocks.length, pending, stale };
}
