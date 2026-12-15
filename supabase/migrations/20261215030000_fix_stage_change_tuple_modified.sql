-- Fix: changing a lead's stage failed with
--   "tuple to be updated was already modified by an operation triggered by the current command"
-- whenever the lead's follow-up date was today or earlier (every fresh / late lead).
--
-- Chain: UPDATE leads (stage) → BEFORE trigger clear_due_follow_up_on_stage_change → close_follow_up_for_lead()
--        → UPDATE follow_ups → AFTER trigger touch_lead_action_on_followup → UPDATE leads (the same row, mid-update)
--        → Postgres aborts the original stage change.
-- When the follow-up change comes from a trigger (the lead itself is being updated), the lead's own trigger
-- (touch_lead_action_on_lead_update) already stamps last_action_at, so the follow-up trigger must not touch the
-- lead again. Direct follow-up edits (trigger depth 1) still stamp the lead as before.
create or replace function public.touch_lead_action_on_followup()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if NEW.lead_id is not null and pg_trigger_depth() = 1 then
    update public.leads
       set last_action_at = now(),
           last_action_by = coalesce(NEW.created_by, last_action_by),
           last_activity_at = now()
     where id = NEW.lead_id;
  end if;
  return NEW;
exception when others then
  return NEW;
end;
$$;
