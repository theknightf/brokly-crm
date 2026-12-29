'use client';
import React, { useState } from 'react';
import { startupReport } from '@/lib/pwa/startup';
import { brokly } from '@/lib/pwa/broklyRuntime';

/**
 * Shown instead of an endless skeleton when the session or the profile could not be loaded. The user is NOT signed out:
 * the app keeps retrying by itself and this screen disappears as soon as it works. Inline styles, no contexts.
 */
export function ConnectionProblem({ onRetry }: { onRetry: () => Promise<unknown> }) {
  const [report, setReport] = useState('');
  const [busy, setBusy] = useState(false);
  const [sure, setSure] = useState(false);
  const button: React.CSSProperties = {
    minHeight: 48,
    borderRadius: 12,
    font: 'inherit',
    fontSize: 15,
    cursor: 'pointer',
  };
  return (
    <div
      dir="rtl"
      lang="ar"
      data-testid="connection-problem"
      style={{
        minHeight: '100dvh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        background: '#0f1115',
        color: '#e7e9ee',
        textAlign: 'center',
      }}
    >
      <div style={{ maxWidth: 360, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <h1 style={{ margin: 0, fontSize: 20, fontWeight: 800 }}>مش قادرين نوصل لبياناتك</h1>
        <p style={{ margin: '0 0 8px', fontSize: 14, lineHeight: 1.8, color: '#a1a6b3' }}>
          تحميل بياناتك ما اكتملش. جرّب تاني، ولو المشكلة استمرت ابعت تفاصيل التشخيص للدعم.
        </p>
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onRetry();
            } finally {
              setBusy(false);
              setReport('');
            }
          }}
          style={{
            ...button,
            border: 0,
            background: '#84cc16',
            color: '#09090b',
            fontWeight: 800,
            opacity: busy ? 0.6 : 1,
          }}
        >
          {busy ? 'بنحاول…' : 'إعادة المحاولة'}
        </button>
        <button
          type="button"
          style={{ ...button, color: 'inherit', background: 'transparent', border: 0 }}
          onClick={() => setReport(report ? '' : startupReport())}
        >
          {report ? 'إخفاء التشخيص' : 'تفاصيل التشخيص'}
        </button>
        {report && (
          <textarea
            dir="ltr"
            readOnly
            rows={9}
            value={report}
            onFocus={(e) => e.target.select()}
            aria-label="تفاصيل التشخيص"
            style={{ color: 'white', background: '#191c24', fontSize: 16 }}
          />
        )}
        <button
          type="button"
          onClick={() => (sure ? brokly()?.signOut() : setSure(true))}
          style={{
            ...button,
            border: 0,
            background: 'transparent',
            color: '#8a8f9c',
            fontWeight: 600,
          }}
        >
          {sure ? 'اضغط تاني لتأكيد تسجيل الخروج' : 'تسجيل الخروج'}
        </button>
      </div>
    </div>
  );
}
