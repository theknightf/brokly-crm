// Sales Performance -> clean A4 PDF. Opens a print-ready page (same approach as the attendance report):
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

const esc = (s: string) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

export function exportSalesPerformancePdf(opts: { rows: SalesPdfRow[]; from: string; to: string; generatedBy?: string }): boolean {
  const { rows, from, to } = opts;
  const sum = (k: keyof Omit<SalesPdfRow, 'full_name'>) => rows.reduce((t, r) => t + (r[k] || 0), 0);
  const n = (v: number) => (v || 0).toLocaleString('en-US');
  const best = (k: keyof Omit<SalesPdfRow, 'full_name'>) => Math.max(0, ...rows.map((r) => r[k] || 0));
  const topActions = best('actions');

  const kpis = [
    { l: 'Total actions', a: 'الإجراءات', v: sum('actions') },
    { l: 'Total calls', a: 'المكالمات', v: sum('calls') },
    { l: 'Assigned leads', a: 'العملاء المتوزعة', v: sum('assigned') },
    { l: 'Late', a: 'متأخر', v: sum('late') },
  ];

  const body = rows
    .map(
      (r, i) => `<tr>
  <td class="rk">${i + 1}</td>
  <td class="nm">${esc(r.full_name)}</td>
  <td>${n(r.assigned)}</td><td>${n(r.created)}</td><td>${n(r.duplicates)}</td><td>${n(r.calls)}</td>
  <td class="hi${r.actions > 0 && r.actions === topActions ? ' top' : ''}">${n(r.actions)}</td>
  <td class="${r.late > 0 ? 'late' : ''}">${n(r.late)}</td></tr>`
    )
    .join('');

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Sales Performance ${esc(from)} - ${esc(to)}</title>
<style>
  @page { size: A4 landscape; margin: 12mm; }
  * { box-sizing: border-box; }
  body { font-family: 'Cairo','Segoe UI',Tahoma,Arial,sans-serif; color:#0f172a; margin:0; -webkit-print-color-adjust:exact; print-color-adjust:exact; }
  header { display:flex; justify-content:space-between; align-items:flex-end; border-bottom:3px solid #65a30d; padding-bottom:10px; margin-bottom:14px; }
  h1 { margin:0; font-size:22px; } h1 small { display:block; font-size:13px; font-weight:600; color:#64748b; margin-top:2px; }
  .range { text-align:end; font-size:12px; color:#475569; } .range b { display:block; font-size:15px; color:#0f172a; }
  .kpis { display:grid; grid-template-columns:repeat(4,1fr); gap:10px; margin-bottom:14px; }
  .kpi { border:1px solid #e2e8f0; border-radius:10px; padding:10px 12px; background:#f8fafc; }
  .kpi b { display:block; font-size:22px; line-height:1.1; } .kpi span { font-size:11px; color:#64748b; }
  table { width:100%; border-collapse:collapse; font-size:12px; }
  th { background:#1e293b; color:#fff; padding:8px 10px; font-size:11px; text-align:center; }
  th small { display:block; font-weight:500; opacity:.75; }
  td { padding:7px 10px; text-align:center; border-bottom:1px solid #e2e8f0; font-variant-numeric:tabular-nums; }
  tr:nth-child(even) td { background:#f8fafc; }
  td.nm, th.nm { text-align:start; font-weight:700; } td.rk { color:#94a3b8; width:28px; }
  td.hi { font-weight:800; } td.top { color:#3f6212; background:#ecfccb !important; } td.late { color:#dc2626; font-weight:700; }
  tfoot td { background:#e2e8f0; font-weight:800; border-top:2px solid #1e293b; }
  tr { break-inside:avoid; }
  footer { margin-top:12px; font-size:10px; color:#64748b; display:flex; justify-content:space-between; }
</style></head><body>
<header>
  <h1>Sales Performance<small>أداء المبيعات</small></h1>
  <div class="range"><b>${esc(from)} → ${esc(to)}</b>${rows.length} sales people · Days are Cairo time</div>
</header>
<div class="kpis">${kpis.map((k) => `<div class="kpi"><b>${n(k.v)}</b><span>${k.l} · ${k.a}</span></div>`).join('')}</div>
<table>
  <thead><tr>
    <th>#</th><th class="nm">Sales name<small>اسم السيلز</small></th>
    <th>Assigned<small>المتوزعة</small></th><th>Created<small>المضافة</small></th><th>Duplicate<small>المكرر</small></th>
    <th>Calls<small>المكالمات</small></th><th>Actions<small>الإجراءات</small></th><th>Late<small>متأخر</small></th>
  </tr></thead>
  <tbody>${body}</tbody>
  <tfoot><tr><td></td><td class="nm">Total</td><td>${n(sum('assigned'))}</td><td>${n(sum('created'))}</td><td>${n(sum('duplicates'))}</td><td>${n(sum('calls'))}</td><td>${n(sum('actions'))}</td><td>${n(sum('late'))}</td></tr></tfoot>
</table>
<footer><span>Late = overdue right now, not tied to the dates. Actions = same rule as the dashboard leaderboard.</span><span>Brokly CRM · ${new Date().toLocaleDateString('en-GB')}</span></footer>
<script>window.onload=function(){window.focus();setTimeout(function(){window.print();},400);};</script>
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
