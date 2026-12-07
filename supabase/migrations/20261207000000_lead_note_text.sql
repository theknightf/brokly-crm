-- Search by note, fully server-side. PostgREST can filter on a computed field (?note_text=ilike.*x*), so the
-- note search now combines with every other filter in one query and finds ALL matches. The old path fetched
-- matching lead IDs (lead_ids_by_note) and sent at most 250 of them back in the URL, so common words lost
-- most of their results.
--
-- SECURITY DEFINER because evaluating lead_comments' RLS once per lead timed out. It exposes nothing new:
-- the outer leads row is still filtered by leads RLS, lead_comments are readable by anyone who can see the
-- lead, and lead_notes keep their own rule (author or lead manager) inline below. ~0.4 s for a team leader.
create or replace function public.note_text(l public.leads)
returns text
language sql
stable security definer
set search_path to 'public'
as $function$
  select coalesce(l.notes, '')
    || ' ' || coalesce((select string_agg(c.body, ' ') from public.lead_comments c where c.lead_id = l.id), '')
    || ' ' || coalesce((select string_agg(n.body, ' ') from public.lead_notes n
                        where n.lead_id = l.id and (n.author_id = auth.uid() or public.is_lead_manager())), '');
$function$;

revoke all on function public.note_text(public.leads) from public, anon;
grant execute on function public.note_text(public.leads) to authenticated, service_role;
notify pgrst, 'reload schema';
