-- Run under an authenticated session with the three RPCs installed on staging.
-- Only aggregate results. A zero difference means counts agree for this viewer.
begin read only;
with viewer as (select * from public.user_profiles where id=auth.uid() and is_active),
members as (select id from viewer union select m.user_id from viewer v
  join public.teams t on t.leader_id=v.id join public.team_memberships m on m.team_id=t.id where v.role='team_leader'),
clock as (select (now() at time zone 'Africa/Cairo')::date today),
raw as (
 select l.assigned_to actor,l.follow_up_due due,l.last_real_action_at touched,
  case when l.last_real_action_at is null or l.last_real_action_at<l.assigned_at
       then coalesce((l.assigned_at at time zone 'Africa/Cairo')::date,today) end untouched
 from public.leads l cross join clock where l.assigned_to is not null
 and l.merged_into is null and not coalesce(l.is_duplicate,false)
 and coalesce(l.crm_status,'') not in ('Done Deal','Not Interested','Cancellation','Duplicate Leads','No Answer At All','Wrong Number','Closed Number','Low Budget','Data Rotation','Won','Lost')
 union all
 select f.created_by,f.due_date,l.last_real_action_at,null from public.follow_ups f
 left join public.leads l on l.id=f.lead_id
 where f.follow_up_status not in ('Completed','Cancelled') and (f.lead_id is null or
 (l.id is not null and l.assigned_to is null and l.follow_up_due=f.due_date and l.merged_into is null
 and not coalesce(l.is_duplicate,false) and coalesce(l.crm_status,'') not in
 ('Done Deal','Not Interested','Cancellation','Duplicate Leads','No Answer At All','Wrong Number','Closed Number','Low Budget','Data Rotation','Won','Lost')))
), buckets as (
 select actor,case when untouched<today then 'overdue' when untouched>=today then 'today'
 when due=today then 'today' when due>today then 'upcoming'
 when due<today and (touched is null or (touched at time zone 'Africa/Cairo')::date<due) then 'overdue' end k
 from raw cross join clock
 union all
 select coalesce(l.assigned_to,f.created_by),'done' from public.follow_ups f left join public.leads l on l.id=f.lead_id
 where f.follow_up_status='Completed' and (f.lead_id is null or l.id is not null)
), eligible as (
 select k from buckets cross join viewer v where k is not null and
 (v.role in ('owner','admin','limited_admin') or actor in (select id from members))
), expected as (
 select jsonb_build_object('overdue',count(*) filter(where k='overdue'),'today',count(*) filter(where k='today'),
 'upcoming',count(*) filter(where k='upcoming'),'done',count(*) filter(where k='done'),
 'open',count(*) filter(where k<>'done'),'total',count(*)) n from eligible
), result as materialized (select public.follow_up_page('{"tab":"open","limit":5}'::jsonb) m)
select now() sampled_at,n expected,m->'counts' actual,n=m->'counts' matches,
 jsonb_array_length(m->'followUps') page_rows from expected,result;
with bins as (select public.report_activity_hours('2026-12-01','2026-12-29') hours),
s(user_id,n) as (select * from public.report_status_counts('2026-12-01','2026-12-29'))
select (select sum((r->>'n')::int) from bins b,lateral jsonb_array_elements(b.hours) r) activity,
(select sum(n) from s) statuses,
(select count(*) from public.activity_log where user_id is not null and (created_at at time zone 'Africa/Cairo')::date between '2026-12-01' and '2026-12-29') expected_a,
(select count(*) from public.user_actions where action_type='STATUS_CHANGE' and user_id is not null and (created_at at time zone 'Africa/Cairo')::date between '2026-12-01' and '2026-12-29') expected_s;
select channel,count(*) entries,count(distinct id) distinct_events from public.call_logs group by channel;
select count(*) leads,count(*) filter(where crm_status='Done Deal') deals,
count(*) filter(where lead_status::text='Won') old_won,
count(*) filter(where crm_status='Done Deal' and coalesce(nullif(final_price,0),total_price,0)=0) no_price from public.leads;
rollback;
