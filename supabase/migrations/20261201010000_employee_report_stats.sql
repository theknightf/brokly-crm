-- Accurate numbers for the employee (sales) profile. The report API used to count rows it had fetched with a LIMIT of 500
-- (calls, leads, follow-ups) and "actions" = every user_actions row, so busy agents showed capped / inflated numbers that
-- did not match the leaderboard. This computes everything in SQL for the exact period (Cairo days):
--  * actions / notes / status updates / meetings come from period_leaderboard() (same source as the website leaderboard),
--  * calls, WhatsApp, e-mails, call time from call_logs, leads assigned now, leads created in the period, overdue leads,
--    follow-ups of the leads he owns.
CREATE OR REPLACE FUNCTION public.employee_report_stats(p_user uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public'
AS $f$
DECLARE
  s timestamptz := (p_from::timestamp AT TIME ZONE 'Africa/Cairo');
  e timestamptz := ((p_to + 1)::timestamp AT TIME ZONE 'Africa/Cairo');
  v_today date := (now() AT TIME ZONE 'Africa/Cairo')::date;
  lb record;
  terminal text[] := ARRAY['Done Deal','Not Interested','Cancellation','Duplicate Leads','No Answer At All','Wrong Number',
                           'Closed Number','Low Budget','Data Rotation','Won','Lost'];
BEGIN
  IF NOT public.is_admin_or_owner_v2() THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO lb FROM public.period_leaderboard(p_from, p_to) WHERE user_id = p_user;
  RETURN jsonb_build_object(
    'actions', coalesce(lb.total_actions, 0),
    'notes', coalesce(lb.notes, 0),
    'status_updates', coalesce(lb.status_updates, 0),
    'answered_calls', coalesce(lb.answered_calls, 0),
    'calls', (SELECT count(*) FROM public.call_logs c WHERE c.user_id = p_user AND lower(c.channel) IN ('call', 'video call')
                AND c.created_at >= s AND c.created_at < e),
    'whatsapp', (SELECT count(*) FROM public.call_logs c WHERE c.user_id = p_user AND lower(c.channel) = 'whatsapp'
                AND c.created_at >= s AND c.created_at < e),
    'emails', (SELECT count(*) FROM public.call_logs c WHERE c.user_id = p_user AND lower(c.channel) = 'email'
                AND c.created_at >= s AND c.created_at < e),
    'contact_messages', (SELECT count(*) FROM public.call_logs c WHERE c.user_id = p_user AND c.created_at >= s AND c.created_at < e),
    'call_seconds', (SELECT coalesce(sum(c.duration_seconds), 0) FROM public.call_logs c WHERE c.user_id = p_user
                AND c.created_at >= s AND c.created_at < e),
    'leads_assigned', (SELECT count(*) FROM public.leads l WHERE l.assigned_to = p_user
                AND coalesce(l.is_duplicate, false) = false AND l.merged_into IS NULL),
    'leads_created', (SELECT count(*) FROM public.leads l WHERE l.created_by = p_user AND l.created_at >= s AND l.created_at < e),
    'overdue_leads', (SELECT count(*) FROM public.leads l WHERE l.assigned_to = p_user AND coalesce(l.is_duplicate, false) = false
                AND l.merged_into IS NULL AND l.follow_up_due < v_today AND coalesce(l.crm_status, '') <> ALL (terminal)),
    'followups', (SELECT count(*) FROM public.follow_ups f JOIN public.leads l ON l.id = f.lead_id
                WHERE l.assigned_to = p_user AND f.follow_up_status::text <> 'Cancelled' AND f.due_date BETWEEN p_from AND p_to),
    'followups_completed', (SELECT count(*) FROM public.follow_ups f JOIN public.leads l ON l.id = f.lead_id
                WHERE l.assigned_to = p_user AND f.follow_up_status::text = 'Completed' AND f.due_date BETWEEN p_from AND p_to),
    'followups_overdue', (SELECT count(*) FROM public.follow_ups f JOIN public.leads l ON l.id = f.lead_id
                WHERE l.assigned_to = p_user AND f.follow_up_status::text IN ('Pending', 'In Progress', 'Overdue')
                AND f.due_date < v_today AND coalesce(l.is_duplicate, false) = false)
  );
END;
$f$;
REVOKE ALL ON FUNCTION public.employee_report_stats(uuid, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.employee_report_stats(uuid, date, date) TO authenticated;
