-- Follow-ups page speed. GET /api/follow-ups used to read EVERY follow-up row, then look up the leads in chunks of 100
-- one request after another (about 120 sequential round trips for the owner), then the last calls the same way. It now asks
-- the database ONE question. Same rules as before:
--  * an open follow-up is "live" only while its lead still carries that follow-up date and is not in a terminal stage,
--  * the responsible agent is the lead's CURRENT owner,
-- plus: only the most recent completed ones are returned (history), cancelled ones are not, and notes are cut to 300 chars.
CREATE OR REPLACE FUNCTION public.follow_ups_feed(p_is_admin boolean, p_owner_ids uuid[], p_done_limit int DEFAULT 400)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public'
AS $f$
  WITH scoped AS (
    SELECT f.*, l.id AS l_id, l.name AS l_name, l.phone AS l_phone, l.crm_status AS l_status, l.assigned_to AS l_owner,
           l.follow_up_due AS l_due, l.budget_max AS l_budget, l.last_action_at AS l_last_action
    FROM public.follow_ups f
    LEFT JOIN public.leads l ON l.id = f.lead_id
    WHERE p_is_admin OR f.created_by = ANY (p_owner_ids) OR l.assigned_to = ANY (p_owner_ids) OR l.created_by = ANY (p_owner_ids)
  ),
  open_rows AS (
    SELECT * FROM scoped s
    WHERE s.follow_up_status::text NOT IN ('Completed', 'Cancelled')
      AND (s.lead_id IS NULL
           OR (s.l_id IS NOT NULL AND s.l_due IS NOT NULL AND s.l_due = s.due_date
               AND lower(coalesce(s.l_status, '')) NOT IN ('done deal','not interested','cancellation','duplicate leads',
                                                            'wrong number','closed number','low budget')))
  ),
  done_rows AS (
    SELECT * FROM scoped s
    WHERE s.follow_up_status::text = 'Completed'
    ORDER BY s.completed_at DESC NULLS LAST
    LIMIT p_done_limit
  ),
  picked AS (SELECT * FROM open_rows UNION ALL SELECT * FROM done_rows)
  SELECT coalesce(jsonb_agg(row ORDER BY (row->>'dueDate'), (row->>'dueTime')), '[]'::jsonb)
  FROM (
    SELECT jsonb_build_object(
      'id', p.id, 'title', p.title, 'contactName', p.contact_name, 'contactType', p.contact_type,
      'contactPhone', p.contact_phone, 'contactEmail', p.contact_email, 'type', p.follow_up_type,
      'status', p.follow_up_status, 'priority', p.priority, 'dueDate', p.due_date, 'dueTime', p.due_time,
      'agent', coalesce(nullif(up.full_name, ''), p.agent, ''),
      'agentInitials', CASE WHEN nullif(up.full_name, '') IS NOT NULL
                            THEN upper(left((SELECT string_agg(left(w, 1), '') FROM regexp_split_to_table(up.full_name, ' ') w), 2))
                            ELSE coalesce(p.agent_initials, '') END,
      'notes', left(coalesce(p.notes, ''), 300), 'propertyInterest', p.property_interest,
      'relationshipStatus', p.relationship_status, 'completedAt', p.completed_at,
      'createdAt', to_char(p.created_at, 'YYYY-MM-DD'), 'leadId', coalesce(p.lead_id::text, ''),
      'leadStatus', coalesce(p.l_status, ''), 'leadPhone', coalesce(nullif(p.l_phone, ''), p.contact_phone, ''),
      'budgetMax', CASE WHEN coalesce(p.l_budget, 0) > 0 THEN p.l_budget ELSE NULL END,
      'lastActionAt', p.l_last_action, 'lastCallAt', lc.created_at, 'lastCallOutcome', coalesce(lc.outcome, '')
    ) AS row
    FROM picked p
    LEFT JOIN public.user_profiles up ON up.id = p.l_owner
    LEFT JOIN LATERAL (
      SELECT c.created_at, c.outcome FROM public.call_logs c
      WHERE p.l_id IS NOT NULL AND lower(c.channel) = 'call' AND c.lead_id = p.l_id
      ORDER BY c.created_at DESC LIMIT 1
    ) lc ON true
  ) q;
$f$;
REVOKE ALL ON FUNCTION public.follow_ups_feed(boolean, uuid[], int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.follow_ups_feed(boolean, uuid[], int) TO service_role;
