-- One phone number = one visible lead. No lead may show for two agents.
--
-- Last BEFORE trigger on leads (name sorts after trg_zz_leads_flag_duplicate, which fills phone_normalized).
-- When a lead BECOMES visible — inserted, un-hidden from 'Duplicate Leads', un-merged, released, or its phone
-- changed — and another visible lead already has that phone, it is kept as a hidden duplicate of that lead
-- instead. This closes every path at once: owner imports (the owner exemption), "Separate" on the Duplicates
-- page, releasing a duplicate to an agent, bulk tools.
-- Rows that are already visible and keep their phone are not touched, so existing pairs stay as they are until
-- they are cleaned up on purpose.
create or replace function public.leads_one_live_per_phone()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_other uuid;
begin
  if NEW.merged_into is not null or coalesce(NEW.crm_status, '') = 'Duplicate Leads'
     or char_length(coalesce(NEW.phone_normalized, '')) < 8 then
    return NEW;
  end if;
  if TG_OP = 'UPDATE'
     and OLD.merged_into is null and coalesce(OLD.crm_status, '') <> 'Duplicate Leads'
     and OLD.phone_normalized is not distinct from NEW.phone_normalized then
    return NEW; -- was already visible with the same phone: not a new copy
  end if;

  select l.id into v_other
  from public.leads l
  where l.phone_normalized = NEW.phone_normalized
    and l.id <> NEW.id
    and l.merged_into is null
    and coalesce(l.crm_status, '') <> 'Duplicate Leads'
  order by l.created_at asc, l.id asc
  limit 1;

  if v_other is null then
    return NEW;
  end if;

  NEW.is_duplicate := true;
  NEW.duplicate_of_lead_id := v_other;
  NEW.duplicate_released_to := null;
  NEW.crm_status := 'Duplicate Leads';
  NEW.follow_up_due := null;
  if TG_OP = 'UPDATE' then
    update public.follow_ups set follow_up_status = 'Cancelled', updated_at = now()
     where lead_id = NEW.id and follow_up_status::text not in ('Completed', 'Cancelled');
  end if;
  return NEW;
end;
$function$;

drop trigger if exists trg_zzzz_leads_one_live_per_phone on public.leads;
create trigger trg_zzzz_leads_one_live_per_phone
  before insert or update of phone, crm_status, merged_into, is_duplicate, assigned_to on public.leads
  for each row execute function public.leads_one_live_per_phone();
