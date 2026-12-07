-- "Untouched" = no call (by lead_id or entity_id) and no recorded action (user_actions) on the lead.
-- leads.last_action_at was not enough: bulk import / claim stamps it, so ~4k never-called Fresh Leads of one agent
-- looked "touched" and stayed off the overdue page. These leads come first in the Overdue list.
create or replace function public.follow_ups_feed(
  p_is_admin boolean, p_owner_ids uuid[], p_done_limit integer default 400,
  p_to date default null, p_overdue_limit integer default null, p_today date default null)
returns jsonb
language sql
stable security definer
set search_path to 'public'
as $function$
  with scoped as (
    select f.id, f.lead_id, f.due_date, f.follow_up_status, f.completed_at,
           l.id as l_id, l.follow_up_due as l_due, l.crm_status as l_status, l.last_action_at as l_action
    from public.follow_ups f
    left join public.leads l on l.id = f.lead_id
    where p_is_admin or f.created_by = any (p_owner_ids) or l.assigned_to = any (p_owner_ids) or l.created_by = any (p_owner_ids)
  ),
  live as (
    select s.id, s.due_date,
           (s.l_id is not null
            and not exists (select 1 from public.call_logs c where c.lead_id = s.l_id)
            and not exists (select 1 from public.call_logs c where c.entity_id = s.l_id::text)
            and not exists (select 1 from public.user_actions ua where ua.lead_id = s.l_id)) as untouched
    from scoped s
    where s.follow_up_status::text not in ('Completed', 'Cancelled')
      and (p_to is null or s.due_date is null or s.due_date <= p_to)
      and (s.lead_id is null
           or (s.l_id is not null and s.l_due is not null and s.l_due = s.due_date
               and lower(coalesce(s.l_status, '')) not in ('done deal','not interested','cancellation','duplicate leads',
                                                           'wrong number','closed number','low budget')))
  ),
  open_ids as (
    select id from live where p_overdue_limit is null or p_today is null or due_date is null or due_date >= p_today
    union all
    select id from (
      select id from live
      where p_overdue_limit is not null and p_today is not null and due_date < p_today
      order by untouched desc, due_date desc
      limit p_overdue_limit
    ) od
  ),
  done_ids as (
    select s.id from scoped s
    where s.follow_up_status::text = 'Completed'
    order by s.completed_at desc nulls last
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
      'lastActionAt', l.last_action_at, 'lastCallAt', lc.created_at, 'lastCallOutcome', coalesce(lc.outcome, '')
    ) as row
    from picked k
    join public.follow_ups p on p.id = k.id
    left join public.leads l on l.id = p.lead_id
    left join public.user_profiles up on up.id = l.assigned_to
    left join lateral (
      select c.created_at, c.outcome from public.call_logs c
      where l.id is not null and lower(c.channel) = 'call' and c.lead_id = l.id
      order by c.created_at desc limit 1
    ) lc on true
  ) q;
$function$;

