-- Sales Performance: admins see every sales person, like owners. Limited admins stay scoped.
create or replace function public.sales_perf_visible(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  select exists (
           select 1 from public.user_profiles me
           where me.id = auth.uid()
             and coalesce(me.is_active, true)
             and lower(trim(me.role::text)) in ('owner', 'owner_admin', 'owneradmin', 'admin')
         )
      or p_user = auth.uid()
      or public.is_leader_of_assignee(p_user)
      or public.is_admin_of_user(p_user);
$function$;
