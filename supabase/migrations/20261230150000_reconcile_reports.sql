-- Page and totals share a single MVCC snapshot. No service key or caller-supplied admin flag.
create or replace function public.follow_up_page(p jsonb default '{}'::jsonb)
returns jsonb language sql stable security invoker set search_path = '' as $page$
with viewer as materialized (
  select id,role::text as role from public.user_profiles
  where id=(select auth.uid()) and is_active and role::text in
    ('owner','admin','limited_admin','team_leader','agent','broker','senior_agent','telecaller')
), scope as materialized (
  select id from viewer
  union select m.user_id from viewer u join public.teams t on t.leader_id=u.id
    join public.team_memberships m on m.team_id=t.id where u.role='team_leader'
), source as (
  select id,lead_id,bucket,is_virtual,agent_id from public.v_open_follow_ups
  union all
  select f.id,f.lead_id,'done',false,coalesce(l.assigned_to,f.created_by)
  from public.follow_ups f left join public.leads l on l.id=f.lead_id
  where f.follow_up_status='Completed'
), facts as materialized (
  select k.*, coalesce(nullif(up.full_name,''),f.agent,'') agent, coalesce(l.crm_status,'') stage,
    coalesce(f.priority::text,'Medium') priority, coalesce(f.follow_up_type::text,'Call') kind,
    coalesce(f.due_date,l.follow_up_due, (l.assigned_at at time zone 'Africa/Cairo')::date) due,
    f.due_time, f.completed_at,
    case when nullif(trim(p->>'q'),'') is not null then lower(concat_ws(chr(10),
      coalesce(f.contact_name,l.name),coalesce(f.contact_phone,l.phone),l.phone,
      coalesce(f.title,'Follow up: '||l.name),f.property_interest,coalesce(nullif(up.full_name,''),f.agent),
      l.crm_status,left(f.notes,300))) end search_text
  from source k cross join viewer u
  left join public.follow_ups f on not k.is_virtual and f.id=k.id
  left join public.leads l on l.id=k.lead_id
  left join public.user_profiles up on up.id=k.agent_id
  where (u.role in ('owner','admin','limited_admin') or k.agent_id in (select id from scope))
    and (k.lead_id is null or l.id is not null)
    and (k.is_virtual or f.id is not null)
), eligible as materialized (
  select * from facts
  where (nullif(trim(p->>'q'),'') is null or strpos(search_text,lower(trim(p->>'q')))>0)
    and (nullif(p->>'agent','') is null or agent_id::text=p->>'agent' or agent=p->>'agent')
    and (nullif(p->>'team','') is null or agent_id in (select user_id from public.team_memberships where team_id::text=p->>'team'))
    and (nullif(p->>'stage','') is null or stage=any(string_to_array(p->>'stage',',')))
    and (nullif(p->>'type','') is null or kind=p->>'type')
    and (nullif(p->>'priority','') is null or priority=p->>'priority')
    and (nullif(p->>'from','') is null or due>=nullif(p->>'from','')::date)
    and (nullif(p->>'to','') is null or due<=nullif(p->>'to','')::date)
), totals as (
  select jsonb_build_object('overdue',count(*) filter(where bucket='late'),
    'today',count(*) filter(where bucket='today'),'upcoming',count(*) filter(where bucket='upcoming'),
    'open',count(*) filter(where bucket<>'done'),'done',count(*) filter(where bucket='done'),
    'total',count(*)) counts from eligible
), picked as (
  select *,row_number() over w ord from eligible
  where case p->>'tab' when 'open' then bucket<>'done' when 'overdue' then bucket='late' else bucket=p->>'tab' end
  window w as (order by case when bucket='done' then completed_at end desc nulls last,
    case when p->>'sort'='priority' then case priority when 'High' then 1 when 'Medium' then 2 else 3 end end,
    case when p->>'sort'='due-desc' then due end desc nulls last,
    case when p->>'sort'='due-desc' then due_time end desc nulls last,
    due nulls last,due_time nulls last,id)
  order by ord limit least(1000,greatest(0,coalesce((p->>'limit')::int,500))) offset greatest(0,(p->>'offset')::int)
), last_calls as (
  select distinct on (ids.link) ids.link,c.created_at,c.outcome
  from (select distinct lead_id::text link from picked where lead_id is not null) ids
  join public.call_logs c on coalesce(c.lead_id::text,case when c.entity_type='lead' then c.entity_id end)=ids.link
  where c.channel='Call' order by ids.link,c.created_at desc,c.id desc
), details as (
  select k.ord,jsonb_build_object(
    'id',k.id,'leadId',coalesce(k.lead_id::text,''),'virtual',k.is_virtual,'bucket',nullif(k.bucket,'done'),
    'late',k.bucket='late','agentId',k.agent_id,'agent',k.agent,
    'agentInitials',coalesce(nullif(upper(left(k.agent,1)||left(split_part(k.agent,' ',2),1)),''),f.agent_initials,''),
    'title',coalesce(f.title,'Follow up: '||coalesce(l.name,'')),'contactName',coalesce(f.contact_name,l.name,''),
    'contactType',coalesce(f.contact_type::text,'Lead'),'contactPhone',coalesce(f.contact_phone,l.phone,''),
    'contactEmail',coalesce(f.contact_email,l.email,''),'type',k.kind,'priority',k.priority,
    'status',coalesce(f.follow_up_status::text,'Pending'),'dueDate',k.due,'dueTime',k.due_time,
    'notes',left(coalesce(f.notes,''),300),'propertyInterest',coalesce(f.property_interest,''),
    'relationshipStatus',coalesce(f.relationship_status::text,'New'),'completedAt',k.completed_at,
    'createdAt',(coalesce(f.created_at,l.assigned_at,l.created_at) at time zone 'Africa/Cairo')::date,
    'leadStatus',k.stage,'leadPhone',coalesce(nullif(l.phone,''),f.contact_phone,''),
    'budgetMax',nullif(l.budget_max,0),'lastActionAt',l.last_action_at,'assignedAt',l.assigned_at,
    'lastCallAt',lc.created_at,'lastCallOutcome',lc.outcome,
    'noAction',l.assigned_to is not null and (l.last_real_action_at is null or l.last_real_action_at<l.assigned_at)
  ) item from picked k
  left join public.follow_ups f on not k.is_virtual and f.id=k.id
  left join public.leads l on l.id=k.lead_id
  left join last_calls lc on lc.link=k.lead_id::text
)
select jsonb_build_object('counts',counts,'followUps',coalesce((select jsonb_agg(item order by ord) from details),'[]'::jsonb),
  'agents',(select jsonb_agg(jsonb_build_object('id',agent_id,'name',agent) order by agent,agent_id)
    from (select agent_id,max(agent) agent from facts where agent<>'' group by agent_id) u),
  'stages',(select jsonb_agg(distinct stage order by stage) from facts where stage<>''))
from totals
$page$;
revoke all on function public.follow_up_page(jsonb) from public,anon;
grant execute on function public.follow_up_page(jsonb) to authenticated;

-- Compact result for hourly charts. A timestamp bucket is a Cairo hour across the requested days.
create or replace function public.report_activity_hours(p_from date,p_to date,
 p_project text default null,p_source text default null,p_campaign text default null,p_stage text default null)
returns jsonb language sql stable security invoker set search_path='' as $hours$
with a as (
 select a.user_id,extract(hour from a.created_at at time zone 'Africa/Cairo')::int as hour,
        a.action_type,count(*) as n
 from public.activity_log a where a.user_id is not null
 and (p_from is null or a.created_at>=p_from::timestamp at time zone 'Africa/Cairo')
 and (p_to is null or a.created_at<(p_to+1)::timestamp at time zone 'Africa/Cairo')
 and ((p_project is null and p_source is null and p_campaign is null and p_stage is null)
      or (a.entity_type='lead' and a.entity_id in (
        select l.id::text from public.leads l
        where (p_project is null or l.project=p_project) and (p_source is null or l.source=p_source)
        and (p_campaign is null or l.source=p_campaign or l.team=p_campaign)
        and (p_stage is null or coalesce(nullif(l.crm_status,''),l.lead_status::text,'Fresh Leads')=p_stage))))
 group by 1,2,3
)
select coalesce(jsonb_agg(to_jsonb(a)),'[]'::jsonb) from a
$hours$;
revoke all on function public.report_activity_hours(date,date,text,text,text,text) from public,anon;
grant execute on function public.report_activity_hours(date,date,text,text,text,text) to authenticated;

-- Status actions are validated user_actions, never inferred from a lead's current stage.
create or replace function public.report_status_counts(p_from date,p_to date)
returns table(user_id uuid,n bigint) language sql stable security invoker set search_path='' as $status$
 select user_id,count(*) from public.user_actions
 where action_type='STATUS_CHANGE' and user_id is not null
 and (p_from is null or created_at>=p_from::timestamp at time zone 'Africa/Cairo')
 and (p_to is null or created_at<(p_to+1)::timestamp at time zone 'Africa/Cairo')
 group by user_id
$status$;
revoke all on function public.report_status_counts(date,date) from public,anon;
grant execute on function public.report_status_counts(date,date) to authenticated;
