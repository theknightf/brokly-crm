-- Team Leader "My Work" dashboard: ONE call that returns ONLY the caller's own numbers (never the team's).
-- The people in scope come from auth.uid(); the function accepts no user id from the client. Same sources as the rest of
-- the site: period_leaderboard() for calls / actions / meetings / deals, the lead's current owner for pipeline and follow-ups.
-- Rollback: DROP FUNCTION public.tl_my_dashboard(date, date, int, int);
CREATE OR REPLACE FUNCTION public.tl_my_dashboard(
  p_from date DEFAULT NULL,          -- Cairo calendar days, inclusive
  p_to date DEFAULT NULL,
  p_untouched_hours int DEFAULT 24,
  p_top int DEFAULT 8)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public'
AS $f$
DECLARE
  v_uid uuid := auth.uid();
  v_today date := (now() AT TIME ZONE 'Africa/Cairo')::date;
  v_to date;
  v_from date;
  v_tmp date;
  v_days int;
  v_pfrom date;
  v_pto date;
  v_s timestamptz;
  v_e timestamptz;
  v_ps timestamptz;
  v_pe timestamptz;
  v_top int := greatest(1, least(coalesce(p_top, 8), 50));
  v_hours int := greatest(1, coalesce(p_untouched_hours, 24));
  v_afc boolean;
  cur record;
  prv record;
  v_recv_cur int;
  v_recv_prev int;
  v_fu_done_cur int;
  v_fu_done_prev int;
  v_series jsonb;
  v_status jsonb;
  v_sources jsonb;
  v_now jsonb;
  v_tasks jsonb;
  v_attn jsonb;
  terminal text[] := ARRAY['Done Deal','Not Interested','Cancellation','Duplicate Leads','No Answer At All','Wrong Number',
                           'Closed Number','Low Budget','Data Rotation','Won','Lost'];
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501';
  END IF;
  v_to := least(coalesce(p_to, v_today), v_today);
  v_from := least(coalesce(p_from, v_to), v_today);
  IF v_from > v_to THEN v_tmp := v_from; v_from := v_to; v_to := v_tmp; END IF;
  IF v_to - v_from > 365 THEN
    RAISE EXCEPTION 'range too long (max 366 days)' USING ERRCODE = '22023';
  END IF;
  v_days := v_to - v_from + 1;
  v_pfrom := v_from - v_days;
  v_pto := v_from - 1;
  v_s := v_from::timestamp AT TIME ZONE 'Africa/Cairo';
  v_e := (v_to + 1)::timestamp AT TIME ZONE 'Africa/Cairo';
  v_ps := v_pfrom::timestamp AT TIME ZONE 'Africa/Cairo';
  v_pe := (v_pto + 1)::timestamp AT TIME ZONE 'Africa/Cairo';
  SELECT coalesce(actions_from_calls, false) INTO v_afc FROM public.user_profiles WHERE id = v_uid;

  SELECT * INTO cur FROM public.period_leaderboard(v_from, v_to) WHERE user_id = v_uid;
  SELECT * INTO prv FROM public.period_leaderboard(v_pfrom, v_pto) WHERE user_id = v_uid;

  SELECT count(*) INTO v_recv_cur FROM public.leads l
   WHERE l.assigned_to = v_uid AND l.merged_into IS NULL AND NOT coalesce(l.is_duplicate, false)
     AND coalesce(l.assigned_at, l.created_at) >= v_s AND coalesce(l.assigned_at, l.created_at) < v_e;
  SELECT count(*) INTO v_recv_prev FROM public.leads l
   WHERE l.assigned_to = v_uid AND l.merged_into IS NULL AND NOT coalesce(l.is_duplicate, false)
     AND coalesce(l.assigned_at, l.created_at) >= v_ps AND coalesce(l.assigned_at, l.created_at) < v_pe;
  SELECT count(*) INTO v_fu_done_cur FROM public.follow_ups f JOIN public.leads l ON l.id = f.lead_id
   WHERE l.assigned_to = v_uid AND f.follow_up_status::text = 'Completed' AND f.completed_at >= v_s AND f.completed_at < v_e;
  SELECT count(*) INTO v_fu_done_prev FROM public.follow_ups f JOIN public.leads l ON l.id = f.lead_id
   WHERE l.assigned_to = v_uid AND f.follow_up_status::text = 'Completed' AND f.completed_at >= v_ps AND f.completed_at < v_pe;

  -- activity series: per hour for a single day, per day otherwise (Cairo time)
  IF v_from = v_to THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object('t', lpad(h.h::text, 2, '0') || ':00', 'calls', coalesce(c.calls, 0),
             'answered', coalesce(c.answered, 0), 'actions', CASE WHEN v_afc THEN coalesce(c.calls, 0) ELSE coalesce(n.n, 0) END)
             ORDER BY h.h), '[]'::jsonb)
      INTO v_series
    FROM generate_series(0, 23) AS h(h)
    LEFT JOIN (
      SELECT extract(hour FROM c.created_at AT TIME ZONE 'Africa/Cairo')::int AS h,
             count(*) FILTER (WHERE lower(c.channel) = 'call') AS calls,
             count(*) FILTER (WHERE public.is_answered_outcome(c.outcome, c.channel, c.duration_seconds)) AS answered
      FROM public.call_logs c WHERE c.user_id = v_uid AND c.created_at >= v_s AND c.created_at < v_e GROUP BY 1) c ON c.h = h.h
    LEFT JOIN (
      SELECT extract(hour FROM a.created_at AT TIME ZONE 'Africa/Cairo')::int AS h, count(*) AS n
      FROM public.user_actions a
      WHERE a.user_id = v_uid AND a.action_type = 'NOTE' AND a.created_at >= v_s AND a.created_at < v_e
        AND EXISTS (SELECT 1 FROM public.lead_comments lc WHERE lc.id::text = a.source_id AND public.is_written_comment(lc.body))
      GROUP BY 1) n ON n.h = h.h;
  ELSE
    SELECT coalesce(jsonb_agg(jsonb_build_object('t', d.d, 'calls', coalesce(c.calls, 0), 'answered', coalesce(c.answered, 0),
             'actions', CASE WHEN v_afc THEN coalesce(c.calls, 0) ELSE coalesce(n.n, 0) END) ORDER BY d.d), '[]'::jsonb)
      INTO v_series
    FROM generate_series(v_from, v_to, interval '1 day') AS g(d0)
    CROSS JOIN LATERAL (SELECT g.d0::date AS d) d
    LEFT JOIN (
      SELECT (c.created_at AT TIME ZONE 'Africa/Cairo')::date AS d,
             count(*) FILTER (WHERE lower(c.channel) = 'call') AS calls,
             count(*) FILTER (WHERE public.is_answered_outcome(c.outcome, c.channel, c.duration_seconds)) AS answered
      FROM public.call_logs c WHERE c.user_id = v_uid AND c.created_at >= v_s AND c.created_at < v_e GROUP BY 1) c ON c.d = d.d
    LEFT JOIN (
      SELECT (a.created_at AT TIME ZONE 'Africa/Cairo')::date AS d, count(*) AS n
      FROM public.user_actions a
      WHERE a.user_id = v_uid AND a.action_type = 'NOTE' AND a.created_at >= v_s AND a.created_at < v_e
        AND EXISTS (SELECT 1 FROM public.lead_comments lc WHERE lc.id::text = a.source_id AND public.is_written_comment(lc.body))
      GROUP BY 1) n ON n.d = d.d;
  END IF;

  -- my pipeline right now (my leads only)
  SELECT coalesce(jsonb_agg(jsonb_build_object('key', k, 'n', n) ORDER BY n DESC), '[]'::jsonb) INTO v_status FROM (
    SELECT coalesce(nullif(l.crm_status, ''), nullif(l.lead_status::text, ''), 'Fresh Leads') AS k, count(*) AS n
    FROM public.leads l
    WHERE l.assigned_to = v_uid AND l.merged_into IS NULL AND NOT coalesce(l.is_duplicate, false)
      AND coalesce(l.crm_status, '') <> 'Duplicate Leads'
    GROUP BY 1) s;

  -- leads I received in the window, by source
  SELECT coalesce(jsonb_agg(jsonb_build_object('key', k, 'n', n) ORDER BY n DESC), '[]'::jsonb) INTO v_sources FROM (
    SELECT coalesce(nullif(btrim(l.source), ''), 'Unknown') AS k, count(*) AS n
    FROM public.leads l
    WHERE l.assigned_to = v_uid AND l.merged_into IS NULL AND NOT coalesce(l.is_duplicate, false)
      AND coalesce(l.assigned_at, l.created_at) >= v_s AND coalesce(l.assigned_at, l.created_at) < v_e
    GROUP BY 1 ORDER BY 2 DESC LIMIT 12) s;

  -- snapshots (do not follow the date range)
  WITH live AS (
    SELECT f.lead_id, f.due_date, f.due_time, l.name, l.crm_status
    FROM public.follow_ups f JOIN public.leads l ON l.id = f.lead_id
    WHERE l.assigned_to = v_uid AND f.follow_up_status::text NOT IN ('Completed', 'Cancelled')
      AND l.follow_up_due IS NOT NULL AND l.follow_up_due = f.due_date
      AND lower(coalesce(l.crm_status, '')) <> ALL (SELECT lower(x) FROM unnest(terminal) x)
      AND l.merged_into IS NULL AND NOT coalesce(l.is_duplicate, false))
  SELECT jsonb_build_object(
    'fu_overdue', (SELECT count(*) FROM live WHERE due_date < v_today),
    'fu_due_today', (SELECT count(*) FROM live WHERE due_date = v_today),
    'untouched', (SELECT count(*) FROM public.leads l
                   WHERE l.assigned_to = v_uid AND l.last_real_action_at IS NULL AND l.merged_into IS NULL
                     AND NOT coalesce(l.is_duplicate, false)
                     AND lower(coalesce(l.crm_status, '')) <> ALL (SELECT lower(x) FROM unnest(terminal) x)
                     AND coalesce(l.assigned_at, l.created_at) < now() - make_interval(hours => v_hours)))
  INTO v_now FROM (SELECT 1) _;

  WITH live AS (
    SELECT f.lead_id, f.due_date, f.due_time, l.name, l.crm_status
    FROM public.follow_ups f JOIN public.leads l ON l.id = f.lead_id
    WHERE l.assigned_to = v_uid AND f.follow_up_status::text NOT IN ('Completed', 'Cancelled')
      AND l.follow_up_due IS NOT NULL AND l.follow_up_due = f.due_date
      AND lower(coalesce(l.crm_status, '')) <> ALL (SELECT lower(x) FROM unnest(terminal) x)
      AND l.merged_into IS NULL AND NOT coalesce(l.is_duplicate, false))
  SELECT jsonb_build_object(
    'due_today', coalesce((SELECT jsonb_agg(jsonb_build_object('lead_id', lead_id, 'name', name, 'due_time', due_time, 'stage', crm_status)
                            ORDER BY due_time) FROM (SELECT * FROM live WHERE due_date = v_today ORDER BY due_time LIMIT v_top) t), '[]'::jsonb),
    'overdue_top', coalesce((SELECT jsonb_agg(jsonb_build_object('lead_id', lead_id, 'name', name, 'due_date', due_date,
                            'days_late', v_today - due_date, 'stage', crm_status) ORDER BY due_date)
                          FROM (SELECT * FROM live WHERE due_date < v_today ORDER BY due_date LIMIT v_top) t), '[]'::jsonb))
  INTO v_tasks;

  SELECT jsonb_build_object(
    'untouched_top', coalesce((SELECT jsonb_agg(jsonb_build_object('lead_id', id, 'name', name, 'since', coalesce(assigned_at, created_at), 'stage', crm_status)
                              ORDER BY coalesce(assigned_at, created_at))
                       FROM (SELECT l.id, l.name, l.assigned_at, l.created_at, l.crm_status FROM public.leads l
                              WHERE l.assigned_to = v_uid AND l.last_real_action_at IS NULL AND l.merged_into IS NULL
                                AND NOT coalesce(l.is_duplicate, false)
                                AND lower(coalesce(l.crm_status, '')) <> ALL (SELECT lower(x) FROM unnest(terminal) x)
                                AND coalesce(l.assigned_at, l.created_at) < now() - make_interval(hours => v_hours)
                              ORDER BY coalesce(l.assigned_at, l.created_at) LIMIT v_top) t), '[]'::jsonb),
    'visits_today', coalesce((SELECT jsonb_agg(jsonb_build_object('id', id, 'lead_name', lead_name, 'at', scheduled_at, 'status', status)
                              ORDER BY scheduled_at)
                       FROM (SELECT sv.id, sv.lead_name, sv.scheduled_at, sv.status FROM public.site_visits sv
                              WHERE sv.user_id = v_uid AND sv.cancelled_at IS NULL
                                AND (sv.scheduled_at AT TIME ZONE 'Africa/Cairo')::date = v_today
                              ORDER BY sv.scheduled_at LIMIT v_top) t), '[]'::jsonb))
  INTO v_attn;

  RETURN jsonb_build_object(
    'meta', jsonb_build_object('from', v_from, 'to', v_to, 'prev_from', v_pfrom, 'prev_to', v_pto, 'today', v_today,
                               'days', v_days, 'bucket', CASE WHEN v_from = v_to THEN 'hour' ELSE 'day' END,
                               'is_friday', extract(isodow FROM v_today) = 5, 'actions_basis', CASE WHEN v_afc THEN 'calls' ELSE 'notes' END),
    'kpis', jsonb_build_object(
      'cur', jsonb_build_object('calls', coalesce(cur.calls, 0), 'answered_calls', coalesce(cur.answered_calls, 0),
               'answered_leads', coalesce(cur.answered_leads, 0), 'total_actions', coalesce(cur.total_actions, 0),
               'meetings', coalesce(cur.meetings, 0), 'deals', coalesce(cur.deals, 0), 'leads_received', v_recv_cur, 'fu_done', v_fu_done_cur),
      'prev', jsonb_build_object('calls', coalesce(prv.calls, 0), 'answered_calls', coalesce(prv.answered_calls, 0),
               'answered_leads', coalesce(prv.answered_leads, 0), 'total_actions', coalesce(prv.total_actions, 0),
               'meetings', coalesce(prv.meetings, 0), 'deals', coalesce(prv.deals, 0), 'leads_received', v_recv_prev, 'fu_done', v_fu_done_prev),
      'now', v_now),
    'series', v_series,
    'status', v_status,
    'sources', v_sources,
    'tasks', v_tasks,
    'attention', v_attn);
END;
$f$;
REVOKE ALL ON FUNCTION public.tl_my_dashboard(date, date, int, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tl_my_dashboard(date, date, int, int) TO authenticated;
