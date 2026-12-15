-- ─────────────────────────────────────────────────────────────────────────────
-- TASK 1 — Duplicate leads
-- The insert-time gate (leads_route_duplicate_before_insert) already rejects a lead whose normalized phone exists,
-- records the attempt in duplicate_leads and notifies admins; the app shows "This lead already exists".
-- Added here:
--   a) a UNIQUE index on the normalized phone of live leads, so the database itself can never hold two live leads
--      with the same number (flagged duplicates / merged rows are not "live" and stay allowed for the review center);
--   b) the admin notification now says who tried to add it, when (Cairo), and who owns the existing lead.
-- ─────────────────────────────────────────────────────────────────────────────

create unique index if not exists uq_leads_live_phone_normalized
  on public.leads (phone_normalized)
  where merged_into is null
    and coalesce(crm_status, '') <> 'Duplicate Leads'
    and char_length(coalesce(phone_normalized, '')) >= 8;

do $mig$
declare
  d text;
  old_n text := $o$  insert into public.notifications (user_id, title, message, reference_link, channel)
  select up.id, 'Duplicate lead added',
         'A lead that already exists was entered again: ' || coalesce(nullif(new.name, ''), new.phone),
         '/duplicates', 'in_app'$o$;
  new_n text := $n$  insert into public.notifications (user_id, title, message, reference_link, channel)
  select up.id, 'Duplicate lead rejected',
         coalesce((select nullif(a.full_name, '') from public.user_profiles a where a.id = v_actor), 'Someone')
           || ' tried to add ' || coalesce(nullif(new.name, ''), 'a lead') || ' (' || coalesce(new.phone, '') || ') on '
           || to_char(now() at time zone 'Africa/Cairo', 'YYYY-MM-DD HH24:MI') || ' Cairo time. It already exists'
           || coalesce(', owned by ' || (select nullif(o.full_name, '') from public.user_profiles o where o.id = v_orig.owner_id), ' (no owner)')
           || '.',
         '/duplicates', 'in_app'$n$;
begin
  d := pg_get_functiondef('public.leads_route_duplicate_before_insert()'::regprocedure);
  if position(old_n in d) = 0 then raise exception 'leads_route_duplicate_before_insert: notification block not found'; end if;
  execute replace(d, old_n, new_n);
end
$mig$;

-- ─────────────────────────────────────────────────────────────────────────────
-- TASK 2 — Hide previous comments from the new agent on reassign
-- The choice is stored on the assignment (lead_assignees) and enforced by the lead_comments read rule (RLS).
-- Comments are never deleted. Admins/managers always see the full history; everyone keeps seeing their own comments.
-- ─────────────────────────────────────────────────────────────────────────────

alter table public.lead_assignees
  add column if not exists hide_previous_comments boolean not null default false,
  add column if not exists reassigned_at timestamptz;

-- Reassigning updates the assignee row in place (set_single_lead_assignee). A hide choice belongs to one agent, so
-- it is cleared whenever the row moves to someone else (the next prompt decides again).
create or replace function public.lead_assignees_reset_comment_visibility()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if NEW.user_id is distinct from OLD.user_id then
    NEW.hide_previous_comments := false;
    NEW.reassigned_at := null;
  end if;
  return NEW;
end;
$$;

drop trigger if exists trg_lead_assignees_reset_comment_visibility on public.lead_assignees;
create trigger trg_lead_assignees_reset_comment_visibility
  before update on public.lead_assignees
  for each row execute function public.lead_assignees_reset_comment_visibility();

-- Called by the "Hide previous comments from the new agent?" prompt right after a reassign.
create or replace function public.set_reassign_comment_visibility(p_lead_ids uuid[], p_hide boolean default true)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  n integer;
begin
  if not (public.is_admin_or_owner_v2() or public.is_lead_manager()) then
    raise exception 'Only admins and managers can hide previous comments';
  end if;
  update public.lead_assignees a
     set hide_previous_comments = p_hide,
         reassigned_at = case when p_hide then now() else null end
   where a.lead_id = any (p_lead_ids);
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.set_reassign_comment_visibility(uuid[], boolean) from public, anon;
grant execute on function public.set_reassign_comment_visibility(uuid[], boolean) to authenticated;

drop policy if exists lead_comments_select on public.lead_comments;
create policy lead_comments_select on public.lead_comments
  for select to authenticated
  using (
    (select public.is_admin_or_owner_v2())
    or (
      lead_id in (select l.id from public.leads l)
      and (
        user_id = (select auth.uid())
        or (select public.is_lead_manager())
        or not exists (
          select 1 from public.lead_assignees a
          where a.lead_id = lead_comments.lead_id
            and a.user_id = (select auth.uid())
            and a.hide_previous_comments
            and lead_comments.created_at < a.reassigned_at
        )
      )
    )
  );

-- Existing duplicates report (read-only): live leads sharing a normalized phone. Expected to return nothing now that
-- the unique index exists; kept as a view so admins can re-check any time.
create or replace view public.v_duplicate_phone_report
with (security_invoker = true) as
select l.phone_normalized, count(*) as leads, array_agg(l.id order by l.created_at) as lead_ids,
       array_agg(coalesce(up.full_name, '—') order by l.created_at) as owners
from public.leads l
left join public.user_profiles up on up.id = l.assigned_to
where l.merged_into is null and char_length(coalesce(l.phone_normalized, '')) >= 8
group by l.phone_normalized
having count(*) > 1;
