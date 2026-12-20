-- Finalizing one admitted page must not consume the unexamined suffix.
-- Keep the issue's source row IDs, and enqueue independent continuation rows
-- within the same transaction. The original claim token makes replay safe.
create or replace function merge_commit_ai_page(
  p_title text,
  p_summary text,
  p_content_md text,
  p_tags text[],
  p_cover_image text,
  p_rows jsonb
) returns bigint
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  item record;
  input_ids bigint[] := '{}';
  new_issue_draft_id bigint;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'AI merge needs a JSON array of claimed rows';
  end if;
  if jsonb_array_length(p_rows) not between 1 and 50 then
    raise exception 'AI merge needs between 1 and 50 claimed rows';
  end if;

  for item in
    select * from jsonb_to_recordset(p_rows) as q(id bigint, claim_id uuid, continuation text)
    order by id
  loop
    if item.id is null or item.claim_id is null or item.id = any(input_ids) then
      raise exception 'Invalid or duplicate AI merge row';
    end if;
    perform 1 from scored_drafts
      where id = item.id and channel = 'ai' and merged = false and claim_id = item.claim_id
      for update;
    if not found then
      raise exception 'AI merge claim no longer owned for scored row %', item.id;
    end if;
    input_ids := array_append(input_ids, item.id);
  end loop;

  new_issue_draft_id := merge_commit('ai', p_title, p_summary, p_content_md, p_tags, p_cover_image, input_ids);

  insert into scored_drafts (channel, draft_id, content)
    select 'ai', s.draft_id, q.continuation
      from jsonb_to_recordset(p_rows) as q(id bigint, continuation text)
      join scored_drafts s on s.id = q.id
      where length(btrim(q.continuation)) > 0;

  return new_issue_draft_id;
end;
$$;
