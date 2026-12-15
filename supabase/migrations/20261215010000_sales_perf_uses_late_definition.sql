-- Sales Performance "Late" column and its drill-down used their own rule (lead follow-up date before today), which
-- missed never-acted new leads and did not match the Follow-ups list. Both now read the shared v_open_follow_ups.is_late.
-- The function bodies are patched in place (exact text replace) so nothing else in them changes; the DO block fails
-- loudly if the expected text is not found.
do $mig$
declare
  d text;
  old_v2 text := $o$lt as (
    select l.assigned_to uid, count(*)::int n
    from leads l
    where l.follow_up_due < (now() at time zone 'Africa/Cairo')::date
      and coalesce(l.crm_status, '') not in ('Done Deal','Won','Lost','Cancellation','Not Interested','Duplicate Leads','Wrong Number','Closed Number','Low Budget')
    group by 1
  ),$o$;
  new_v2 text := $n$lt as (
    select v.agent_id uid, count(*)::int n
    from public.v_open_follow_ups v
    where v.is_late
    group by 1
  ),$n$;
  old_lt text := $o$      select l.id, l.name, l.phone, l.crm_status, ou.full_name, (l.follow_up_due::timestamp at time zone 'Africa/Cairo'),
             ((now() at time zone 'Africa/Cairo')::date - l.follow_up_due)::text || ' day(s) late'
      from leads l
      left join user_profiles ou on ou.id = l.assigned_to
      where l.assigned_to = p_user and l.follow_up_due < (now() at time zone 'Africa/Cairo')::date
        and coalesce(l.crm_status, '') not in ('Done Deal','Won','Lost','Cancellation','Not Interested','Duplicate Leads','Wrong Number','Closed Number','Low Budget')
      order by l.follow_up_due;$o$;
  new_lt text := $n$      select l.id, l.name, l.phone, l.crm_status, ou.full_name, (v.due_date::timestamp at time zone 'Africa/Cairo'),
             case when l.last_real_action_at is null then 'No action yet'
                  when v.due_date < public.cairo_today() then (public.cairo_today() - v.due_date)::text || ' day(s) late'
                  else 'Due time passed' end
      from public.v_open_follow_ups v
      join leads l on l.id = v.lead_id
      left join user_profiles ou on ou.id = l.assigned_to
      where v.is_late and v.agent_id = p_user
      order by v.due_date;$n$;
begin
  d := pg_get_functiondef('public.sales_performance_v2(date,date)'::regprocedure);
  if position(old_v2 in d) = 0 then raise exception 'sales_performance_v2: late block not found'; end if;
  execute replace(d, old_v2, new_v2);

  d := pg_get_functiondef('public.sales_performance_leads(uuid,text,date,date)'::regprocedure);
  if position(old_lt in d) = 0 then raise exception 'sales_performance_leads: late block not found'; end if;
  execute replace(d, old_lt, new_lt);
end
$mig$;
