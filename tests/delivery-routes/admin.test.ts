import { afterEach, beforeEach, describe, expect, it } from '../../pipeline/node_modules/vitest';
import { POST } from '../../src/app/api/admin/deliver/route';

const { client, calls } = vi.hoisted(() => ({ client: vi.fn(), calls: vi.fn() }));
vi.mock('@supabase/supabase-js', () => ({ createClient: client }));
vi.mock('next/server', () => ({ NextResponse: Response }));

const current = { channel: 'ai', lang: 'zh_CN', pre_publish_id: 72, published_at: '2026-12-19T01:00:00Z' };
const receipt = JSON.stringify({ freshness: { version: 1, claims: [{
  title: '新增进展', fact: '已确认新增进展', evidence: 'On December 18, 2026, the update shipped.',
  eventDate: '2026-12-18', topic: 'example-topic', stage: 'update-shipped',
  sourceUrl: 'https://example.com/release', score: 9, sourceId: 1,
}] } });

function context(content_md: string) {
  const db = {
    from: (table: string) => {
      let mutation = false;
      const q = {
        eq: () => q, or: () => q, gte: () => q,
        select: () => mutation ? Promise.resolve({ data: [{ id: 73, channel: 'ai', delivery_attempt_count: 0 }] }) : q,
        maybeSingle: async () => ({ data: table === 'issues' ? current : { content_md } }),
        update: (values: unknown) => { mutation = true; calls(table, values); return q; },
      };
      return q;
    },
  };
  client.mockReturnValue(db);
  return new Request('https://example.com/admin/deliver', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ issue_id: 73 }) });
}

describe('AI admin send', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-19T02:00:00Z')); calls.mockClear(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('rejects an issue without provenance before locking or sending', async () => {
    vi.stubEnv('DELIVER_LIVE', '1');
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
    expect((await POST(context('{}'))).status).toBe(409);
    expect(calls).not.toHaveBeenCalled(); expect(fetcher).not.toHaveBeenCalled();
  });
  it('leaves an eligible non-live issue pending', async () => {
    vi.stubEnv('DELIVER_LIVE', '0');
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
    expect((await (await POST(context(receipt))).json()).dry_safety).toBe(true);
    expect(calls).not.toHaveBeenCalled(); expect(fetcher).not.toHaveBeenCalled();
  });
  it('contacts the stub transport only for the exact eligible issue', async () => {
    vi.stubEnv('DELIVER_LIVE', '1');
    const fetcher = vi.fn(async () => Response.json({ success: true,
      results: [{ mode: 'ai', success: true, successCount: 1 }] }));
    vi.stubGlobal('fetch', fetcher);
    expect((await POST(context(receipt))).status).toBe(200);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith(expect.stringContaining('issue_id=73'), expect.anything());
    expect(calls).toHaveBeenLastCalledWith('issues', expect.objectContaining({ delivered: true }));
  });
  it('does not mark a skipped provider response as delivered', async () => {
    vi.stubEnv('DELIVER_LIVE', '1');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true,
      results: [{ mode: 'ai', success: true, skipped: true }] })));
    expect((await POST(context(receipt))).status).toBe(502);
    expect(calls.mock.calls.some(([, value]) => value.delivered === true)).toBe(false);
  });
});

describe('AI transport entry point', () => {
  it('rejects an unadmitted issue before looking up subscribers', async () => {
    const { GET } = await import('../../src/app/api/send-latest-ai-news/route');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T02:00:00Z'));
    for (const name of ['BREVO_API_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) vi.stubEnv(name, 'test-only');
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
    const q = { select: () => q, eq: () => q, gte: () => q, maybeSingle: async () => ({ data: current }) };
    client.mockReturnValue({ from: (table: string) => table === 'issues' ? q
      : { ...q, select: () => q } });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await GET({ nextUrl: new URL('https://example.com/?type=ai&issue_id=73'), method: 'GET' } as never);
      expect((await response.json()).success).toBe(false);
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      log.mockRestore(); err.mockRestore(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals();
    }
  });
});
