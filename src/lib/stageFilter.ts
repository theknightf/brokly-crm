// A stage filter holds one or more pipeline stages. It is stored as one comma-separated string
// ("Meeting,Interested") so every existing `status: string` field and the `?stage=` URL param keep working.
// No pipeline stage name contains a comma.

export function splitStages(value?: string | null): string[] {
  if (!value) return [];
  return Array.from(new Set(String(value).split(',').map((s) => s.trim()).filter(Boolean)));
}

export function joinStages(stages: string[]): string {
  return Array.from(new Set(stages.map((s) => s.trim()).filter(Boolean))).join(',');
}

/** True when `stage` is one of the selected stages (no selection matches everything). */
export function stageSelected(value: string | null | undefined, stage: string | null | undefined): boolean {
  const list = splitStages(value);
  return list.length === 0 || list.includes(stage || '');
}

/** PostgREST: `.eq` for one stage, `.in` for several. */
export function applyStageFilter(query: any, column: string, value?: string | null): any {
  const list = splitStages(value);
  if (list.length === 0) return query;
  return list.length === 1 ? query.eq(column, list[0]) : query.in(column, list);
}
