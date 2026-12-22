'use client';
import { useEffect, useState } from 'react';
import { BUILD_ID, brokly, repairApp, type DiagEntry } from '@/lib/pwa/broklyRuntime';

/** Settings: which build this phone runs, the service worker state, and the last automatic recoveries. */
export function AppVersionCard() {
  const [state, setState] = useState<{ sw: string; events: DiagEntry[] } | null>(null);
  useEffect(() => {
    const b = brokly();
    if (b) setState({ sw: b.swState(), events: b.diagnostics().slice(-5).reverse() });
  }, []);
  return (
    <section aria-label="App version" className="mt-8 rounded-xl border border-border bg-card p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-foreground">App version</h3>
          <p
            className="mt-1 break-all font-mono text-xs text-muted-foreground"
            data-testid="build-id"
          >
            {BUILD_ID}
          </p>
          {state && (
            <p className="mt-0.5 text-xs text-muted-foreground">Service worker: {state.sw}</p>
          )}
        </div>
        <button type="button" onClick={repairApp} className="btn-secondary min-h-[44px]">
          إصلاح التطبيق
        </button>
      </div>
      {!!state?.events.length && (
        <ul className="mt-3 space-y-1 border-t border-border pt-3 text-xs text-muted-foreground">
          {state.events.map((e) => (
            <li key={`${e.t}-${e.type}`} className="break-words">
              {new Date(e.t).toLocaleString()} · {e.type} · {e.action} · {e.route}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
