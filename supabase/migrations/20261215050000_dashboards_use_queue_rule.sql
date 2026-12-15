-- My Work dashboard, employee report and weekly report: Late / Today from the one rule
-- (public.lead_queue_bucket via v_open_follow_ups) instead of their own "follow_up_due < today".
-- Each function is patched in place (only the Late/Today parts change); a missing marker aborts the migration.

-- 1. tl_my_dashboard (agent "My Work" KPIs + Today / Overdue lists)
do $$
declare
  d text := pg_get_functiondef('public.tl_my_dashboard'::regproc);
  old_live text := $o$SELECT f.lead_id, f.due_date, f.due_time, l.name, l.crm_status
    FROM public.follow_ups f JOIN public.leads l ON l.id = f.lead_id
    WHERE l.assigned_to = v_uid AND f.follow_up_status::text NOT IN ('Completed', 'Cancelled')
      AND l.follow_up_due IS NOT NULL AND l.follow_up_due = f.due_date
      AND lower(coalesce(l.crm_status, '')) <> ALL (SELECT lower(x) FROM unnest(terminal) x)
      AND l.merged_into IS NULL AND NOT coalesce(l.is_duplicate, false))$o$;
  new_live text := $n$SELECT v.lead_id, v.due_date, v.due_time, l.name, l.crm_status, v.bucket,
           CASE WHEN l.last_real_action_at IS NULL OR l.last_real_action_at < l.assigned_at
                THEN v_today - (l.assigned_at AT TIME ZONE 'Africa/Cairo')::date
                ELSE v_today - v.due_date END AS days_late
    FROM public.v_open_follow_ups v JOIN public.leads l ON l.id = v.lead_id
    WHERE v.agent_id = v_uid)$n$;
begin
  if (length(d) - length(replace(d, old_live, ''))) / length(old_live) <> 2 then
    raise exception 'tl_my_dashboard: live CTE marker not found twice';
  end if;
  d := replace(d, old_live, new_live);
  if position('WHERE due_date < v_today' in d) = 0 or position('WHERE due_date = v_today' in d) = 0
     or position($q$'days_late', v_today - due_date$q$ in d) = 0 then
    raise exception 'tl_my_dashboard: due_date markers not found';
  end if;
  d := replace(d, 'WHERE due_date < v_today', $q$WHERE bucket = 'late'$q$);
  d := replace(d, 'WHERE due_date = v_today', $q$WHERE bucket = 'today'$q$);
  d := replace(d, $q$'days_late', v_today - due_date$q$, $q$'days_late', days_late$q$);
  d := replace(d, 'ORDER BY due_date LIMIT v_top', 'ORDER BY days_late DESC LIMIT v_top');
  d := replace(d, $q$'stage', crm_status) ORDER BY due_date)$q$, $q$'stage', crm_status) ORDER BY days_late DESC)$q$);
  execute d;
end $$;

-- 2. employee_report_stats (admin employee page)
do $$
declare
  d text := pg_get_functiondef('public.employee_report_stats'::regproc);
  a1 text := $a$(SELECT count(*) FROM public.leads l WHERE l.assigned_to = p_user AND coalesce(l.is_duplicate, false) = false
                AND l.merged_into IS NULL AND l.follow_up_due < v_today AND coalesce(l.crm_status, '') <> ALL (terminal))$a$;
  a2 text := $a$(SELECT count(*) FROM public.follow_ups f JOIN public.leads l ON l.id = f.lead_id
                WHERE l.assigned_to = p_user AND f.follow_up_status::text IN ('Pending', 'In Progress', 'Overdue')
                AND f.due_date < v_today AND coalesce(l.is_duplicate, false) = false)$a$;
  b text := $b$(SELECT count(*) FROM public.v_open_follow_ups v WHERE v.agent_id = p_user AND v.bucket = 'late')$b$;
begin
  if position(a1 in d) = 0 or position(a2 in d) = 0 then
    raise exception 'employee_report_stats: overdue markers not found';
  end if;
  execute replace(replace(d, a1, b), a2, b);
end $$;

-- 3. weekly_agents_report (Weekly report: overdue / due today / overdue list)
do $$
declare
  d text := pg_get_functiondef('public.weekly_agents_report'::regproc);
  m1 text := $a$         x.last_action_at, x.assigned_at, x.priority,$a$;
  r1 text := $b$         x.last_action_at, x.assigned_at, x.priority,
         case when x.merged_into is null and not coalesce(x.is_duplicate, false)
                   and coalesce(x.crm_status, '') <> all (array['Done Deal','Not Interested','Cancellation','Duplicate Leads',
                       'No Answer At All','Wrong Number','Closed Number','Low Budget','Data Rotation','Won','Lost'])
              then public.lead_queue_bucket(x.assigned_to, x.assigned_at, x.last_real_action_at, x.follow_up_due) end as qb,
         (x.last_real_action_at is null or x.last_real_action_at < x.assigned_at) as no_action,$b$;
  m2 text := $a$'overdue', (select count(*) from l, today where l.assigned_to = a.id and not l.is_closed
                      and l.follow_up_due < today.d),$a$;
  r2 text := $b$'overdue', (select count(*) from l where l.assigned_to = a.id and l.qb = 'late'),$b$;
  m3 text := $a$'dueToday', (select count(*) from l, today where l.assigned_to = a.id and not l.is_closed
                       and l.follow_up_due = today.d),$a$;
  r3 text := $b$'dueToday', (select count(*) from l where l.assigned_to = a.id and l.qb = 'today'),$b$;
  m4 text := $a$'daysLate', (select d from today) - o.follow_up_due,$a$;
  r4 text := $b$'daysLate', (select d from today) - case when o.no_action or o.follow_up_due is null
                                                then (o.assigned_at at time zone 'Africa/Cairo')::date else o.follow_up_due end,
                   'noAction', o.no_action,$b$;
  m5 text := $a$from l, today where l.assigned_to = a.id and not l.is_closed and l.follow_up_due < today.d
            order by rk, l.follow_up_due limit 150$a$;
  r5 text := $b$from l where l.assigned_to = a.id and l.qb = 'late'
            order by rk, l.follow_up_due nulls first limit 150$b$;
begin
  if position(m1 in d) = 0 or position(m2 in d) = 0 or position(m3 in d) = 0 or position(m4 in d) = 0 or position(m5 in d) = 0 then
    raise exception 'weekly_agents_report: markers not found';
  end if;
  execute replace(replace(replace(replace(replace(d, m1, r1), m2, r2), m3, r3), m4, r4), m5, r5);
end $$;
