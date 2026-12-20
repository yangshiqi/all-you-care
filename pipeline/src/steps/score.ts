// pipeline/src/steps/score.ts
import type { StepContext, StepResult } from '../cli.js';
import { resolveLlm } from '../channels/types.js';
import { claim, commit, finishEmptyAiScore, markFailed } from '../lib/db.js';
import { callLlm } from '../lib/llm.js';
import { loadPrompt, wrapUntrustedItems } from '../lib/prompt.js';
import { aiEditorialWindow } from '../lib/time.js';
import { applyAiScoreFreshness, scoreEvidenceForDraft } from '../lib/scoreFreshness.js';
import { trackUsage } from '../lib/usage.js';

export async function run(ctx: StepContext): Promise<StepResult> {
  const { channel, channelDir, db, log, dryRun } = ctx;
  const limit = ctx.limit ?? channel.thresholds.score_batch_size;

  const drafts = await claim.forScore(db, channel.name, limit);
  const llmCfg = resolveLlm(channel, 'score');
  let processed = 0, failed = 0, skipped = 0;

  for (const d of drafts) {
    try {
      if (dryRun) {
        log.info({ event: 'dry_run', would_score_draft: d.id }, '');
        await markFailed.draft(db, d.id, 'dry_run_release');
        continue;
      }
      const ai = channel.name === 'ai';
      const { start, end } = aiEditorialWindow(ctx.now);
      let sources: ReturnType<typeof scoreEvidenceForDraft> = [];
      if (ai && d.source_item_ids?.length) {
        const { data, error } = await db.from('news_items').select('id, link, link_canonical, content')
          .eq('channel', 'ai').eq('source_type', 'rss').in('id', [...new Set(d.source_item_ids)]);
        if (error) throw new Error(`score source lineage: ${error.message}`);
        sources = scoreEvidenceForDraft(data ?? [], d.content);
      }
      const items_xml = wrapUntrustedItems([{ source: `draft-${d.id}`, content: d.content }]);
      const sources_xml = wrapUntrustedItems(sources.map(source => ({
        source: `RSS ${source.id}`, content: JSON.stringify(source),
      })));
      const prompt = await loadPrompt(channelDir, 'score', { items_xml, sources_xml, start, end });
      const result = await callLlm({
        prompt,
        expectJson: ai,
        model: llmCfg.model,
        maxTokens: llmCfg.maxTokens,
        temperature: llmCfg.temperature,
        chain: llmCfg.chain,
        log,
      });
      await trackUsage(db, { channel: channel.name, step: 'score', provider: result.provider, model: result.model, input_tokens: result.inputTokens, output_tokens: result.outputTokens }, log);
      let content = result.text;
      if (ai) {
        const filtered = applyAiScoreFreshness(result.json, sources, start, end);
        log.info({ event: 'score_freshness', draft_id: d.id, stale: filtered.stale,
          retained: filtered.retained, pending: filtered.pending }, '');
        if (!filtered.retained) {
          if (!await finishEmptyAiScore(db, d)) log.warn({ event: 'score_claim_lost', draft_id: d.id }, 'no score state written');
          skipped++;
          continue;
        }
        content = filtered.content;
      }
      const newId = await commit.score(db, channel.name, d.id, content);
      log.info({ event: 'score_ok', draft_id: d.id, scored_id: newId }, '');
      processed++;
    } catch (e) {
      const msg = (e as Error).message;
      failed++;
      log.warn({ event: 'score_fail', draft_id: d.id, err: msg }, '');
      await markFailed.draft(db, d.id, msg);
    }
  }
  return { processed, skipped, failed, notes: `claimed ${drafts.length}` };
}
