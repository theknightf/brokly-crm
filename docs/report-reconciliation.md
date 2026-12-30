# Follow-up and reporting review · 30 December 2026

Review branch only. No production DDL, data edits, historical repairs or RLS changes in this investigation. The new endpoints depend on the three functions in [the migration](../supabase/migrations/20261230150000_reconcile_reports.sql). Apply only that reviewed migration in a staging clone with the live RLS policies and security-invoker v_open_follow_ups before testing the branch. A code-only deployment will fail.

## Measured discrepancies

Owner snapshot at 14:35:54 UTC. Legacy counts are the actual returned feed grouped by bucket, including the 1,000 late limit, seven-day horizon and 100 completions. Expected counts are independent reads of leads and reminders. Candidate counts come from the proposed function body run inline, in the same read-only transaction with a five-row page. They are database results, not measurements of a deployed browser.

|Metric|Old feed|Expected|Old shortfall|Candidate|Remaining difference|
|---|---:|---:|---:|---:|---:|
|Late|1,000|9,828|8,828|9,828|0|
|Today|146|146|0|146|0|
|Upcoming|550|618|68|618|0|
|Open|1,696|10,592|8,896|10,592|0|
|Completed|100|5,656|5,556|5,656|0|
|Open plus completed|1,796|16,248|14,452|16,248|0|

All six counts matched for owner, admin, team leader and 14 active agents individually under authenticated role and simulated subject claims. Admin open 10,592. Team leader open 4,614 and completed 3,609. Tests ran at different times on a changing database. These checks compare eligible rows under existing RLS. They do not prove that every policy grants the intended access or that browser caches invalidate immediately.

- For Dec 1–29 inclusive in Cairo, owner and admin each returned 169,189 attributed activity events and 15,177 status events, equal to independent counts. Team leader returned 523 and 72, also matching RLS-visible data. The former raw activity query could truncate at PostgREST's row limit. Exact prior browser values unavailable.
- Separate live sample of 18,584 leads contained 46 Done Deal rows and zero legacy Won matches. Old formula missed 46. New cohort formula includes those 46. None had recorded sale value or a reliable closing date. Recorded value sums to zero and realized revenue remains unknown. No fabricated dates or budget substitutions.
- Call log sample had 18,784 calls plus 389 other channels. The old detail endpoint returned at most 500 mixed rows before date filtering. New report mode filters first and pages by timestamp and ID. All sampled historical stage snapshots were empty. Filtering by stage excludes unknown calls. New writes through the call-log endpoint capture the pre-call stage when available.
- Owner attendance joined profiles by a nonexistent user_id. Old calculation gave 0 against 2 distinct check-ins for 18 active non-admin staff at inspection. Candidate uses profile id. Browser confirmation pending.
- 1,898 Pending reminders had a completion timestamp at a later sample. Status determines completion. An earlier check of 39 leads present in both open and completed found reassignment after completion in every case. The new assignment is actionable. Do not erase previous work. Reminder upserts can overwrite prior states, so current rows cannot reconstruct every historical event.

## Metric definitions and changed areas

|Area|Definition and filters|Implementation under src|
|---|---|---|
|Queue|One eligible assignment or standalone reminder. Live view excludes merged, duplicate and terminal leads. Untouched assignments use Cairo assignment day. Other reminders use current due date and action cutoff. Completed history follows current visibility. Count after search, due, agent, team, stage, priority and type filters, before pagination.|app/api/follow-ups, app/follow-ups/components/FollowUpsManagementScreen and FollowUpCockpit, hooks/useFollowUpSync, lib/services/crmService, SalesFollowUpsWidget and team-home|
|Lead and team conversion|Creation cohort by Cairo date, assigned owner with creator fallback. Current deal stage divided by cohort size. Recorded final price then total price. Team expenses by creator and expense_date. Profit here is recorded value less recorded expenses. Membership is current and overlapping teams cannot be summed.|app/api/reports/summary, teams/performance, reports/goals-summary, lib/reportMetrics|
|Activity and calls|Count phone events by actor, including repeat calls. Other channels separate. Status actions from user_actions. Hour buckets from attributed activity_log. Project and source use current lead metadata. Goals count valid calls. Only a daily call target was configured, no default deal quota.|app/api/call-log, reports/activity, reports/calls-matrix, reports/goals-summary, lib/callVerification, app/reports/components/CallLogsReport|
|Employee and attendance|Admin productivity uses creator, call actor, actions and daily active seconds. Attendance counts distinct check-in days excluding Fridays. Owner and unified cards use active employee denominator. Performance separates created from assigned, matches response to lead, and avoids overwriting closed snapshots. The current-period endpoint still writes snapshots and was not invoked.|app/api/admin/reports, performance, attendance/report, owner/dashboard, dashboard/unified-master and dashboard/kpi-cards|
|Exports|Summary PDF and CSV consume the selected server scope. Monthly trend is six calendar months. Office-hour columns show a subset of the all-hour total. Raw reminder status in Reports is a creation cohort, distinct from the live work queue.|app/reports/components/ReportsScreen and lib/services/crmService|
|Financial controls|No reservation sample to verify. Reservations excluded from deals. Fourteen payroll rows passed net arithmetic at inspection. Payroll generation still derives commissions from budget and update time. Do not run it as a reconciliation step. Expense attribution by creator may differ from cost center.|Financial write paths untouched|

Timestamp ranges include Cairo midnight through the instant before the next local day. The three new RPCs use invoker permissions. Activity and attendance pages require admin access. Summary, matrix and queue use viewer-scoped reads. The legacy widget feed still requests a limited preview with separate totals. Offset pages can drift during concurrent edits. The first-page queue focus menu applies only to the displayed page.

## Reproduce and release gates

1. Run [read-only verification](../supabase/tests/report_reconciliation.sql) in staging with an authenticated subject for each role. Compare expected and actual in one transaction. Verify the deployed functions have the same permissions as the SQL bodies tested. Check view security and the production-only assignment policies before promotion.
2. Run node --test scripts/report-metrics.test.cjs scripts/pwa-startup.test.cjs. 13 passed including DST, repeated calls, reassignment, duplicate attribution, empty filters, pagination and errors. Route tests use fixtures. Chrome with mocked data exercised status navigation, next page, browser Back, filters and table mode at widths 320, 375, 430 and 1280 without horizontal overflow.
3. Next build succeeded before the final UI edits with existing Facebook and Instagram import warnings. Project type checking reported 14 errors outside the edited files, including Deno imports. Next skips type checking. Repeat a full build before release.
4. Still required on staging with fixed data and a real login: compare page, API, dashboard, PDF and CSV values with SQL for each scope. Exercise completion, reassignment, rescheduling, offline recovery, concurrent writes, cache refresh, page boundaries and native iPhone navigation. Check RPC runtime and disk I/O under load. Confirm historical team membership, external weekly and performance RPC definitions, financial totals, payroll rules and reservation fixtures independently.
5. Obtain approval and source evidence before any historical correction. This review does not certify every report or authorize production rollout.
