-- One lead = one agent. Turns off multi-assign (up to 2 agents per lead), which is how one lead showed for two agents.
--
-- 1. lead_assignees holds at most one row per lead (unique index: nothing can bypass it).
-- 2. Reassigning a lead REPLACES its agent. The old sync trigger only added the new agent next to the old one.
-- 3. set_lead_assignees / bulk_set_lead_assignees accept one agent only.
--
-- The single row is changed in place (UPDATE user_id), never deleted + re-inserted: sync_lead_assignees_to_lead
-- (AFTER trigger on lead_assignees) copies the oldest remaining assignee back to leads.assigned_to, so a delete
-- would briefly un-assign the lead and fire every assignment trigger twice.

create or replace function public.set_single_lead_assignee(p_lead_id uuid, p_user_id uuid, p_assigned_by uuid default auth.uid())
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if p_user_id is null then
    delete from public.lead_assignees where lead_id = p_lead_id;
    return;
  end if;
  update public.lead_assignees
     set user_id = p_user_id, assigned_by = coalesce(p_assigned_by, assigned_by), assigned_at = now()
   where lead_id = p_lead_id and user_id is distinct from p_user_id;
  if not found and not exists (select 1 from public.lead_assignees where lead_id = p_lead_id) then
    insert into public.lead_assignees (lead_id, user_id, assigned_by)
    values (p_lead_id, p_user_id, p_assigned_by)
    on conflict do nothing;
  end if;
end;
$function$;
revoke all on function public.set_single_lead_assignee(uuid, uuid, uuid) from public, anon, authenticated;

-- 2. leads.assigned_to is the single source of truth; lead_assignees mirrors it.
create or replace function public.sync_lead_assigned_to_to_assignees()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if TG_OP = 'UPDATE' and OLD.assigned_to is not distinct from NEW.assigned_to then
    return NEW;
  end if;
  perform public.set_single_lead_assignee(NEW.id, NEW.assigned_to, auth.uid());
  return NEW;
end;
$function$;

-- Inserting a second agent for a lead is refused with a clear message (the unique index below is the hard stop).
create or replace function public.check_max_lead_assignees()
returns trigger
language plpgsql
as $function$
begin
  if exists (select 1 from public.lead_assignees
             where lead_id = NEW.lead_id and (TG_OP = 'INSERT' or id <> NEW.id)) then
    raise exception 'A lead can have only one agent' using errcode = 'check_violation';
  end if;
  return NEW;
end;
$function$;

-- 3. One agent only.
create or replace function public.set_lead_assignees(p_lead_id uuid, p_user_ids uuid[], p_assigned_by uuid default auth.uid())
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if not public.is_admin_or_owner_v2() then
    raise exception 'Only admins can manage lead assignees' using errcode = 'insufficient_privilege';
  end if;
  if coalesce(array_length(p_user_ids, 1), 0) > 1 then
    raise exception 'A lead can have only one agent' using errcode = 'check_violation';
  end if;

  if coalesce(array_length(p_user_ids, 1), 0) = 0 then
    perform public.set_single_lead_assignee(p_lead_id, null, p_assigned_by);
    update public.leads set assigned_to = null, agent = null, agent_initials = null where id = p_lead_id;
  else
    update public.leads set assigned_to = p_user_ids[1] where id = p_lead_id; -- sync trigger swaps the agent
    perform public.set_single_lead_assignee(p_lead_id, p_user_ids[1], p_assigned_by); -- same agent: make sure the row matches
  end if;

  return jsonb_build_object('success', true, 'lead_id', p_lead_id, 'assignees', p_user_ids);
end;
$function$;

create or replace function public.bulk_set_lead_assignees(p_lead_ids uuid[], p_user_ids uuid[], p_assigned_by uuid default auth.uid())
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_lead_id uuid;
begin
  if not public.is_admin_or_owner_v2() then
    raise exception 'Only admins can manage lead assignees' using errcode = 'insufficient_privilege';
  end if;
  if coalesce(array_length(p_user_ids, 1), 0) > 1 then
    raise exception 'A lead can have only one agent' using errcode = 'check_violation';
  end if;
  foreach v_lead_id in array p_lead_ids loop
    perform public.set_lead_assignees(v_lead_id, p_user_ids, p_assigned_by);
  end loop;
  return jsonb_build_object('success', true, 'count', array_length(p_lead_ids, 1));
end;
$function$;

-- 1. Hard stop (no lead has more than one row today).
create unique index if not exists lead_assignees_one_per_lead on public.lead_assignees (lead_id);
