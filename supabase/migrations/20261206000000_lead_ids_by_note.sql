-- Leads search by note text: ids of leads whose notes, note entries or comments contain the text.
create or replace function public.lead_ids_by_note(p_q text)
returns uuid[]
language sql
stable
set search_path to 'public'
as $$
  select coalesce(array_agg(distinct id), '{}'::uuid[]) from (
    select l.id from public.leads l
      where length(btrim(coalesce(p_q,''))) >= 2 and l.notes ilike '%' || btrim(p_q) || '%'
    union
    select n.lead_id from public.lead_notes n
      where length(btrim(coalesce(p_q,''))) >= 2 and n.body ilike '%' || btrim(p_q) || '%'
    union
    select c.lead_id from public.lead_comments c
      where length(btrim(coalesce(p_q,''))) >= 2 and c.body ilike '%' || btrim(p_q) || '%'
    limit 2000
  ) s;
$$;
grant execute on function public.lead_ids_by_note(text) to authenticated;
