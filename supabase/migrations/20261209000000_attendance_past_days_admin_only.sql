-- Attendance: only admins/owners may add or change a PAST day. An employee can still check in / out for
-- today (Cairo), which is all the app's self check-in does (it always writes today's Cairo date).
--
-- Before, "users_insert_own_attendance" and "users_update_own_attendance" allowed an employee to write
-- their own row for ANY date straight through the API, so past days were editable by the employee, not
-- just by admins. The admin policy (admins_manage_attendance) and the office-girl policy are unchanged.

create or replace function public.cairo_today()
returns date
language sql
stable
as $$ select (now() at time zone 'Africa/Cairo')::date $$;

drop policy if exists "users_insert_own_attendance" on public.attendance;
create policy "users_insert_own_attendance"
  on public.attendance for insert to authenticated
  with check (user_id = auth.uid() and attendance_date = public.cairo_today());

drop policy if exists "users_update_own_attendance" on public.attendance;
create policy "users_update_own_attendance"
  on public.attendance for update to authenticated
  using (user_id = auth.uid() and attendance_date = public.cairo_today())
  with check (user_id = auth.uid() and attendance_date = public.cairo_today());
