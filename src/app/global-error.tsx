'use client';
import React, { useEffect } from 'react';
import { brokly, repairApp } from '@/lib/pwa/broklyRuntime';

/**
 * Root-layout error boundary. Must be fully self-contained (no app layout, no theme CSS dependency): plain inline styles
 * so it renders even when the root layout itself crashes.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // React is running and showing this screen, so the "did not hydrate" watchdog must not reload over it.
    brokly()?.markHydrated();
    if (brokly()?.isChunkError(error)) brokly()?.recover('chunk-load');
    else brokly()?.log('render-error', 'global');
  }, [error]);
  const button: React.CSSProperties = {
    flex: 1,
    minHeight: 44,
    borderRadius: 12,
    font: 'inherit',
    fontSize: 14,
    cursor: 'pointer',
  };
  return (
    <html lang="ar" dir="rtl">
      <body
        style={{
          margin: 0,
          background: '#0f1115',
          color: '#e7e9ee',
          fontFamily: 'system-ui, sans-serif',
        }}
      >
        <div
          style={{
            minHeight: '100vh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
          }}
        >
          <div
            style={{
              width: '100%',
              maxWidth: 420,
              borderRadius: 16,
              border: '1px solid rgba(255,255,255,0.1)',
              background: '#181b22',
              padding: 24,
              textAlign: 'center',
            }}
          >
            <h1 style={{ fontSize: 18, fontWeight: 800, margin: '0 0 4px' }}>
              التطبيق ما فتحش زي المفروض
            </h1>
            <p style={{ fontSize: 14, color: '#a1a6b3', margin: 0 }}>
              بياناتك محفوظة. جرّب تاني أو اضغط إصلاح التطبيق.
            </p>
            <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
              <button
                type="button"
                onClick={() => reset()}
                style={{
                  ...button,
                  border: 0,
                  background: '#84cc16',
                  color: '#09090b',
                  fontWeight: 800,
                }}
              >
                حاول تاني
              </button>
              <button
                type="button"
                onClick={repairApp}
                style={{
                  ...button,
                  border: '1px solid rgba(255,255,255,0.15)',
                  background: 'transparent',
                  color: '#e7e9ee',
                  fontWeight: 700,
                }}
              >
                إصلاح التطبيق
              </button>
            </div>
          </div>
        </div>
      </body>
    </html>
  );
}
