'use client';
import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, X } from 'lucide-react';
import { joinStages, splitStages } from '@/lib/stageFilter';

interface Props {
  /** Comma-separated selected stages ('' = all). */
  value: string;
  onChange: (value: string) => void;
  options: string[];
  label?: string;
  placeholder?: string;
  /** Show the selected stages as removable chips under the button. */
  showChips?: boolean;
  className?: string;
}

/** One multi-select stage filter, shared by the Leads and Follow-ups pages. */
export default function StageMultiSelect({ value, onChange, options, label = 'Stage', placeholder = 'All stages', showChips = true, className = '' }: Props) {
  const selected = splitStages(value);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  const toggle = (s: string) => onChange(joinStages(selected.includes(s) ? selected.filter((x) => x !== s) : [...selected, s]));
  // Selected stages that are not in the options (rare deep links) stay visible and removable.
  const all = [...options, ...selected.filter((s) => !options.includes(s))];

  return (
    <div ref={ref} className={`relative ${className}`}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        className="input-base flex h-11 w-full items-center justify-between gap-2 text-start sm:h-10"
      >
        <span className="truncate">
          {selected.length === 0 ? placeholder : selected.length === 1 ? selected[0] : `${label}: ${selected.length}`}
        </span>
        <ChevronDown size={14} className="shrink-0 opacity-60" />
      </button>

      {open && (
        <div role="listbox" aria-multiselectable="true" className="absolute z-40 mt-1 max-h-72 min-w-[220px] overflow-auto rounded-xl border border-border bg-card p-1 shadow-xl">
          <button type="button" onClick={() => onChange('')} className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-sm text-muted-foreground hover:bg-muted">
            {placeholder}
            {selected.length === 0 && <Check size={14} />}
          </button>
          {all.map((s) => {
            const on = selected.includes(s);
            return (
              <button key={s} type="button" role="option" aria-selected={on} onClick={() => toggle(s)} className={`flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm hover:bg-muted ${on ? 'font-semibold text-foreground' : 'text-foreground/80'}`}>
                <span className="truncate">{s}</span>
                {on && <Check size={14} className="text-primary" />}
              </button>
            );
          })}
        </div>
      )}

      {showChips && selected.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {selected.map((s) => (
            <span key={s} className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary">
              {s}
              <button type="button" onClick={() => toggle(s)} aria-label={`Remove ${s}`} className="rounded-full hover:bg-primary/20">
                <X size={12} />
              </button>
            </span>
          ))}
          {selected.length > 1 && (
            <button type="button" onClick={() => onChange('')} className="text-xs font-semibold text-muted-foreground underline hover:text-foreground">
              Clear all
            </button>
          )}
        </div>
      )}
    </div>
  );
}
