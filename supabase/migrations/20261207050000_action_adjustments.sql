-- Manual, visible action adjustments. When a manager credits actions that the system could not record (e.g. calls and
-- notes lost to a bug), the extra actions live here — who, which day, how many, why, by whom — instead of fake notes.
-- period_leaderboard (and every report built on it: daily_leaderboard, team_overview, employee report, TL dashboard,
-- sales performance) adds them to total_actions for that day.
create table if not exists public.action_adjustments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.user_profiles (id) on delete cascade,
  day date not null,
  extra_actions integer not null,
  reason text not null,
  created_by uuid references public.user_profiles (id),
  created_at timestamptz not null default now()
);
create index if not exists idx_action_adjustments_day on public.action_adjustments (day, user_id);
alter table public.action_adjustments enable row level security;
revoke all on public.action_adjustments from anon, authenticated;

-- Patch period_leaderboard in place (keeps every other rule exactly as it is).
do $mig$
declare
  d text := pg_get_functiondef('public.period_leaderboard(date,date)'::regprocedure);
  n text;
begin
  if d like '%action_adjustments%' then
    return; -- already applied
  end if;
  n := replace(d, 'SELECT (f::timestamp AT TIME ZONE ''Africa/Cairo'') AS s,',
                  'SELECT f, t, (f::timestamp AT TIME ZONE ''Africa/Cairo'') AS s,');
  if n = d then raise exception 'period_leaderboard patch: win CTE not found'; end if;
  d := n;
  n := replace(d, '  rows_ AS (',
    '  adj AS (' || chr(10) ||
    '    SELECT a.user_id, sum(a.extra_actions)::int AS n' || chr(10) ||
    '    FROM public.action_adjustments a, win' || chr(10) ||
    '    WHERE a.day >= win.f AND a.day <= win.t' || chr(10) ||
    '    GROUP BY a.user_id' || chr(10) ||
    '  ),' || chr(10) ||
    '  rows_ AS (');
  if n = d then raise exception 'period_leaderboard patch: rows_ CTE not found'; end if;
  d := n;
  n := replace(d, '    LEFT JOIN acted ac ON ac.user_id = u.id',
                  '    LEFT JOIN acted ac ON ac.user_id = u.id' || chr(10) || '    LEFT JOIN adj aj ON aj.user_id = u.id');
  if n = d then raise exception 'period_leaderboard patch: acted join not found'; end if;
  d := n;
  n := replace(d, '           coalesce(ac.n, 0) AS leads_acted' || chr(10),
                  '           coalesce(ac.n, 0) AS leads_acted,' || chr(10) || '           coalesce(aj.n, 0) AS adj_actions' || chr(10));
  if n = d then raise exception 'period_leaderboard patch: leads_acted column not found'; end if;
  d := n;
  n := replace(d, 'CASE WHEN r.actions_from_calls THEN r.calls ELSE r.notes END AS total_actions',
                  '(CASE WHEN r.actions_from_calls THEN r.calls ELSE r.notes END) + r.adj_actions AS total_actions');
  if n = d then raise exception 'period_leaderboard patch: total_actions not found'; end if;
  execute n;
end
$mig$;
