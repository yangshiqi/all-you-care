// pipeline/src/steps/merge.ts
import type { StepContext, StepResult } from '../cli.js';
import { resolveLlm } from '../channels/types.js';
import { claim, claimRecentAiMerge, commit, finishAiMergeClaim, markFailed } from '../lib/db.js';
import { callLlm } from '../lib/llm.js';
import { loadPrompt } from '../lib/prompt.js';
import { pickCoverImage } from '../lib/coverImage.js';
import { aiEditorialWindow, todayCst } from '../lib/time.js';
import type { ScoredDraftRow } from '../lib/db.js';
import { blocksAiPeriod, eventKey, evidenceKey, issueEditorial, readFreshness } from '../lib/freshness.js';
import { admitDailyClaims } from '../lib/freshnessEvidence.js';
import { trackUsage } from '../lib/usage.js';
import { runInfraMerge } from './infraMerge.js';

// ----- types ---------------------------------------------------------------

type Persona = 'creator' | 'engineer' | 'investor';

// Legacy SNOW output (still a single LLM call producing markdown content).
interface LegacyMergeOutput {
  title: string;
  date?: string;
  summary?: string;
  tags?: string[];
  content?: string;
}

// This step is the only producer of AI daily editorial receipts. Do not feed
// unverified events or old titles into a free-text headline generator.
async function runAiMerge(ctx: StepContext, claimed: ScoredDraftRow[], acceptedRows: Set<number>, nextOffsets: Map<number, number>): Promise<number | undefined> {
  const { channel, db, log, now, dryRun } = ctx;
  const today = todayCst(now);
  if (dryRun) return undefined;

  // Normal runs cover the previous and current Beijing calendar days. Monday
  // also admits Saturday because there is no Sunday daily issue.
  const { start } = aiEditorialWindow(now);
  // A valid receipt reserves its approved claims during recovery even if the
  // issue has not published yet. Receipt-less legacy rows reserve nothing.
  const { data: recent, error } = await db.from('pre_publish')
    .select('content_md').eq('channel', 'ai').eq('issue_type', 'daily')
    .gte('created_at', `${start}T00:00:00+08:00`);
  if (error) throw new Error(`freshness history: ${error.message}`);
  const previous = (recent ?? []).flatMap(r => readFreshness(r.content_md)?.claims ?? []);
  const continuations = new Map<number, string>();
  const claims = await admitDailyClaims(ctx, claimed, start, today.date,
    new Set(previous.map(eventKey)), new Set(previous.map(evidenceKey)), acceptedRows, nextOffsets, continuations);
  if (!claims.length) {
    log.warn({ event: 'freshness_hold', start, end: today.date }, 'no verified new AI facts; issue held');
    return undefined;
  }
  const { top, headline, summary } = issueEditorial(claims);
  const label = `${Number(today.date.slice(5, 7))}月${Number(today.date.slice(8, 10))}日`;
  const title = `[AI]news - ${label}新闻早报：${headline}`;
  const cover = await pickCoverImage(db, channel, channel.name, log);
  const asCard = (c: typeof claims[number]) => ({
    title: c.title, description: `${c.eventDate}：${c.fact}`, links: [c.sourceUrl], score: c.score,
  });
  const rest = claims.slice(top.length);
  const finalPayload = {
    title, date: today.date, summary, tags: [],
    top_picks: top.map(c => ({ ...asCard(c), why_matters: '' })),
    by_persona: {
      creator: rest.filter(c => c.persona === 'creator').map(asCard),
      engineer: rest.filter(c => c.persona === 'engineer').map(asCard),
      investor: rest.filter(c => c.persona === 'investor').map(asCard),
    },
    general: rest.filter(c => c.persona === null).map(c => ({ title: c.title, link: c.sourceUrl })),
    cover: { description: cover.description, link: cover.link },
    freshness: { version: 1, claims },
  };
  const id = await commit.mergeAiPage(db, {
    title, summary, contentMd: JSON.stringify(finalPayload), tags: [], coverImage: cover.url,
    rows: claimed.filter(row => acceptedRows.has(row.id)).map(row => ({
      id: row.id, claim_id: row.claim_id, continuation: continuations.get(row.id) ?? null,
    })),
  });
  log.info({ event: 'merge_ok', pre_publish_id: id, title, top_picks: top.length, approved_claims: claims.length }, '');
  return id;
}

// ----- SNOW channel: untouched legacy single-LLM flow ----------------------

async function runLegacyMerge(
  ctx: StepContext,
  claimedContents: string[],
  claimedIds: number[],
) {
  const { channel, channelDir, db, log, dryRun } = ctx;

  const oldCutoff = new Date(
    Date.now() - channel.windows.merge_old_lookback_hours * 3_600_000,
  ).toISOString();
  const { data: oldRows, error: oldErr } = await db
    .from('scored_drafts')
    .select('id, content')
    .eq('channel', channel.name)
    .eq('published', true)
    .gte('created_at', oldCutoff)
    .order('created_at', { ascending: false })
    .limit(100);
  if (oldErr) log.warn({ event: 'merge_old_fetch_fail', err: oldErr.message }, '');

  const oldDigest = (oldRows ?? []).map((r: { id: number; content: string }) => {
    const titleM = r.content.match(/####\s+(.+)/);
    return {
      title: titleM?.[1]?.trim() ?? '(no title)',
      summary: r.content.slice(0, 200).replace(/\s+/g, ' ').trim(),
    };
  });
  const payload = { new: claimedContents, old: oldDigest };
  const prompt = await loadPrompt(channelDir, 'merge', {
    json_payload: JSON.stringify(payload),
  });

  if (dryRun) {
    log.info({ event: 'dry_run', would_merge: claimedIds.length, old_ref: oldDigest.length }, '');
    for (const id of claimedIds) await markFailed.scoredDraft(db, id, 'dry_run_release');
    return;
  }

  const llmCfg = resolveLlm(channel, 'merge');
  const llm = await callLlm<LegacyMergeOutput>({
    prompt,
    expectJson: true,
    model: llmCfg.model,
    maxTokens: llmCfg.maxTokens,
    temperature: llmCfg.temperature,
    chain: llmCfg.chain,
    log,
  });
  await trackUsage(db, { channel: channel.name, step: 'merge', provider: llm.provider, model: llm.model, input_tokens: llm.inputTokens, output_tokens: llm.outputTokens }, log);
  const out = llm.json;
  if (!out) throw new Error('merge LLM returned no JSON');
  const cover = await pickCoverImage(db, channel, channel.name, log);
  const newId = await commit.merge(db, channel.name, {
    title: out.title,
    summary: out.summary ?? null,
    contentMd: out.content ?? '',
    tags: out.tags ?? [],
    coverImage: cover.url,
    sourceScoredIds: claimedIds,
  });
  log.info(
    { event: 'merge_ok', pre_publish_id: newId, source_count: claimedIds.length },
    '',
  );
}

const MERGE_BATCH_SIZE = 50;
const MAX_AI_BATCHES = 5;

async function scanAiMerge(ctx: StepContext): Promise<StepResult> {
  const { db, log } = ctx;
  if (ctx.dryRun) return { processed: 0, skipped: 0, failed: 0, notes: 'dry-run' };
  const deferred: ScoredDraftRow[] = [];
  const nextOffsets = new Map<number, number>();
  let active: ScoredDraftRow[] = [];
  try {
    for (let i = 0; i < MAX_AI_BATCHES; i++) {
      active = await claimRecentAiMerge(db, MERGE_BATCH_SIZE);
      if (!active.length) break;
      const accepted = new Set<number>();
      const rowId = await runAiMerge(ctx, active, accepted, nextOffsets);
      if (rowId) {
        deferred.push(...active.filter(row => !accepted.has(row.id)));
        return { processed: accepted.size, skipped: deferred.length, failed: 0, rowId };
      }
      // Keep claims while scanning; otherwise the next query reclaims the same oldest rows.
      deferred.push(...active);
      active = [];
    }
    return { processed: 0, skipped: deferred.length, failed: 0,
      notes: deferred.length ? 'freshness_hold' : 'nothing to merge' };
  } catch (e) {
    const msg = (e as Error).message;
    log.error({ event: 'merge_fail', err: msg }, 'AI merge failed');
    const results = await Promise.allSettled(active.map(row => finishAiMergeClaim(db, row, msg)));
    for (const result of results) {
      if (result.status === 'rejected') log.warn({ event: 'merge_retry_release_failed', err: String(result.reason) }, 'claim will expire');
    }
    // A failed claim query (before acquiring any row) is still an operational failure.
    return { processed: 0, skipped: deferred.length, failed: Math.max(active.length, 1), notes: msg };
  } finally {
    // An editorial hold is not a provider/database failure and cannot exhaust retries.
    for (let i = 0; i < deferred.length; i += 10) {
      const results = await Promise.allSettled(deferred.slice(i, i + 10).map(row => finishAiMergeClaim(db, row, undefined, nextOffsets.get(row.id))));
      for (const result of results) {
        if (result.status === 'rejected') log.warn({ event: 'editorial_release_failed', err: String(result.reason) }, 'claim will expire');
      }
    }
  }
}

// ----- entrypoint ----------------------------------------------------------

export async function run(ctx: StepContext): Promise<StepResult> {
  const { channel, db, log, now } = ctx;
  const today = todayCst(now);

  // Idempotency guard: refuse to create a second pre_publish for the same CST
  // day. Without this, a manual `ai-publish` workflow_dispatch after the 08:30
  // cron silently builds a duplicate same-day issue from whatever scored_drafts
  // arrived in between (this is how issues 29 and pp 12 happened historically).
  // An admitted AI row must be resumed explicitly by ID; do not delete it to recover.
  const existingQuery = db.from('pre_publish')
    .select('id, title, created_at, content_md, published, claimed_at')
    .eq('channel', channel.name)
    .gte('created_at', today.isoStart)
    .order('created_at', { ascending: false });
  const { data: existing, error } = await (channel.name === 'ai'
    ? existingQuery.eq('issue_type', 'daily')
    : existingQuery.limit(1));
  if (error) throw new Error(`merge period lookup: ${error.message}`);
  // A receipt-less, unpublished, unclaimed legacy row remains intact but cannot reserve a new AI issue.
  const existingRow = channel.name === 'ai' ? existing?.find(row => blocksAiPeriod(row, now)) : existing?.[0];
  if (existingRow) {
    log.info({
      event: 'merge_skip_today_exists',
      existing_id: existingRow.id,
      existing_title: existingRow.title,
      existing_created_at: existingRow.created_at,
      today: today.date,
    }, 'today already has a merged issue for this channel; skipping');
    return {
      processed: 0,
      skipped: 0,
      failed: 0,
      notes: `today already merged as pre_publish ${existingRow.id}`,
    };
  }

  // infra: self-contained merge (own claim + JSON parse + expand + synthesize).
  if (channel.name === 'infra') {
    let processed = 0, failed = 0;
    try { await runInfraMerge(ctx); processed = 1; }
    catch (e) { failed = 1; log.error({ event: 'merge_fail', err: (e as Error).message }, 'infra merge failed'); }
    return { processed, skipped: 0, failed, notes: 'infra' };
  }

  if (channel.name === 'ai') return scanAiMerge(ctx);

  const claimed = await claim.forMerge(db, channel.name, MERGE_BATCH_SIZE);
  if (claimed.length === 0) {
    return { processed: 0, skipped: 0, failed: 0, notes: 'nothing to merge' };
  }

  const claimedIds = claimed.map((c) => c.id);
  const claimedContents = claimed.map((c) => c.content);

  let processed = 0;
  let failed = 0;
  try {
    await runLegacyMerge(ctx, claimedContents, claimedIds);
    processed = claimedIds.length;
  } catch (e) {
    failed = claimedIds.length;
    const msg = (e as Error).message;
    log.error({ event: 'merge_fail', err: msg }, 'merge failed');
    for (const id of claimedIds) await markFailed.scoredDraft(db, id, msg);
  }
  return { processed, skipped: 0, failed, notes: `claimed ${claimedIds.length}` };
}
