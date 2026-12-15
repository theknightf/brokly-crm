-- ONE definition of "Late", used by the follow-ups list, the badges/counts and the reports.
--
-- Late means one of:
--   1. the lead is assigned to an agent and NO real action was ever recorded on it
--      (call, comment, status change, follow-up)  -> Late immediately after assignment;
--   2. the follow-up's due day is before today (Africa/Cairo);
--   3. the follow-up is due today at a set time that has already passed (Cairo clock) and no action was recorded
--      on the lead since that time.
-- A lead leaves Late as soon as it gets an action (last_real_action_at is set by the existing triggers).

create or replace function public.follow_up_is_late(
  p_due_date date,
  p_due_time text,
  p_assigned_to uuid,
  p_last_real_action timestamptz
) returns boolean
language sql
stable
as $$
  select case
    when p_assigned_to is not null and p_last_real_action is null then true
    when p_due_date is null then false
    when p_due_date < public.cairo_today() then true
    when p_due_date = public.cairo_today() and coalesce(p_due_time, '') ~ '^\d{1,2}:\d{2}' then
      ((p_due_date + p_due_time::time) at time zone 'Africa/Cairo') < now()
      and (p_last_real_action is null
           or p_last_real_action < ((p_due_date + p_due_time::time) at time zone 'Africa/Cairo'))
    else false
  end
$$;

-- Every open follow-up that is "live" (same rules the list always used) with its Late flag and its owner.
create or replace view public.v_open_follow_ups
with (security_invoker = true) as
select
  f.id,
  f.lead_id,
  f.due_date,
  nullif(f.due_time::text, '') as due_time,
  f.created_by,
  l.assigned_to as lead_assigned_to,
  l.created_by as lead_created_by,
  coalesce(l.assigned_to, f.created_by) as agent_id,
  public.follow_up_is_late(f.due_date, f.due_time::text, l.assigned_to, l.last_real_action_at) as is_late
from public.follow_ups f
left join public.leads l on l.id = f.lead_id
where f.follow_up_status::text not in ('Completed', 'Cancelled')
  and (f.lead_id is null
       or (l.id is not null and l.follow_up_due is not null and l.follow_up_due = f.due_date
           and lower(coalesce(l.crm_status, '')) not in ('done deal','not interested','cancellation','duplicate leads',
                                                       'wrong number','closed number','low budget')));

grant select on public.v_open_follow_ups to authenticated, service_role;

-- Badges / dashboard counts
create or replace function public.follow_ups_counts(p_is_admin boolean, p_owner_ids uuid[], p_today date)
returns jsonb
language sql
stable security definer
set search_path to 'public'
as $$
  select jsonb_build_object(
    'overdue',  count(*) filter (where v.is_late),
    'dueToday', count(*) filter (where not v.is_late and v.due_date =  p_today),
    'upcoming', count(*) filter (where not v.is_late and v.due_date >  p_today))
  from public.v_open_follow_ups v
  where p_is_admin or v.created_by = any (p_owner_ids) or v.lead_assigned_to = any (p_owner_ids) or v.lead_created_by = any (p_owner_ids);
$$;

-- The list: same rows as before, plus a 'late' flag from the shared definition. Late rows are the ones limited by
-- p_overdue_limit (never-acted leads first).
create or replace function public.follow_ups_feed(
  p_is_admin boolean, p_owner_ids uuid[], p_done_limit integer default 400, p_to date default null,
  p_overdue_limit integer default null, p_today date default null)
returns jsonb
language sql
stable security definer
set search_path to 'public'
as $$
  with live as (
    select v.id, v.due_date, v.is_late,
           (v.lead_id is not null
            and not exists (select 1 from public.call_logs c where c.lead_id = v.lead_id)
            and not exists (select 1 from public.call_logs c where c.entity_id = v.lead_id::text)
            and not exists (select 1 from public.user_actions ua where ua.lead_id = v.lead_id)) as untouched
    from public.v_open_follow_ups v
    where (p_is_admin or v.created_by = any (p_owner_ids) or v.lead_assigned_to = any (p_owner_ids) or v.lead_created_by = any (p_owner_ids))
      and (p_to is null or v.due_date is null or v.due_date <= p_to)
  ),
  open_ids as (
    select id from live where p_overdue_limit is null or p_today is null or not is_late
    union all
    select id from (
      select id from live
      where p_overdue_limit is not null and p_today is not null and is_late
      order by untouched desc, due_date desc
      limit p_overdue_limit
    ) od
  ),
  done_ids as (
    select f.id from public.follow_ups f
    left join public.leads l on l.id = f.lead_id
    where f.follow_up_status::text = 'Completed'
      and (p_is_admin or f.created_by = any (p_owner_ids) or l.assigned_to = any (p_owner_ids) or l.created_by = any (p_owner_ids))
    order by f.completed_at desc nulls last
    limit p_done_limit
  ),
  picked as (select id from open_ids union all select id from done_ids)
  select coalesce(jsonb_agg(row order by (row->>'dueDate'), (row->>'dueTime')), '[]'::jsonb)
  from (
    select jsonb_build_object(
      'id', p.id, 'title', p.title, 'contactName', p.contact_name, 'contactType', p.contact_type,
      'contactPhone', p.contact_phone, 'contactEmail', p.contact_email, 'type', p.follow_up_type,
      'status', p.follow_up_status, 'priority', p.priority, 'dueDate', p.due_date, 'dueTime', p.due_time,
      'agent', coalesce(nullif(up.full_name, ''), p.agent, ''),
      'agentInitials', case when nullif(up.full_name, '') is not null
                            then upper(left((select string_agg(left(w, 1), '') from regexp_split_to_table(up.full_name, ' ') w), 2))
                            else coalesce(p.agent_initials, '') end,
      'notes', left(coalesce(p.notes, ''), 300), 'propertyInterest', p.property_interest,
      'relationshipStatus', p.relationship_status, 'completedAt', p.completed_at,
      'createdAt', to_char(p.created_at, 'YYYY-MM-DD'), 'leadId', coalesce(p.lead_id::text, ''),
      'leadStatus', coalesce(l.crm_status, ''), 'leadPhone', coalesce(nullif(l.phone, ''), p.contact_phone, ''),
      'budgetMax', case when coalesce(l.budget_max, 0) > 0 then l.budget_max else null end,
      'lastActionAt', l.last_action_at, 'lastCallAt', lc.created_at, 'lastCallOutcome', coalesce(lc.outcome, ''),
      'late', coalesce(vv.is_late, false)
    ) as row
    from picked k
    join public.follow_ups p on p.id = k.id
    left join public.v_open_follow_ups vv on vv.id = p.id
    left join public.leads l on l.id = p.lead_id
    left join public.user_profiles up on up.id = l.assigned_to
    left join lateral (
      select c.created_at, c.outcome from public.call_logs c
      where l.id is not null and lower(c.channel) = 'call' and c.lead_id = l.id
      order by c.created_at desc limit 1
    ) lc on true
  ) q;
$$;

-- Report: per sales agent, Late (as of now) and Today (follow-ups due in the Cairo date range, done vs pending).
-- Admins see everyone (or one agent); everyone else only themselves.
create or replace function public.late_today_report(
  p_from date default null,
  p_to date default null,
  p_agent uuid default null
) returns table (
  user_id uuid,
  full_name text,
  late_count integer,
  today_total integer,
  today_done integer,
  today_pending integer
)
language plpgsql
stable security definer
set search_path to 'public'
as $$
declare
  v_from date := coalesce(p_from, public.cairo_today());
  v_to   date := coalesce(p_to, coalesce(p_from, public.cairo_today()));
  v_admin boolean := public.is_admin_or_owner_v2();
  v_agent uuid := p_agent;
begin
  if not v_admin then
    v_agent := auth.uid();
  end if;
  return query
  with late as (
    select v.agent_id, count(*)::int n from public.v_open_follow_ups v
    where v.is_late and v.agent_id is not null group by 1
  ),
  pend as (
    select v.agent_id, count(*)::int n from public.v_open_follow_ups v
    -- every open follow-up due in the range (a late one is also counted in late_count)
    where v.due_date between v_from and v_to and v.agent_id is not null group by 1
  ),
  done as (
    select coalesce(l.assigned_to, f.created_by) as agent_id, count(*)::int n
    from public.follow_ups f left join public.leads l on l.id = f.lead_id
    where f.follow_up_status::text = 'Completed' and f.due_date between v_from and v_to
    group by 1
  )
  select up.id, coalesce(nullif(up.full_name, ''), up.email, '—'),
         coalesce(late.n, 0), coalesce(pend.n, 0) + coalesce(done.n, 0), coalesce(done.n, 0), coalesce(pend.n, 0)
  from public.user_profiles up
  left join late on late.agent_id = up.id
  left join pend on pend.agent_id = up.id
  left join done on done.agent_id = up.id
  where (v_agent is null or up.id = v_agent)
    and (late.n is not null or pend.n is not null or done.n is not null)
  order by coalesce(late.n, 0) desc, 2;
end;
$$;

revoke all on function public.late_today_report(date, date, uuid) from public, anon;
grant execute on function public.late_today_report(date, date, uuid) to authenticated, service_role;

-- Backfill: assigned leads that never got a follow-up date (so they showed nowhere) get today's date; the existing
-- triggers create their follow-up row. Closed/terminal statuses are left alone.
update public.leads
set follow_up_due = public.cairo_today()
where assigned_to is not null
  and follow_up_due is null
  and last_real_action_at is null
  and merged_into is null
  and coalesce(is_duplicate, false) = false
  and coalesce(crm_status, '') <> all (array['Done Deal','Not Interested','Cancellation','Duplicate Leads','No Answer At All',
                                             'Wrong Number','Closed Number','Low Budget','Data Rotation','Won','Lost']);
