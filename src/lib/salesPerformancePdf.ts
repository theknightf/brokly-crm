// Sales Performance -> polished A4 PDF. Opens a print-ready page (same approach as the attendance report):
// choose "Save as PDF" in the print dialog. No dependencies.

export interface SalesPdfRow {
  full_name: string;
  assigned: number;
  created: number;
  duplicates: number;
  calls: number;
  actions: number;
  late: number;
}

type NumKey = keyof Omit<SalesPdfRow, 'full_name'>;

const esc = (s: string) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

const initials = (name: string) =>
  (name || '?')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() || '')
    .join('') || '?';

const fmtDay = (ymd: string) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? ymd : d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
};

export function exportSalesPerformancePdf(opts: { rows: SalesPdfRow[]; from: string; to: string }): boolean {
  const { rows, from, to } = opts;
  const sum = (k: NumKey) => rows.reduce((t, r) => t + (r[k] || 0), 0);
  const n = (v: number) => (v || 0).toLocaleString('en-US');
  const maxActions = Math.max(1, ...rows.map((r) => r.actions || 0));
  const totalCalls = sum('calls');
  const totalActions = sum('actions');
  const active = rows.filter((r) => r.actions > 0 || r.calls > 0).length;
  const medal = ['#f5b301', '#94a3b8', '#c2763a'];
  const sameDay = from === to;

  const kpis = [
    { l: 'Total actions', a: 'الإجراءات', v: n(totalActions), c: '#65a30d', bg: '#f7fee7' },
    { l: 'Total calls', a: 'المكالمات', v: n(totalCalls), c: '#0284c7', bg: '#f0f9ff' },
    { l: 'Assigned leads', a: 'العملاء المتوزعة', v: n(sum('assigned')), c: '#7c3aed', bg: '#f5f3ff' },
    { l: 'Late follow-ups', a: 'متأخر', v: n(sum('late')), c: '#dc2626', bg: '#fef2f2' },
  ];

  const body = rows
    .map((r, i) => {
      const pct = Math.round(((r.actions || 0) / maxActions) * 100);
      const rank = i < 3 && r.actions > 0 ? `<span class="medal" style="background:${medal[i]}">${i + 1}</span>` : `<span class="rk">${i + 1}</span>`;
      return `<tr>
  <td class="c-rank">${rank}</td>
  <td class="c-name"><span class="av">${esc(initials(r.full_name))}</span><span class="nm">${esc(r.full_name)}</span></td>
  <td>${n(r.assigned)}</td>
  <td>${n(r.created)}</td>
  <td>${r.duplicates > 0 ? `<span class="chip amber">${n(r.duplicates)}</span>` : '<span class="mut">0</span>'}</td>
  <td>${n(r.calls)}</td>
  <td class="c-act"><div class="bar"><i style="width:${pct}%"></i></div><b>${n(r.actions)}</b></td>
  <td>${r.late > 0 ? `<span class="chip red">${n(r.late)}</span>` : '<span class="chip green">0</span>'}</td>
</tr>`;
    })
    .join('');

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Sales Performance ${esc(from)} to ${esc(to)}</title>
<style>
  @page { size: A4 landscape; margin: 10mm; }
  * { box-sizing: border-box; }
  html, body { margin:0; }
  body { font-family:'Cairo','Segoe UI',Tahoma,Arial,sans-serif; color:#0f172a; -webkit-print-color-adjust:exact; print-color-adjust:exact; }
  .banner { background:linear-gradient(120deg,#14532d 0%,#3f6212 55%,#65a30d 100%); color:#fff; border-radius:14px; padding:18px 22px; display:flex; justify-content:space-between; align-items:center; }
  .brand { display:flex; align-items:center; gap:12px; }
  .logo { width:42px; height:42px; border-radius:11px; background:rgba(255,255,255,.18); display:flex; align-items:center; justify-content:center; font-weight:800; font-size:22px; border:1px solid rgba(255,255,255,.35); }
  .banner h1 { margin:0; font-size:24px; letter-spacing:.2px; line-height:1.15; }
  .banner h1 small { display:block; font-size:13px; font-weight:600; opacity:.85; margin-top:2px; }
  .period { text-align:end; }
  .period .lbl { font-size:10px; text-transform:uppercase; letter-spacing:1.4px; opacity:.75; }
  .period .rng { font-size:17px; font-weight:800; margin-top:2px; }
  .period .sub { font-size:11px; opacity:.8; margin-top:3px; }
  .kpis { display:grid; grid-template-columns:repeat(4,1fr); gap:10px; margin:12px 0; }
  .kpi { border-radius:12px; padding:11px 14px; border:1px solid #e5e7eb; border-inline-start-width:5px; }
  .kpi b { display:block; font-size:25px; line-height:1.05; font-variant-numeric:tabular-nums; }
  .kpi span { font-size:11px; color:#64748b; font-weight:600; }
  table { width:100%; border-collapse:separate; border-spacing:0; font-size:12.5px; border:1px solid #e5e7eb; border-radius:12px; overflow:hidden; }
  thead th { background:#0f172a; color:#fff; padding:9px 10px; font-size:10.5px; text-transform:uppercase; letter-spacing:.6px; text-align:center; }
  thead th small { display:block; font-weight:600; opacity:.7; text-transform:none; letter-spacing:0; font-size:10px; margin-top:1px; }
  thead th.l { text-align:start; }
  td { padding:7px 10px; text-align:center; border-bottom:1px solid #f1f5f9; font-variant-numeric:tabular-nums; vertical-align:middle; }
  tbody tr:nth-child(even) td { background:#fafafa; }
  tr { break-inside:avoid; }
  .c-rank { width:42px; }
  .rk { color:#94a3b8; font-weight:700; }
  .medal { display:inline-flex; width:22px; height:22px; border-radius:50%; align-items:center; justify-content:center; color:#fff; font-weight:800; font-size:11px; }
  .c-name { text-align:start; white-space:nowrap; }
  .av { display:inline-flex; width:28px; height:28px; border-radius:50%; background:#ecfccb; color:#3f6212; font-weight:800; font-size:11px; align-items:center; justify-content:center; margin-inline-end:9px; vertical-align:middle; border:1px solid #d9f99d; }
  .nm { font-weight:700; vertical-align:middle; }
  .c-act { width:210px; }
  .c-act .bar { display:inline-block; width:120px; height:8px; background:#ecfccb; border-radius:99px; overflow:hidden; vertical-align:middle; margin-inline-end:9px; }
  .c-act .bar i { display:block; height:100%; background:linear-gradient(90deg,#84cc16,#4d7c0f); border-radius:99px; }
  .c-act b { font-size:13px; vertical-align:middle; }
  .chip { display:inline-block; min-width:28px; padding:2px 9px; border-radius:99px; font-weight:800; font-size:11.5px; }
  .chip.red { background:#fee2e2; color:#b91c1c; } .chip.green { background:#dcfce7; color:#15803d; } .chip.amber { background:#fef3c7; color:#b45309; }
  .mut { color:#cbd5e1; }
  tfoot td { background:#f1f5f9; font-weight:800; border-top:2px solid #0f172a; border-bottom:0; padding:9px 10px; }
  tfoot td.l { text-align:start; text-transform:uppercase; letter-spacing:.6px; font-size:11px; }
  footer { margin-top:10px; display:flex; justify-content:space-between; font-size:9.5px; color:#94a3b8; }
</style></head><body>
<div class="banner">
  <div class="brand"><div class="logo">B</div><h1>Sales Performance<small>أداء المبيعات</small></h1></div>
  <div class="period"><div class="lbl">Reporting period</div><div class="rng">${sameDay ? esc(fmtDay(from)) : `${esc(fmtDay(from))} &rarr; ${esc(fmtDay(to))}`}</div><div class="sub">${rows.length} sales people &middot; ${active} active &middot; Cairo time</div></div>
</div>
<div class="kpis">${kpis
    .map((k) => `<div class="kpi" style="background:${k.bg};border-inline-start-color:${k.c}"><b style="color:${k.c}">${k.v}</b><span>${k.l} &middot; ${k.a}</span></div>`)
    .join('')}</div>
<table>
  <thead><tr>
    <th>#</th><th class="l">Sales name<small>اسم السيلز</small></th>
    <th>Assigned<small>المتوزعة</small></th><th>Created<small>المضافة</small></th><th>Duplicate<small>المكرر</small></th>
    <th>Calls<small>المكالمات</small></th><th>Actions<small>الإجراءات</small></th><th>Late<small>متأخر</small></th>
  </tr></thead>
  <tbody>${body}</tbody>
  <tfoot><tr><td></td><td class="l">Total &middot; الإجمالي</td><td>${n(sum('assigned'))}</td><td>${n(sum('created'))}</td><td>${n(sum('duplicates'))}</td><td>${n(totalCalls)}</td><td>${n(totalActions)}</td><td>${n(sum('late'))}</td></tr></tfoot>
</table>
<footer><span>Late = overdue right now, not tied to the dates. Actions follow the dashboard leaderboard rule.</span><span>Brokly CRM &middot; generated ${new Date().toLocaleDateString('en-GB')}</span></footer>
<script>window.onload=function(){window.focus();setTimeout(function(){window.print();},500);};</script>
</body></html>`;

  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
  const w = window.open(url, '_blank');
  if (!w) {
    URL.revokeObjectURL(url);
    return false;
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}
