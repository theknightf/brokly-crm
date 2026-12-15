-- Today / Late for sales agents — one rule, computed (never stored), Africa/Cairo dates.
--
--   No action on the lead since it was assigned (last_real_action_at is null or older than assigned_at):
--       assigned today            → Today
--       assigned before today     → Late          (a reassign restarts the clock: assigned_at moves)
--   Otherwise the lead follows its follow-up date (leads.follow_up_due):
--       due today                 → Today
--       due before today and no action since the start of that day → Late   (an action on/after the day = done)
--       due later                 → Upcoming
--   Terminal / merged / duplicate leads are never in the queue.
--
-- An "action" = anything that moves leads.last_real_action_at: a call, a comment, a stage change, a site visit
-- (all through user_actions) and, from this migration on, scheduling a follow-up.
-- Old leads follow the same rule automatically (assigned_at is filled for every assigned lead): no backfill.

-- 1. The rule ------------------------------------------------------------------------------------------------
create or replace function public.lead_queue_bucket(
  p_assigned_to uuid, p_assigned_at timestamptz, p_last_action timestamptz, p_due date)
returns text
language sql
stable
set search_path to 'public'
as $$
  select case
    when p_assigned_to is not null
         and (p_last_action is null or (p_assigned_at is not null and p_last_action < p_assigned_at)) then
      case when coalesce((p_assigned_at at time zone 'Africa/Cairo')::date, public.cairo_today()) >= public.cairo_today()
           then 'today' else 'late' end
    when p_due is null then null
    when p_due < public.cairo_today() then
      case when p_last_action is null or p_last_action < (p_due::timestamp at time zone 'Africa/Cairo')
           then 'late' end
    when p_due = public.cairo_today() then 'today'
    else 'upcoming'
  end
$$;

-- 2. One queue view (same columns as before + bucket, is_virtual) ----------------------------------------------
-- Lead-driven, so a live lead is in the queue even without an open follow-up row (is_virtual = true; id = lead id).
-- security_invoker: callers only see rows their RLS on leads / follow_ups allows.
create or replace view public.v_open_follow_ups with (security_invoker = on) as
  select coalesce(f.id, l.id)                       as id,
         l.id                                       as lead_id,
         f.due_date                                 as due_date,
         nullif(f.due_time, '')                     as due_time,
         coalesce(f.created_by, l.assigned_to)      as created_by,
         l.assigned_to                              as lead_assigned_to,
         l.created_by                               as lead_created_by,
         coalesce(l.assigned_to, f.created_by)      as agent_id,
         (b.bucket = 'late')                        as is_late,
         b.bucket                                   as bucket,
         (f.id is null)                             as is_virtual
    from public.leads l
    cross join lateral (
      select public.lead_queue_bucket(l.assigned_to, l.assigned_at, l.last_real_action_at, l.follow_up_due) as bucket
    ) b
    left join public.follow_ups f
      on f.lead_id = l.id
     and f.follow_up_status::text not in ('Completed', 'Cancelled')
     and f.due_date = l.follow_up_due
   where b.bucket is not null
     and l.merged_into is null
     and coalesce(l.is_duplicate, false) = false
     and coalesce(l.crm_status, '') <> all (array['Done Deal', 'Not Interested', 'Cancellation', 'Duplicate Leads',
           'No Answer At All', 'Wrong Number', 'Closed Number', 'Low Budget', 'Data Rotation', 'Won', 'Lost'])
     and (l.assigned_to is not null or f.id is not null)
  union all
  -- Follow-ups not linked to a lead: by their own date.
  select f.id, null::uuid, f.due_date, nullif(f.due_time, ''), f.created_by, null::uuid, null::uuid, f.created_by,
         (public.lead_queue_bucket(null, null, null, f.due_date) = 'late'),
         public.lead_queue_bucket(null, null, null, f.due_date),
         false
    from public.follow_ups f
   where f.lead_id is null
     and f.follow_up_status::text not in ('Completed', 'Cancelled')
     and public.lead_queue_bucket(null, null, null, f.due_date) is not null
     -- follow_ups has open "select all" policies; keep other people's lead-less follow-ups out of the queue
     -- (own, their team leader, admins — same scope as follow_ups_select_policy).
     and (auth.uid() is null or f.created_by = auth.uid() or public.is_admin_or_owner_v2()
          or (f.created_by is not null and public.is_leader_of_lead_creator(f.created_by)));

-- 3. Counters (dashboards, badges) -----------------------------------------------------------------------------
create or replace function public.follow_ups_counts(p_is_admin boolean, p_owner_ids uuid[], p_today date)
returns jsonb
language sql
stable security definer
set search_path to 'public'
as $$
  select jsonb_build_object(
    'overdue',  count(*) filter (where v.bucket = 'late'),
    'dueToday', count(*) filter (where v.bucket = 'today'),
    'upcoming', count(*) filter (where v.bucket = 'upcoming'))
  from public.v_open_follow_ups v
  where p_is_admin or v.created_by = any (p_owner_ids) or v.lead_assigned_to = any (p_owner_ids) or v.lead_created_by = any (p_owner_ids);
$$;

-- 4. Follow-ups feed (Today / Late / Upcoming lists) ---------------------------------------------------------
create or replace function public.follow_ups_feed(
  p_is_admin boolean, p_owner_ids uuid[], p_done_limit integer default 400, p_to date default null,
  p_overdue_limit integer default null, p_today date default null)
returns jsonb
language sql
stable security definer
set search_path to 'public'
as $$
  with live as (
    select v.id, v.lead_id, v.due_date, v.bucket, v.is_virtual,
           (v.lead_id is not null
            and not exists (select 1 from public.call_logs c where c.lead_id = v.lead_id)
            and not exists (select 1 from public.call_logs c where c.entity_id = v.lead_id::text)
            and not exists (select 1 from public.user_actions ua where ua.lead_id = v.lead_id)) as untouched
    from public.v_open_follow_ups v
    where (p_is_admin or v.created_by = any (p_owner_ids) or v.lead_assigned_to = any (p_owner_ids) or v.lead_created_by = any (p_owner_ids))
      and (p_to is null or v.bucket in ('today', 'late') or v.due_date is null or v.due_date <= p_to)
  ),
  open_rows as (
    select id, lead_id, bucket, is_virtual from live where p_overdue_limit is null or p_today is null or bucket <> 'late'
    union all
    select id, lead_id, bucket, is_virtual from (
      select id, lead_id, bucket, is_virtual from live
      where p_overdue_limit is not null and p_today is not null and bucket = 'late'
      order by untouched desc, due_date desc nulls first
      limit p_overdue_limit
    ) od
  ),
  done_rows as (
    select f.id, f.lead_id, null::text as bucket, false as is_virtual from public.follow_ups f
    left join public.leads l on l.id = f.lead_id
    where f.follow_up_status::text = 'Completed'
      and (p_is_admin or f.created_by = any (p_owner_ids) or l.assigned_to = any (p_owner_ids) or l.created_by = any (p_owner_ids))
    order by f.completed_at desc nulls last
    limit p_done_limit
  ),
  picked as (select * from open_rows union all select * from done_rows)
  select coalesce(jsonb_agg(row order by (row->>'dueDate') nulls first, (row->>'dueTime')), '[]'::jsonb)
  from (
    select jsonb_build_object(
      'id', k.id,
      'title', coalesce(p.title, 'Follow up: ' || coalesce(l.name, '')),
      'contactName', coalesce(p.contact_name, l.name, ''),
      'contactType', coalesce(p.contact_type::text, 'Lead'),
      'contactPhone', coalesce(p.contact_phone, l.phone, ''),
      'contactEmail', coalesce(p.contact_email, l.email, ''),
      'type', coalesce(p.follow_up_type::text, 'Call'),
      'status', coalesce(p.follow_up_status::text, 'Pending'),
      'priority', coalesce(p.priority::text, 'Medium'),
      'dueDate', p.due_date, 'dueTime', p.due_time,
      'agent', coalesce(nullif(up.full_name, ''), p.agent, ''),
      'agentInitials', case when nullif(up.full_name, '') is not null
                            then upper(left((select string_agg(left(w, 1), '') from regexp_split_to_table(up.full_name, ' ') w), 2))
                            else coalesce(p.agent_initials, '') end,
      'notes', left(coalesce(p.notes, ''), 300),
      'propertyInterest', coalesce(p.property_interest, ''),
      'relationshipStatus', coalesce(p.relationship_status::text, 'New'),
      'completedAt', p.completed_at,
      'createdAt', to_char(coalesce(p.created_at, l.assigned_at, l.created_at), 'YYYY-MM-DD'),
      'leadId', coalesce(k.lead_id::text, p.lead_id::text, ''),
      'leadStatus', coalesce(l.crm_status, ''), 'leadPhone', coalesce(nullif(l.phone, ''), p.contact_phone, ''),
      'budgetMax', case when coalesce(l.budget_max, 0) > 0 then l.budget_max else null end,
      'lastActionAt', l.last_action_at, 'lastCallAt', lc.created_at, 'lastCallOutcome', coalesce(lc.outcome, ''),
      'assignedAt', l.assigned_at,
      'late', coalesce(k.bucket = 'late', false),
      'bucket', k.bucket,
      'virtual', k.is_virtual,
      'noAction', (l.assigned_to is not null and (l.last_real_action_at is null or l.last_real_action_at < l.assigned_at))
    ) as row
    from picked k
    left join public.follow_ups p on p.id = k.id and not k.is_virtual
    left join public.leads l on l.id = coalesce(k.lead_id, p.lead_id)
    left join public.user_profiles up on up.id = l.assigned_to
    left join lateral (
      select c.created_at, c.outcome from public.call_logs c
      where l.id is not null and lower(c.channel) = 'call' and c.lead_id = l.id
      order by c.created_at desc limit 1
    ) lc on true
    where k.is_virtual or p.id is not null
  ) q;
$$;

-- 5. Late & Today report ---------------------------------------------------------------------------------------
create or replace function public.late_today_report(p_from date default null, p_to date default null, p_agent uuid default null)
returns table(user_id uuid, full_name text, late_count integer, today_total integer, today_done integer, today_pending integer)
language plpgsql
stable security definer
set search_path to 'public'
as $$
declare
  v_today date := public.cairo_today();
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
    where v.bucket = 'late' and v.agent_id is not null group by 1
  ),
  pend as (
    select v.agent_id, count(*)::int n from public.v_open_follow_ups v
    where v.agent_id is not null
      and ((v.bucket = 'today' and v_today between v_from and v_to)
           or (v.bucket = 'upcoming' and v.due_date between v_from and v_to))
    group by 1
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

-- 6. Sales Performance "Late" drill-down: say why ---------------------------------------------------------------
do $$
declare
  d text := pg_get_functiondef('public.sales_performance_leads'::regproc);
  a text := $a$select l.id, l.name, l.phone, l.crm_status, ou.full_name, (v.due_date::timestamp at time zone 'Africa/Cairo'),
             case when l.last_real_action_at is null then 'No action yet'
                  when v.due_date < public.cairo_today() then (public.cairo_today() - v.due_date)::text || ' day(s) late'
                  else 'Due time passed' end
      from public.v_open_follow_ups v
      join leads l on l.id = v.lead_id
      left join user_profiles ou on ou.id = l.assigned_to
      where v.is_late and v.agent_id = p_user
      order by v.due_date;$a$;
  b text := $b$select l.id, l.name, l.phone, l.crm_status, ou.full_name,
             coalesce((v.due_date::timestamp at time zone 'Africa/Cairo'), l.assigned_at),
             case when l.last_real_action_at is null or l.last_real_action_at < l.assigned_at
                    then 'No action since assigned (' || (public.cairo_today() - (l.assigned_at at time zone 'Africa/Cairo')::date)::text || ' day(s))'
                  else (public.cairo_today() - v.due_date)::text || ' day(s) late' end
      from public.v_open_follow_ups v
      join leads l on l.id = v.lead_id
      left join user_profiles ou on ou.id = l.assigned_to
      where v.is_late and v.agent_id = p_user
      order by coalesce(v.due_date, (l.assigned_at at time zone 'Africa/Cairo')::date);$b$;
begin
  if position(a in d) = 0 then
    raise exception 'sales_performance_leads late branch not found';
  end if;
  execute replace(d, a, b);
end $$;

-- 7. Scheduling a follow-up is an action -----------------------------------------------------------------------
-- A user setting, moving or completing (clearing) the lead's follow-up date directly — the column is in their UPDATE,
-- not set by another trigger, not part of a reassign — stamps last_real_action_at, so the lead leaves Today/Late and
-- follows the new date. (Stage changes are actions already; their trigger-side clearing does not list the column.)
create or replace function public.leads_schedule_counts_as_action()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if auth.uid() is not null
     and pg_trigger_depth() = 1
     and NEW.follow_up_due is distinct from OLD.follow_up_due
     and NEW.assigned_to is not distinct from OLD.assigned_to then
    NEW.last_real_action_at := greatest(coalesce(OLD.last_real_action_at, now()), now());
  end if;
  return NEW;
end;
$$;

drop trigger if exists trg_0a_leads_schedule_is_action on public.leads;
create trigger trg_0a_leads_schedule_is_action
  before update of follow_up_due on public.leads
  for each row execute function public.leads_schedule_counts_as_action();
