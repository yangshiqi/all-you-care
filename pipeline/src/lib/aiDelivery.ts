import type { SupabaseClient } from '@supabase/supabase-js';
import { readFreshness } from './freshness.js';

export async function hasPublishedAiReceipt(db: Pick<SupabaseClient, 'from'>, prePublishId: number | null) {
  if (!Number.isSafeInteger(prePublishId) || !prePublishId || prePublishId < 1) return false;
  const { data, error } = await db.from('pre_publish').select('content_md')
    .eq('id', prePublishId).eq('channel', 'ai').eq('published', true).maybeSingle();
  if (error) throw new Error(error.message);
  return !!data && !!readFreshness(data.content_md);
}

export function confirmedAiSend(body: unknown): boolean {
  const reply = body as { success?: unknown; results?: { mode?: string; success?: unknown; skipped?: unknown; successCount?: unknown }[] } | null;
  if (reply?.success !== true || !Array.isArray(reply.results)) return false;
  const result = reply.results.find(row => row?.mode === 'ai');
  return result?.success === true && !result.skipped &&
    typeof result.successCount === 'number' && result.successCount > 0;
}
