const test = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const fs = require('node:fs');
function load(file, deps = {}) {
  const out = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  Function(
    'exports',
    'require',
    out
  )(exports, (k) => {
    if (!(k in deps)) throw Error(k);
    return deps[k];
  });
  return exports;
}
const m = load('src/lib/reportMetrics.ts');
const paging = load('src/lib/supabase/fetchAllRows.ts');
const verification = load('src/lib/callVerification.ts');
test('Cairo midnight and DST boundaries', () => {
  const day = (d) => m.reportRange(d, d);
  assert.equal(new Date(day('2026-12-01').start).toISOString(), '2026-11-30T22:00:00.000Z');
  for (const [d, h] of [
    ['2026-04-24', 23],
    ['2026-10-29', 25],
    ['2026-07-01', 24],
  ]) {
    const { start, end, previous } = day(d);
    assert.equal(end - start, h * 3600000);
    assert.equal(m.cairoDay(end - 1), d);
    assert.equal(m.cairoDay(end), m.moveDay(d, 1));
    assert.equal(m.cairoDay(previous), m.moveDay(d, -1));
  }
});
test('malformed or backwards ranges fail closed', () => {
  for (const pair of [
    ['2026-02-29', '2026-03-01'],
    ['2026-03-01', '2026-02-01'],
    ['2026-02-01', null],
  ])
    assert.throws(() => m.reportRange(...pair));
});
test('deals exclude reservations and budgets', () => {
  assert.equal(m.isDeal({ crm_status: 'Reservation' }), false);
  assert.equal(m.isDeal({ crm_status: 'Done Deal' }), true);
  assert.equal(m.dealValue({ budget_max: 700 }), 0);
  assert.equal(m.dealValue({ total_price: 300, final_price: 200 }), 200);
});
test('explicit call outcomes override elapsed duration', () => {
  assert.equal(
    verification.verifyCall({ duration_seconds: 100, outcome: 'No Answer' }).category,
    'No Answer'
  );
  assert.equal(verification.verifyCall({ outcome: 'Answered' }).category, 'Successful');
});
test('pagination handles empty, exact, large, failed and truncated results', async () => {
  for (const n of [0, 1000, 10592, 20000]) {
    const data = Array.from({ length: n }, (_, i) => i);
    const q = async (a, b) => ({ data: data.slice(a, b + 1), error: null });
    assert.deepEqual(await paging.fetchAllRows(q, 1000, 20000), { data, error: null });
    if (n > 1000) assert.ok((await paging.fetchAllRows(q, 1000, 1000)).error);
  }
  assert.ok(
    (await paging.fetchAllRows(async (a) => (a ? { error: 'failed' } : { data: [1] }), 1)).error
  );
});
function route(name, tables) {
  const client = {
    auth: { getUser: async () => ({ data: { user: { id: 'admin' } } }) },
    rpc: async (k) => ({ data: tables[k] || [] }),
    from(k) {
      let rows = tables[k] || [];
      const q = {
        select() {
          return q;
        },
        order() {
          return q;
        },
        eq(key, value) {
          rows = rows.filter((r) => r[key] === value);
          return q;
        },
        gte(key, value) {
          rows = rows.filter((r) => r[key] >= value);
          return q;
        },
        lt(key, value) {
          rows = rows.filter((r) => r[key] < value);
          return q;
        },
        range: async (a, b) => ({ data: rows.slice(a, b + 1) }),
        maybeSingle: async () => ({ data: rows[0] }),
        then(resolve) {
          resolve({ data: rows });
        },
      };
      return q;
    },
  };
  return load('src/app/api/reports/' + name + '/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/supabase/server': { createClient: async () => client },
    '@/lib/ui': { ALL_STATUSES: ['Done Deal'] },
    '@/lib/reportMetrics': m,
    '@/lib/supabase/fetchAllRows': paging,
    '@/lib/callVerification': verification,
    '@/lib/roles': { isAdminRole: () => true },
  }).GET;
}
const created_at = '2026-11-30T22:00:00.000Z';
const tables = {
  user_profiles: [
    { id: 'admin', role: 'admin' },
    ...['a', 'b'].map((id) => ({ id, full_name: 'Same', team_id: 't' })),
  ],
  teams: [{ id: 't', name: 'Sales' }],
  team_memberships: ['a', 'b'].map((user_id) => ({ team_id: 't', user_id })),
  leads: [
    { id: 'old', created_by: 'a', assigned_to: 'b', created_at: '2026-10-01T10:00:00.000Z' },
    {
      id: 'new',
      created_by: 'a',
      assigned_to: 'b',
      created_at,
      crm_status: 'Done Deal',
      final_price: 123,
    },
  ],
  call_logs: ['Call', 'Call', 'WhatsApp'].map((channel, i) => ({
    id: i,
    user_id: 'a',
    channel,
    entity_type: 'lead',
    entity_id: 'old',
    created_at,
    outcome: 'Reached',
  })),
  report_status_counts: [{ user_id: 'a', n: 3 }],
  follow_ups: [
    { created_by: 'a', created_at, follow_up_status: 'Pending', completed_at: created_at },
  ],
};
const req = (params = '') =>
  new Request('https://example.test/?from=2026-12-01&to=2026-12-01' + params);
test('summary counts each lead once and keeps both calls by original actor', async () => {
  const get = route('summary', tables);
  const r = await (await get(req('&scope=t'))).json();
  assert.equal(r.totalLeads, 1);
  assert.equal(r.totalCustomers, 1);
  assert.equal(r.totalRevenue, 123);
  assert.equal(r.teamPerformance[0].assignedLeads, 1);
  assert.equal(r.callsByEmployee[0].calls, 2);
  assert.equal(r.callsByEmployee[0].statusUpdates, 3);
  assert.equal(r.followUpsByStatus.Pending, 1);
  const s = await (await get(req('&scope=a'))).json();
  assert.equal(s.totalLeads, 0);
  assert.equal(s.callsByEmployee[0].calls, 2);
});
test('matrix keeps historical calls on older reassigned leads and respects empty dimensions', async () => {
  const get = route('calls-matrix', tables);
  const r = await (await get(req())).json();
  assert.equal(r.grandTotal, 1);
  assert.equal(r.performance.find((p) => p.userId === 'a').calls, 2);
  assert.equal(r.performance.find((p) => p.userId === 'b').calls, 0);
  const e = await (await get(req('&project=missing'))).json();
  assert.equal(e.grandTotal, 0);
  assert.equal(e.performance.length, 0);
});
