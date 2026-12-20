import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const exec = promisify(execFile);
const cwd = fileURLToPath(new URL('../../', import.meta.url));
const receipt = { version: 1, claims: [{
  title: 'Verified test event', fact: 'The test fixture changed.',
  evidence: 'On December 18, 2026, the test fixture changed.',
  eventDate: '2026-12-18', topic: 'test-fixture', stage: 'changed',
  sourceUrl: 'https://example.invalid/source', sourceId: 1, score: 9,
}] };

describe('AI workflow CLI entry point', () => {
  it('passes the exact draft through render/publish and claims only the resulting issue, without sending', async () => {
    const draft = { id: 72, title: 'Verified test event',
      content_md: JSON.stringify({ title: 'Verified test event', freshness: receipt }) };
    const requests: { path: string; method?: string; id: string | null; body: Record<string, unknown> }[] = [];
    const db = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      const path = url.pathname.split('/').at(-1)!;
      const id = url.searchParams.get('id');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      requests.push({ method: req.method, id, path, body });
      let payload: unknown;
      if (path === 'pre_publish' && id === 'eq.72') payload = [draft];
      if (path === 'issues' && id === 'eq.73') {
        payload = req.method === 'PATCH' && !('delivering_at' in body && body.delivering_at)
          ? null : [{ id: 73, pre_publish_id: 72, title: draft.title, content_html: '<p>fixture</p>' }];
        if (req.headers.accept === 'application/vnd.pgrst.object+json') payload = (payload as unknown[])?.[0];
      }
      if (path === 'render_commit' && body.p_pre_publish_id === 72) payload = null;
      if (path === 'publish_commit' && body.p_pre_publish_id === 72) payload = 73;
      res.writeHead(payload === undefined ? 400 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload ?? null));
    });
    const dir = await mkdtemp(join(tmpdir(), 'ai-cli-test-'));
    try {
      await new Promise<void>(resolve => db.listen(0, '127.0.0.1', resolve));
      const address = db.address();
      if (!address || typeof address === 'string') throw new Error('No loopback test address');
      const run = (step: string, out: string, ...args: string[]) => exec(process.execPath,
        ['--import', 'tsx', 'src/cli.ts', 'ai', step, ...args], {
          cwd,
          timeout: 12_000,
          // Do not inherit live credentials, preview recipients or provider config.
          env: { PATH: process.env.PATH, SUPABASE_URL: `http://127.0.0.1:${address.port}`,
            SUPABASE_SERVICE_ROLE_KEY: 'fixture-only', PREVIEW_EMAIL_TO: '', GMAIL_USER: '',
            GMAIL_APP_PASSWORD: '', DELIVER_LIVE: '0', GITHUB_OUTPUT: join(dir, out) },
        });
      await expect(run('render', 'invalid', '--row-id', '72.5')).rejects.toMatchObject({ code: 2 });
      expect(requests).toEqual([]);
      await expect(run('publish', 'missing')).resolves.toMatchObject({ stdout: expect.stringContaining('no admitted AI row ID') });
      expect(requests).toEqual([]);

      await run('render', 'render', '--row-id', '72');
      const draftOutput = (await readFile(join(dir, 'render'), 'utf8')).trim();
      expect(draftOutput).toBe('row_id=72');
      await run('publish', 'publish', '--row-id', draftOutput.split('=')[1]!);
      const issueOutput = (await readFile(join(dir, 'publish'), 'utf8')).trim();
      expect(issueOutput).toBe('row_id=73');
      await run('deliver', 'deliver', '--row-id', issueOutput.split('=')[1]!);
      expect(requests.filter(q => q.path === 'issues' && q.method === 'PATCH').map(q => [q.id, q.body]))
        .toEqual([['eq.73', { delivering_at: expect.any(String) }], ['eq.73', { delivering_at: null }]]);
      expect(requests.filter(q => q.path.endsWith('_commit')).map(q => [q.path, q.body.p_pre_publish_id]))
        .toEqual([['render_commit', 72], ['publish_commit', 72]]);
    } finally {
      await new Promise<void>(resolve => db.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  }, 25_000);
});
