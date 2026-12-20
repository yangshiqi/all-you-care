import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { confirmedAiSend, hasPublishedAiReceipt } from '../../../../../pipeline/src/lib/aiDelivery';
import { todayCst } from '../../../../../pipeline/src/lib/time';

const DELIVER_URLS: Record<string, string> = {
  ai: 'https://www.snapallx.com/api/send-latest-ai-news?type=ai',
  snow: 'https://www.snapallx.com/api/send-latest-ai-news?type=snow',
};

export async function POST(req: Request) {
  let issueId: number | undefined;
  const ct = req.headers.get('content-type') ?? '';
  if (ct.includes('application/json')) {
    const body = await req.json().catch(() => ({}));
    issueId = Number(body.issue_id);
  } else {
    const fd = await req.formData();
    issueId = Number(fd.get('issue_id'));
  }
  if (!issueId || !Number.isSafeInteger(issueId) || issueId < 1) {
    return NextResponse.json({ error: 'issue_id required' }, { status: 400 });
  }

  const url = process.env.SUPABASE_URL!;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  const sb = createClient(url, key, { auth: { persistSession: false } });

  const { data: target, error: targetErr } = await sb.from('issues').select('channel, lang, pre_publish_id, published_at')
    .eq('id', issueId).maybeSingle();
  if (targetErr) return NextResponse.json({ error: targetErr.message }, { status: 500 });
  if (!target) return NextResponse.json({ error: 'issue not found' }, { status: 404 });

  const ai = target.channel === 'ai';
  const today = todayCst().isoStart;
  if (ai) {
    try {
      if (target.lang !== 'zh_CN' || !(Date.parse(target.published_at) >= Date.parse(today)) ||
          !await hasPublishedAiReceipt(sb, target.pre_publish_id)) {
        return NextResponse.json({ error: 'AI issue is not eligible for delivery' }, { status: 409 });
      }
    } catch (e) {
      return NextResponse.json({ error: (e as Error).message }, { status: 500 });
    }
    if (process.env.DELIVER_LIVE !== '1') {
      return NextResponse.json({ ok: true, issue_id: issueId, dry_safety: true, note: 'Not sent; AI issue remains pending' });
    }
  }

  // CLAIM: 5-min delivering_at lock
  const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
  const claimQuery = sb.from('issues')
    .update({ delivering_at: new Date().toISOString() } as never)
    .eq('id', issueId)
    .eq('delivered', false)
    .or(`delivering_at.is.null,delivering_at.lt.${fiveMinAgo}`);
  const { data: claimed, error: claimErr } = await (ai
    ? claimQuery.eq('channel', 'ai').eq('lang', 'zh_CN').eq('pre_publish_id', target.pre_publish_id).gte('published_at', today)
    : claimQuery).select('*');
  if (claimErr) return NextResponse.json({ error: claimErr.message }, { status: 500 });
  const issue = (claimed as { id: number; channel: string; delivery_attempt_count: number }[] | null)?.[0];
  if (!issue) return NextResponse.json({ error: 'already delivered or being delivered' }, { status: 409 });

  const baseDeliverUrl = DELIVER_URLS[issue.channel];
  if (!baseDeliverUrl) {
    await sb.from('issues').update({ delivering_at: null } as never).eq('id', issue.id);
    return NextResponse.json({ error: `no deliver url for channel ${issue.channel}` }, { status: 500 });
  }

  // SAFETY GATE: deliver default to dry-run unless DELIVER_LIVE=1.
  // Prevents accidental real sends to subscribers from the admin UI.
  if (process.env.DELIVER_LIVE !== '1') {
    await sb.from('issues').update({
      delivered: true,
      delivered_at: new Date().toISOString(),
      delivering_at: null,
    } as never).eq('id', issue.id);
    return NextResponse.json({
      ok: true,
      issue_id: issue.id,
      dry_safety: true,
      note: 'DELIVER_LIVE != 1 — skipped real fetch, marked delivered for UI consistency',
    });
  }

  try {
    const sep = baseDeliverUrl.includes('?') ? '&' : '?';
    const deliverUrl = `${baseDeliverUrl}${sep}issue_id=${issue.id}`;
    const resp = await fetch(deliverUrl, { method: 'GET', signal: AbortSignal.timeout(30_000) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
    if (ai && !confirmedAiSend(await resp.json().catch(() => null))) {
      throw new Error('AI delivery provider did not confirm a subscriber send');
    }
    await sb.from('issues').update({
      delivered: true,
      delivered_at: new Date().toISOString(),
      delivering_at: null,
    } as never).eq('id', issue.id);
    return NextResponse.json({ ok: true, issue_id: issue.id });
  } catch (e) {
    const msg = (e as Error).message;
    await sb.from('issues').update({
      delivering_at: null,
      delivery_attempt_count: (issue.delivery_attempt_count ?? 0) + 1,
      delivery_last_error: msg.slice(0, 1000),
    } as never).eq('id', issue.id);
    return NextResponse.json({ error: msg }, { status: 502 });
  }
}
