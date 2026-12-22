'use client';
import React, { useEffect } from 'react';
import { brokly, repairApp } from '@/lib/pwa/broklyRuntime';

/**
 * Route-level error boundary. A missing JS chunk (an old page after a new deploy) goes through the automatic recovery;
 * anything else offers Try again and the same repair action as the recovery screen.
 */
export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const isChunk = brokly()?.isChunkError(error) ?? false;
  useEffect(() => {
    console.error('[app:error-boundary]', error?.message, error?.digest || '');
    if (isChunk) brokly()?.recover('chunk-load');
    else brokly()?.log('render-error', 'boundary');
  }, [error, isChunk]);

  return (
    <div className="min-h-[60vh] flex items-center justify-center p-6">
      <div className="w-full max-w-md rounded-2xl border border-white/10 bg-[#181b22] p-6 text-center shadow-[0_18px_50px_-20px_rgba(0,0,0,0.7)]">
        <h1 className="text-lg font-black text-zinc-50" dir="rtl">
          {isChunk ? 'فيه جزء من التطبيق ما اتحمّلش' : 'حصل خطأ غير متوقع'}
        </h1>
        <p className="text-sm text-zinc-400 mt-1" dir="ltr">
          {isChunk ? 'Part of the app did not load' : 'Something went wrong'}
        </p>
        {!isChunk && error?.message ? (
          <p
            className="mt-3 rounded-xl border border-white/10 bg-[#12141a] px-3 py-2 text-[11px] text-zinc-400 break-words"
            dir="ltr"
          >
            {error.message.slice(0, 220)}
          </p>
        ) : null}
        <div className="flex items-center gap-2 mt-5">
          <button
            type="button"
            onClick={() => reset()}
            className="flex-1 min-h-[44px] rounded-xl bg-lime-500 hover:bg-lime-400 text-zinc-950 text-sm font-black transition-colors"
          >
            حاول تاني
          </button>
          <button
            type="button"
            onClick={repairApp}
            className="flex-1 min-h-[44px] rounded-xl border border-white/15 text-sm font-bold text-zinc-200 hover:bg-white/5 transition-colors"
          >
            إصلاح التطبيق
          </button>
        </div>
      </div>
    </div>
  );
}
