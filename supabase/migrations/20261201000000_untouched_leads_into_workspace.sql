-- Workspace rule: a lead nobody has acted on (no call, note, stage change or meeting) is due TODAY. If a day passes
-- without an action it simply becomes LATE (due_date < today), because Workspace reads follow_ups.due_date.
-- * New / newly assigned untouched leads get follow_up_due = today (the existing sync trigger creates the follow-up).
-- * A real action (a user_actions row) completes that auto follow-up and clears leads.follow_up_due.
-- * Existing untouched leads are backfilled once (quietly: no triggers, no activity log, no counted actions).
-- Leads in a "terminal" stage (Not Interested, Closed Number, ...) are skipped, same list the sync trigger uses.

CREATE TABLE IF NOT EXISTS public.auto_followup_leads (
  lead_id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.auto_followup_leads ENABLE ROW LEVEL SECURITY;  -- no policies: internal bookkeeping, not exposed

CREATE OR REPLACE FUNCTION public.leads_new_lead_due()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $f$
BEGIN
  IF NEW.follow_up_due IS NULL AND NEW.assigned_to IS NOT NULL AND NEW.last_real_action_at IS NULL
     AND coalesce(NEW.is_duplicate, false) = false AND NEW.merged_into IS NULL
     AND coalesce(NEW.crm_status, '') <> ALL (ARRAY['Done Deal','Not Interested','Cancellation','Duplicate Leads','No Answer At All',
                                                    'Wrong Number','Closed Number','Low Budget','Data Rotation','Won','Lost']) THEN
    NEW.follow_up_due := (now() AT TIME ZONE 'Africa/Cairo')::date;
    INSERT INTO public.auto_followup_leads(lead_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END;
$f$;

DROP TRIGGER IF EXISTS trg_zzz_leads_new_lead_due ON public.leads;
CREATE TRIGGER trg_zzz_leads_new_lead_due BEFORE INSERT OR UPDATE OF assigned_to ON public.leads
  FOR EACH ROW EXECUTE FUNCTION public.leads_new_lead_due();

CREATE OR REPLACE FUNCTION public.user_actions_close_auto_followup()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $f$
DECLARE v_today date := (now() AT TIME ZONE 'Africa/Cairo')::date;
BEGIN
  IF NEW.lead_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.auto_followup_leads WHERE lead_id = NEW.lead_id) THEN
    UPDATE public.follow_ups SET follow_up_status = 'Completed', completed_at = now(), updated_at = now()
     WHERE lead_id = NEW.lead_id AND follow_up_status = 'Pending' AND due_date <= v_today;
    -- clear the lead's own date too, otherwise a later stage change would revive the follow-up
    -- (the sync trigger does nothing when the date is NULL)
    UPDATE public.leads SET follow_up_due = NULL WHERE id = NEW.lead_id AND follow_up_due <= v_today;
    DELETE FROM public.auto_followup_leads WHERE lead_id = NEW.lead_id;
  END IF;
  RETURN NEW;
END;
$f$;

DROP TRIGGER IF EXISTS trg_user_actions_close_auto_followup ON public.user_actions;
CREATE TRIGGER trg_user_actions_close_auto_followup AFTER INSERT ON public.user_actions
  FOR EACH ROW EXECUTE FUNCTION public.user_actions_close_auto_followup();

-- ===== one-time backfill of the leads that are untouched right now =====
SET LOCAL session_replication_role = replica;

CREATE TEMP TABLE _untouched ON COMMIT DROP AS
SELECT l.id FROM public.leads l
WHERE l.assigned_to IS NOT NULL AND coalesce(l.is_duplicate, false) = false AND l.merged_into IS NULL
  AND l.last_real_action_at IS NULL AND l.follow_up_due IS NULL
  AND NOT EXISTS (SELECT 1 FROM public.lead_comments c WHERE c.lead_id = l.id)
  AND NOT EXISTS (SELECT 1 FROM public.call_logs k WHERE k.entity_id = l.id::text OR k.lead_id = l.id)
  AND NOT EXISTS (SELECT 1 FROM public.user_actions a WHERE a.lead_id = l.id)
  AND NOT EXISTS (SELECT 1 FROM public.follow_ups f WHERE f.lead_id = l.id AND f.follow_up_status = 'Pending')
  AND coalesce(l.crm_status, '') <> ALL (ARRAY['Done Deal','Not Interested','Cancellation','Duplicate Leads','No Answer At All',
                                              'Wrong Number','Closed Number','Low Budget','Data Rotation','Won','Lost']);

UPDATE public.leads SET follow_up_due = (now() AT TIME ZONE 'Africa/Cairo')::date
WHERE id IN (SELECT id FROM _untouched);

INSERT INTO public.follow_ups (lead_id, title, contact_name, contact_type, contact_phone, contact_email, follow_up_type,
  follow_up_status, priority, due_date, due_time, agent, agent_initials, notes, property_interest, relationship_status,
  created_by, created_at, updated_at)
SELECT l.id, 'Follow up: ' || l.name, coalesce(l.name, ''), 'Lead', coalesce(l.phone, ''), coalesce(l.email, ''), 'Call',
  'Pending', 'Medium', (now() AT TIME ZONE 'Africa/Cairo')::date, '09:00', coalesce(l.agent, ''), coalesce(l.agent_initials, ''),
  coalesce(l.notes, ''), coalesce(l.property_type, ''), 'New', coalesce(l.assigned_to, l.created_by), coalesce(l.created_at, now()), now()
FROM public.leads l JOIN _untouched u ON u.id = l.id
ON CONFLICT (lead_id) DO UPDATE SET follow_up_status = 'Pending', due_date = excluded.due_date, updated_at = now()
  WHERE public.follow_ups.follow_up_status IN ('Completed', 'Cancelled');

INSERT INTO public.auto_followup_leads(lead_id) SELECT id FROM _untouched ON CONFLICT DO NOTHING;
