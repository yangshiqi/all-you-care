// AI editorial admission: evidence is separate from collection/publication time.
// A scorer/embedding hit can suggest an item, never authorize publication.
export interface EvidenceSource {
  id: number;
  url: string;
  publishedAt: string | null;
  collectedAt: string;
  text: string;
}
export interface FreshCandidate {
  id: number;
  score: number;
  sourceIds: number[];
}
export interface Proposal {
  candidateId: number;
  sourceId: number;
  eventDate: string;
  evidence: string;
  topic: string;
  stage: string;
  title: string;
  fact: string;
  persona: 'creator' | 'engineer' | 'investor' | null;
}
export interface FreshClaim extends Proposal {
  score: number;
  sourceUrl: string;
  sourcePublishedAt: string | null;
  sourceCollectedAt: string;
}
export interface FreshnessReceipt {
  version: 1;
  claims: FreshClaim[];
}

const months = 'January February March April May June July August September October November December'.split(' ');

export function validDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}
export function daysBefore(day: string, offset: number): string {
  return new Date(Date.parse(day) - offset * 86_400_000).toISOString().slice(0, 10);
}
function inWindow(day: unknown, start: string, end: string): day is string {
  return validDay(day) && day >= start && day <= end;
}
export function sourceUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname === '/') return null;
    url.hash = '';
    return url.toString();
  } catch { return null; }
}
export const normalizeEvidence = (s: string) => s.replace(/\s+/g, ' ').trim();
const safeText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\r\n<>]/.test(value);
const keyPart = (s: unknown): s is string => typeof s === 'string' && /^[a-z0-9][a-z0-9_-]{1,95}$/.test(s);

// Match an explicit absolute date, not a source timestamp, relative word or
// a bare month/day. Editorial verification separately checks what it dates.
export function mentionsDay(quote: string, day: string): boolean {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const month = months[m - 1]!;
  const english = new RegExp(
    `\\b(?:(?:${month}|${month.slice(0, 3)}\\.?)\\s+0?${d}(?:st|nd|rd|th)?(?:,\\s*|\\s+)${y}|0?${d}(?:st|nd|rd|th)?\\s+(?:${month}|${month.slice(0, 3)}\\.?)\\s+${y})\\b`, 'i',
  );
  return new RegExp(`(?:^|[^0-9])${day}(?![0-9])`).test(quote) ||
    new RegExp(`${y}年\\s*0?${m}月\\s*0?${d}日`).test(quote) || english.test(quote);
}

export function validateProposal(
  value: unknown, candidates: ReadonlyMap<number, FreshCandidate>,
  sources: ReadonlyMap<number, EvidenceSource>, start: string, end: string,
): FreshClaim | null {
  if (!value || typeof value !== 'object') return null;
  const p = value as Proposal;
  const candidate = candidates.get(p.candidateId);
  const source = sources.get(p.sourceId);
  const url = sourceUrl(source?.url);
  if (!candidate || !source || !url || !candidate.sourceIds.includes(source.id)) return null;
  if (!inWindow(p.eventDate, start, end) || !keyPart(p.topic) || !keyPart(p.stage)) return null;
  if (!safeText(p.title, 100) || !safeText(p.fact, 300) || !safeText(p.evidence, 650)) return null;
  if (p.evidence.length < 18 || !normalizeEvidence(source.text).includes(normalizeEvidence(p.evidence)) || !mentionsDay(p.evidence, p.eventDate)) return null;
  if (p.persona !== null && !['creator', 'engineer', 'investor'].includes(p.persona)) return null;
  return {
    candidateId: candidate.id, sourceId: source.id, eventDate: p.eventDate,
    evidence: normalizeEvidence(p.evidence), topic: p.topic, stage: p.stage, title: p.title.trim(),
    fact: p.fact.trim(), persona: p.persona, score: candidate.score,
    sourceUrl: url, sourcePublishedAt: source.publishedAt, sourceCollectedAt: source.collectedAt,
  };
}

export const eventKey = (claim: FreshClaim): string => `${claim.topic}:${claim.stage}:${claim.eventDate}`;

export const evidenceKey = (claim: FreshClaim): string =>
  JSON.stringify([claim.eventDate, sourceUrl(claim.sourceUrl), normalizeEvidence(claim.evidence)]);

export function blocksAiPeriod(row: { published: boolean; claimed_at: string | null; content_md: string }, now: Date): boolean {
  return row.published !== false || !!readFreshness(row.content_md) ||
    (row.claimed_at !== null && Date.parse(row.claimed_at) >= now.getTime() - 30 * 60_000);
}

export function selectFreshClaims(
  proposed: readonly FreshClaim[], approvedIndexes: unknown, alreadyPublished: ReadonlySet<string>,
  publishedEvidence: ReadonlySet<string> = new Set(),
): FreshClaim[] {
  if (!Array.isArray(approvedIndexes)) return [];
  const approved = new Set(approvedIndexes.filter((n): n is number => Number.isSafeInteger(n) && n >= 0 && n < proposed.length));
  const seen = new Set(alreadyPublished);
  const seenEvidence = new Set(publishedEvidence);
  return proposed.filter((_c, i) => approved.has(i))
    .sort((a, b) => b.score - a.score || b.eventDate.localeCompare(a.eventDate))
    .filter(c => {
      const key = eventKey(c);
      const fingerprint = evidenceKey(c);
      if (seen.has(key) || seenEvidence.has(fingerprint)) return false;
      seen.add(key);
      seenEvidence.add(fingerprint);
      return true;
    });
}

export function readFreshness(content: string): FreshnessReceipt | null {
  try {
    const receipt = JSON.parse(content)?.freshness;
    if (receipt?.version !== 1 || !Array.isArray(receipt.claims) || receipt.claims.length === 0) return null;
    if (!receipt.claims.every((c: FreshClaim) => c && safeText(c.title, 100) &&
      safeText(c.fact, 300) && safeText(c.evidence, 650) && keyPart(c.topic) && keyPart(c.stage) &&
      validDay(c.eventDate) && mentionsDay(c.evidence, c.eventDate) && sourceUrl(c.sourceUrl) &&
      Number.isFinite(c.score) && Number.isSafeInteger(c.sourceId))) return null;
    return receipt as FreshnessReceipt;
  } catch { return null; }
}

export function weeklyFreshClaims(contents: string[], start: string, end: string): FreshClaim[] {
  const claims = contents.flatMap(content => readFreshness(content)?.claims ?? [])
    .filter(c => inWindow(c.eventDate, start, end));
  return selectFreshClaims(claims, claims.map((_c, i) => i), new Set());
}

export function issueEditorial(claims: readonly FreshClaim[]) {
  const top = claims.slice(0, 5);
  return { top, headline: top.slice(0, 2).map(c => c.title).join('；'), summary: top.map(c => c.fact).join('；') };
}

export function positiveRowId(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}
