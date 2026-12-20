-- A deferred editorial review moves to the tail without using a failure retry.
-- Existing rows start in creation order. New rows join at insertion time.
alter table scored_drafts add column if not exists editorial_queue_at timestamptz;
alter table scored_drafts alter column editorial_queue_at set default now();
update scored_drafts set editorial_queue_at = created_at where editorial_queue_at is null;
alter table scored_drafts alter column editorial_queue_at set not null;

create index if not exists scored_drafts_ai_editorial_queue_idx
  on scored_drafts (editorial_queue_at, id)
  where channel = 'ai' and merged = false and attempt_count < 5;

-- Independent per-row cursor avoids reviewing the same bounded prefix every run.
alter table scored_drafts add column if not exists editorial_candidate_offset integer not null default 0;
