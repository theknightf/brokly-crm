-- Profile accuracy: "notes" = the written notes this employee really wrote (not the leaderboard figure, which for one agent
-- also counts leads created on a given day), and the basis of "Total actions" is exposed:
-- agents with actions_from_calls are counted by calls, everyone else by written notes (same rule as the leaderboard).
DO $p$
DECLARE def text;
BEGIN
  def := pg_get_functiondef('public.employee_report_stats'::regproc);
  def := replace(def,
    $a$'notes', coalesce(lb.notes, 0),$a$,
    $b$'notes', (SELECT count(*) FROM public.lead_comments lc WHERE lc.user_id = p_user AND public.is_written_comment(lc.body)
                AND lc.created_at >= s AND lc.created_at < e),
    'actions_from_calls', coalesce((SELECT up.actions_from_calls FROM public.user_profiles up WHERE up.id = p_user), false),$b$);
  IF position('actions_from_calls' in def) = 0 THEN RAISE EXCEPTION 'patch did not apply'; END IF;
  EXECUTE def;
END $p$;
