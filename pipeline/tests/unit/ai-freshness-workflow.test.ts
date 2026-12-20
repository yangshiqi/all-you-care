import { readFileSync } from 'node:fs';
import { load as loadYaml } from 'js-yaml';
import { describe, expect, it, vi } from 'vitest';
import type { StepContext } from '../../src/cli.js';
import { run as render } from '../../src/steps/render.js';
import { run as publish } from '../../src/steps/publish.js';
import { run as deliver } from '../../src/steps/deliver.js';

const load = (name: string) => loadYaml(readFileSync(new URL(`../../../.github/workflows/${name}.yml`, import.meta.url), 'utf8')) as any;

describe('AI publish-and-deliver handoff', () => {
  it.each([
    ['ai-publish', 'merge', 'render'],
    ['ai-publish', 'render', 'publish'],
    ['ai-publish', 'publish', 'deliver'],
    ['ai-weekly', 'weekly', 'publish'],
    ['ai-weekly', 'publish', 'deliver'],
  ])('gates %s %s → %s even if other rows already exist', (workflow, prior, next) => {
    const job = load(workflow).jobs[next];
    expect(job.needs).toBe(prior);
    expect(job.if).toBe(`needs.${prior}.outputs.row_id != ''`);
    expect(job.with.row_id).toBe('${{ needs.' + prior + '.outputs.row_id }}');
  });

  it.each([render, publish, deliver])('never accesses a queued AI row without a pinned ID', async run => {
    const from = vi.fn();
    const rpc = vi.fn();
    const ctx = { channel: { name: 'ai' }, db: { from, rpc }, now: new Date('2026-12-19T00:30:00Z') } as unknown as StepContext;
    const result = await run(ctx);
    expect(result.rowId).toBeUndefined();
    expect(result.processed).toBe(0);
    expect(from).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });
});
