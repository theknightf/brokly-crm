-- "Action" filter fix. leads.last_action_at is touched by ANYTHING (imports, reassignment, bulk moves, stage fixes),
-- so "No action today" / "Action today" were wrong (1,800+ leads looked touched in 3 days vs ~550 real actions).
-- last_real_action_at only moves on a REAL action: a call, a written note, a stage change or a meeting
-- (a row in user_actions). Backfilled from user_actions, call_logs and lead_comments.
ALTER TABLE public.leads ADD COLUMN IF NOT EXISTS last_real_action_at timestamptz;

UPDATE public.leads l SET last_real_action_at = x.t
FROM (
  SELECT lead_id, max(t) t FROM (
    SELECT a.lead_id, a.created_at t FROM public.user_actions a WHERE a.lead_id IS NOT NULL
    UNION ALL SELECT c.lead_id, c.created_at FROM public.lead_comments c
    UNION ALL SELECT coalesce(k.lead_id, CASE WHEN k.entity_id ~* '^[0-9a-f-]{36}$' THEN k.entity_id::uuid END), k.created_at FROM public.call_logs k
  ) u WHERE lead_id IS NOT NULL GROUP BY lead_id
) x
WHERE l.id = x.lead_id;

CREATE INDEX IF NOT EXISTS leads_last_real_action_at_idx ON public.leads (last_real_action_at);

CREATE OR REPLACE FUNCTION public.leads_touch_real_action()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $f$
BEGIN
  IF NEW.lead_id IS NOT NULL THEN
    UPDATE public.leads SET last_real_action_at = greatest(coalesce(last_real_action_at, NEW.created_at), NEW.created_at)
    WHERE id = NEW.lead_id AND (last_real_action_at IS NULL OR last_real_action_at < NEW.created_at);
  END IF;
  RETURN NEW;
END;
$f$;

DROP TRIGGER IF EXISTS trg_user_actions_touch_lead ON public.user_actions;
CREATE TRIGGER trg_user_actions_touch_lead AFTER INSERT ON public.user_actions
  FOR EACH ROW EXECUTE FUNCTION public.leads_touch_real_action();

-- The new column is bookkeeping, not an edit: keep it out of the "Lead Updated" activity log.
DO $p$
DECLARE def text;
BEGIN
  def := replace(pg_get_functiondef('public.log_lead_change'::regproc),
                 '''updated_at'',''last_contact'']', '''updated_at'',''last_contact'',''last_real_action_at'']');
  IF position('last_real_action_at' in def) = 0 THEN RAISE EXCEPTION 'log_lead_change patch did not apply'; END IF;
  EXECUTE def;
END $p$;
