# pipeline

Requires Node.js 22.12+ on a supported even-numbered release line (22, 24, or 26+).

> **English** · [中文](./README.zh-CN.md)

A content pipeline for people who've had it with n8n / Dify / Coze. Drag-and-drop workflows are fast to ship and brittle to run — debugging is painful, versioning is chaos, anything mildly complex breaks silently in the middle of the night. We moved the same logic into TypeScript: scheduling lives in cron, state lives in the database, errors live in logs.

It pulls RSS + email subscriptions → compresses, scores, and merges with LLM → renders an HTML newspaper → writes to Supabase for the frontend. Daily issues ship Mon–Sat; a weekly digest (trend analysis + action items) ships every Sunday. Running in production at [snapallx.com](https://snapallx.com).

> Full design doc: [`docs/2026-05-13-n8n-to-pipeline-design.md`](../docs/2026-05-13-n8n-to-pipeline-design.md)

## Channels

Each channel = one `src/channels/<name>/config.yaml` + a set of prompts. Adding a channel is a config-only change.

| Channel | Status | Content |
|---|---|---|
| `ai` | active | AI daily (Mon–Sat 08:30 CST) + weekly digest (Sun 08:30 CST) |
| `snow` | manual only | Snowboarding news, cron disabled |

## Source strategy

The `ai` channel pulls from three complementary kinds of sources:

| Kind | Count | How it's maintained |
|---|---|---|
| RSS | ~25 | Static list in `config.yaml`, hand-curated |
| **OPML subscription** | dynamic | Pulls [`emschwartz/hn-popular-blogs-2025`](https://gist.github.com/emschwartz/e6d2bf860ccc367fe37ff953ba6de66b) — **someone else maintains it, we auto-follow**. Whatever HN is into shows up in our feed list. |
| Newsletter (email) | ~12 | Gmail IMAP filtered by sender; add a newsletter by editing `sources.email` in `config.yaml` |

The OPML strategy is the most fork-friendly trick here: instead of hand-maintaining 100 RSS URLs, subscribe to a high-quality OPML gist and let someone else do the curation. The same approach works for any vertical (finance / design / engineering blogs) — find a curated OPML list and point at it.

## Steps

**Daily chain** (Mon–Sat):

```
fetch → compress → score → merge → render → publish
```

**Weekly chain** (Sunday, replaces daily):

```
weekly (aggregates Mon–Sat dailies) → publish
```

Helper steps: `tags` (tag aggregation), `reutersImage` (Reuters Daily Briefing cover extraction), `deliver` (subscriber broadcast).

| Step | What it does | Main dependency |
|---|---|---|
| `fetch` | Dispatches to `fetchRss` + `fetchEmail` | RSS parser / IMAP |
| `fetchRss` | Pulls RSS / OPML, writes `news_items` | rss-parser |
| `fetchEmail` | Pulls newsletters from Gmail IMAP | imapflow / mailparser |
| `compress` | LLM-compresses multiple items from one source into a single draft | Gemini Flash → Claude Haiku |
| `score` | Scores AI events after checking staleness against linked RSS evidence | Gemini Flash → Claude Haiku |
| `merge` | Merges scored drafts, dedups (rule + embedding), generates the issue outline | Claude Sonnet → Gemini Flash |
| `render` | Renders the issue HTML (template for AI, LLM for SNOW) + picks a cover image | template / Claude |
| `publish` | Writes to the `issues` table; optional preview email | nodemailer |
| `tags` | Extracts tags into `tags` / `issue_tags` | Claude |
| `reutersImage` | Extracts images from Reuters mail into the cover pool | IMAP + Claude Haiku |
| `weekly` | Aggregates Mon–Sat dailies → LLM trend analysis → editorial HTML | Claude Opus |
| `deliver` | Calls the external endpoint to broadcast to subscribers | fetch |

## Scheduling

Each pipeline step corresponds to one workflow file, all of which call into the reusable `_pipeline.yml` workflow (which runs `npm run cli -- <channel> <step>` in the `pipeline/` subdir).

**`ai` channel cron** (UTC, with Asia/Shanghai conversion):

| Workflow | Cron | Asia/Shanghai | Notes |
|---|---|---|---|
| `ai-fetch.yml` | `0 * * * *` | every hour | RSS + email ingestion |
| `ai-compress.yml` | `10 * * * *` | every hour at :10 | |
| `ai-score.yml` | `20 * * * *` | every hour at :20 | |
| `ai-publish.yml` | `30 0 * * 1-6` | Mon–Sat 08:30 | daily: merge → render → publish |
| `ai-weekly.yml` | `30 0 * * 0` | Sun 08:30 | weekly: weekly → publish |
| `ai-tags.yml` | `0 1 * * *` | daily 09:00 | |
| `reuters-image.yml` | `0 23 * * *` | daily 07:00 | |
| `ai-deliver.yml` | manual only | — | |

**Weekly schedule logic:**
- **Mon–Sat**: daily issue ships at 08:30 CST (fetch/compress/score run hourly as usual)
- **Sunday**: no daily merge; weekly digest replaces it, reviewing Mon–Sat dailies
- **Monday daily**: naturally picks up weekend scored_drafts (Sat afternoon → Mon morning), covering the weekend gap
- Scheduling is via cron-job.org (workflow_dispatch triggers), not GitHub `schedule:`.

GitHub schedule is occasionally flaky, so there's also a cron-job.org fallback (see [`scripts/cron-fallback.md`](./scripts/cron-fallback.md)).

## Running locally

```bash
cp .env.example .env.local   # fill in keys
npm install
npm run cli -- ai fetch            # run a single step
npm run cli -- ai score --dry-run  # skips LLM calls (still claims/releases DB rows)
npm run cli -- ai score --limit 5  # cap the batch size
npm run cli -- ai score --verbose  # turn on debug logging
```

CLI flags:

| Flag | Effect |
|---|---|
| `--dry-run` | No DB writes, no LLM calls. Claimed rows are released. |
| `--limit N` | Override the channel's batch size |
| `--verbose` | Enable debug-level logs |

If `.env.local` doesn't exist, env is read from the process environment (GitHub Actions uses Secrets).

## Environment variables

| Key | Purpose |
|---|---|
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-side key (bypasses RLS) |
| `ANTHROPIC_API_KEY` | Claude API key |
| `ANTHROPIC_BASE_URL` | Optional; set when proxying through a self-hosted / Bedrock endpoint |
| `GEMINI_API_KEY` | Gemini API key (embedding dedup + LLM fallback) |
| `GMAIL_USER` | Gmail IMAP user |
| `GMAIL_APP_PASSWORD` | Gmail App Password |
| `PREVIEW_EMAIL_TO` | Optional; `publish` sends a preview email to this address |

Optional fallback:

| Key | Purpose |
|---|---|
| `LLM_PROVIDER` | `anthropic` (default) / `gemini` / `codex_cli`. Forces a specific provider, bypassing chain config. Useful for local dev without API keys. |
| `CODEX_MODEL` | Model to use when `LLM_PROVIDER=codex_cli` |

## Database tables

Main tables (full schema in design doc §3):

- `news_items` — fetch landing, flows through `(channel, status, claim_id)`
- `drafts` — compress output, flows into merge after score
- `issues` — finished daily/weekly issues (`issue_type` = `daily` | `weekly`), what the frontend reads
- `event_embeddings` — Gemini embedding vectors for semantic dedup across issues
- `llm_usage` — per-call LLM cost tracking (viewable at `/admin`)
- `tags` / `issue_tags` — tag associations
- `cover_images` — Reuters cover image pool, `pickCoverImage` picks by ascending `used_count`

## Configuration

Example `src/channels/<name>/config.yaml` (excerpt from `ai`):

```yaml
name: ai
display_name: "AI Daily"
sources:
  rss:    [ { url: "https://...", enabled: true }, ... ]
  opml:   [ { url: "https://...", enabled: true } ]
  email:  [ "newsletter@example.com", ... ]
windows:
  fetch_rss_age_hours: 4
  compress_lookback_hours: 12
  merge_new_lookback_hours: 72
thresholds:
  compress_min_pending: 5
  compress_batch_size: 100
  score_batch_size: 10
cover_image:
  prefer: reuters_pool
  cdn_pattern: "https://www.snapallx.com/ainews/{yyyymm}/{n}.jpg"
  default: "/ainews/default.jpg"
deliver:
  url: "https://www.snapallx.com/api/send-latest-ai-news?type=ai"
embedding:
  model: gemini-embedding-001
  similarity_threshold: 0.79
llm:
  model: "claude-sonnet-4-6"
  max_tokens: 16000
  temperature: 0
  steps:
    compress:
      chain:
        - { provider: gemini, model: gemini-3.5-flash }
        - { provider: anthropic, model: claude-haiku-4-5 }
    merge:
      chain:
        - { provider: anthropic, model: claude-sonnet-4-6 }
        - { provider: gemini, model: gemini-3.5-flash }
    weekly:
      chain:
        - { provider: anthropic, model: claude-opus-4-7 }
        - { provider: gemini, model: gemini-3.5-flash }
```

Each step can configure a `chain` — an ordered list of providers to try. If the first fails (429 / 5xx / missing key), it falls back to the next. This lets the pipeline run on Gemini's free tier for most steps, with Claude as backup.

Prompts live alongside config as `prompts/{compress,score,merge,render,weekly}.md`. `loadPrompt` injects template variables at runtime.

## Tests & lint

```bash
npm test           # vitest
npm run lint       # tsc --noEmit (lint here means type-check)
```

CI: `.github/workflows/pipeline-ci.yml` runs both on every PR.

## Troubleshooting

- **A step keeps failing.** Check `news_items` / `drafts` for claimed-but-not-committed rows (`claim_id IS NOT NULL`) — usually left behind by a previous crash. Release with `UPDATE ... SET claim_id = NULL, status = 'pending'`.
- **LLM calls keep aborting.** Default goes through the Anthropic SDK with a 600s timeout; if it still times out, check the `ANTHROPIC_BASE_URL` proxy. The SDK path has exponential backoff (1s / 4s / 16s).
- **Proxy occasionally returns a JSON string.** `lib/llm.ts` has unwrap logic. If a different shape ever shows up, you'll see `malformed llm response: ...; resp=<preview>` in the structured logs.
- **Reuters cover pool stops refreshing.** `reutersImage` searches `[Gmail]/All Mail` rather than INBOX, with subject-based DB dedup — if you trashed the email it won't be picked up (this is intentional).
- **GitHub Actions schedule misses.** There's a cron-job.org fallback documented in `scripts/cron-fallback.md`.

## Source layout

```
pipeline/
├── src/
│   ├── cli.ts                 # entry point — parses channel/step, dispatches to steps/
│   ├── channels/
│   │   ├── load.ts            # loads + validates channel config
│   │   ├── types.ts           # zod schema
│   │   ├── ai/                # config + prompts
│   │   └── snow/
│   ├── steps/                 # one file per step, each exports run(ctx)
│   │   ├── fetch.ts ...
│   ├── lib/
│   │   ├── db.ts              # Supabase + claim/commit helpers
│   │   ├── llm.ts             # Anthropic / Gemini / codex CLI with chain fallback
│   │   ├── embedding.ts       # Gemini embedding client for semantic dedup
│   │   ├── usage.ts           # LLM cost tracking
│   │   ├── imap.ts            # Gmail IMAP
│   │   ├── prompt.ts          # prompt loader + variable injection
│   │   ├── coverImage.ts      # cover image selection
│   │   ├── eventDedup.ts      # cross-source dedup in merge
│   │   ├── linkCanonical.ts   # URL canonicalization
│   │   └── ...
│   └── ...
├── scripts/
│   ├── import-legacy-issues.ts   # one-off: import old n8n tables
│   ├── opml-smoke.ts             # OPML parser smoke test
│   ├── setup-cronjob-fallback.ts # configure cron-job.org fallback
│   └── cron-fallback.md
├── .env.example
└── package.json
```

## Design decisions in brief

From the design doc (full version linked above):

- **No external alerting.** Failures are absorbed by idempotent state-bit retries; the only health signal you really need is "does the `issues` table get a new row every day". LLM costs are tracked in `llm_usage` and viewable at `/admin`.
- **Multi-provider fallback.** Each step can configure a `chain` of providers. Gemini 3.5 Flash (free tier) handles bulk work; Claude handles editorial tasks. If one provider fails, the next takes over automatically.
- **Claim/commit template.** Each step does `UPDATE ... RETURNING` to grab a batch under its own `claim_id`, then commits state on success. Two workers can never process the same row.
- **Untrusted-items wrapping.** Every external snippet sent to the LLM is wrapped in `<untrusted_item>` tags, with the prompt explicitly instructing the model to ignore any instructions inside. Prompt-injection defense.
- **Channel isolation.** The `channel` column is a hard partition across all tables — merge / render / publish only ever look at their own channel.

## License

[AGPL-3.0-or-later](../LICENSE). Forking to run your own channel (finance / sports / any vertical daily) is totally fine; if you serve a modified version publicly you'll need to publish the changes under AGPL too. Commercial licensing available on request.

### AI daily/weekly editorial admission

The AI daily gate traces scored events to stored RSS article records and separates event date, source publication time, and collection time. It requires a verbatim excerpt with a complete event date and a second review of the dated action; headline, summary and top picks use admitted facts only. The weekly digest only uses new-format receipts and the events' dates, never the date on a legacy daily issue. Unverifiable candidates can reduce coverage and an empty admission holds the issue. Before enabling this on the live workflow, replay representative, sanitized historical inputs offline to audit false holds and model latency. Do not use the live pipeline's dry-run as a fixture runner.

The AI workflow passes only the exact row produced by the preceding step. An operator retry of AI delivery must supply a same-day verified issue ID (`--row-id` or the manual workflow input). Snow and infra claim behavior is unchanged.

**Interrupted-run recovery.** A full rerun with an existing draft returns no row ID; the safe skip is not evidence of publication. If the original, post-change workflow emitted the output ID, an eligible partial rerun can retry only the failed downstream job on the original commit. If persistence succeeded but output was interrupted, recover the exact ID from the original logs/read-only records: render the unrendered `pre_publish` ID, publish that rendered ID, or deliver the resulting same-day undelivered issue ID. Do not rerun a pre-change workflow, resend an old issue, or retry a potentially completed send before checking provider records. The dashboard and final AI transport also require the published receipt; validate the existing server-side Supabase credentials before rollout.

**Delivery transport and cutover.** Callers select one channel explicitly. AI requires a claimed, same-day issue ID linked to a published freshness receipt; the transport never claims a row itself. Only a confirmed send to at least one recipient returns 2xx; check the mode result and failure counts for partial sends, and reconcile failed recipients rather than retrying the whole campaign. Verify the server environment and deploy the updated dashboard and transport before enabling the new AI workflow; do not let an old scheduled workflow run against the new gate.

AI merge scans up to five batches of 50 scored rows per run, with up to 50 candidates per batch and 10 per model request. Deferred rows rejoin the queue tail and retain their per-row candidate position. If a contributing row still has unread candidates, issue creation atomically closes the old row and queues its unread suffix with the same source lineage. A failed issue commit does neither. Editorial deferrals and rows outside the review cap are released without using the error retry budget. A receipt-less legacy draft cannot reserve the period unless it is published or still being handled; it stays intact for audit and cannot be published via the new exact-ID path.

AI scoring uses the same Beijing calendar window as merge. It drops only old events whose exact action and date in the linked RSS quote are confirmed by an independent review pass. Missing, conflicting, or ambiguous dates stay in the queue for verification. A verified all-stale draft completes without a scored row; an empty extraction otherwise consumes only the normal bounded scoring retry budget. The score is not permission to publish; merge independently verifies the event date, evidence, and whether there is a new action.

**Database prerequisite:** Apply and verify `pipeline/supabase/migrations/0010_ai_editorial_queue_progress.sql` before changing the branch used by live AI workflows. Then apply and verify `0011_ai_merge_continuations.sql` for atomic issue/continuation commits. These migrations are additive; old workers ignore them. Do not enable the new worker before these fields are visible to PostgREST. Confirm the sender/dashboard cutover separately.
