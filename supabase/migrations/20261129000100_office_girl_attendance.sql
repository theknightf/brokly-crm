-- office_girl may read and write ATTENDANCE rows (to log the team's check-in / check-out). She gets no other
-- table access beyond what any signed-in user already has, and stays out of the sales leaderboard.
CREATE OR REPLACE FUNCTION public.is_office_girl()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public'
AS $f$
  SELECT EXISTS (SELECT 1 FROM public.user_profiles
                 WHERE id = auth.uid() AND is_active = true AND lower(role::text) = 'office_girl');
$f$;
REVOKE ALL ON FUNCTION public.is_office_girl() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_office_girl() TO authenticated;

DROP POLICY IF EXISTS office_girl_manage_attendance ON public.attendance;
CREATE POLICY office_girl_manage_attendance ON public.attendance
  FOR ALL TO authenticated
  USING ((SELECT public.is_office_girl()))
  WITH CHECK ((SELECT public.is_office_girl()));

-- Leaderboard: she is office staff, not a salesperson.
DO $p$
DECLARE def text;
BEGIN
  def := replace(pg_get_functiondef('public.period_leaderboard'::regproc),
                 'u.role::text <> ''owner''', 'u.role::text NOT IN (''owner'', ''office_girl'')');
  IF position('office_girl' in def) = 0 THEN RAISE EXCEPTION 'leaderboard patch did not apply'; END IF;
  EXECUTE def;
END $p$;
