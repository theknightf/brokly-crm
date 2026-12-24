'use client';
import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { useLanguage } from '@/contexts/LanguageContext';
import { holidaySeason } from '@/lib/holiday';

const HIDDEN_KEY = 'brokly:holiday-hidden';

/** Santa, snowy houses and a greeting. Only in season; the X hides it on this device until next year. */
export default function HolidayBanner({ className = '' }: { className?: string }) {
  const { lang } = useLanguage();
  const ar = lang === 'ar';
  const [season, setSeason] = useState<string | null>(null);

  // Decided in the browser: pages are pre-rendered, so the build date must not leak into the HTML.
  useEffect(() => {
    const current = holidaySeason(new Date());
    let hidden: string | null = null;
    try {
      hidden = window.localStorage.getItem(HIDDEN_KEY);
    } catch {
      /* ignore */
    }
    setSeason(current && hidden !== current ? current : null);
  }, []);

  if (!season) return null;

  const hide = () => {
    try {
      window.localStorage.setItem(HIDDEN_KEY, season);
    } catch {
      /* ignore */
    }
    setSeason(null);
  };

  return (
    <section
      dir={ar ? 'rtl' : 'ltr'}
      aria-label={ar ? 'تهنئة الأعياد' : 'Holiday greeting'}
      className={`relative isolate h-40 overflow-hidden rounded-2xl bg-[#14532d] text-white ${className}`}
    >
      <div
        aria-hidden
        className="absolute inset-x-0 bottom-0 -z-10 h-[120px] bg-repeat-x"
        style={{ backgroundImage: 'url(/assets/holiday/scene.svg)', backgroundSize: 'auto 120px' }}
      />
      {/* Solid behind the text, so no star or snowflake sits under the words. */}
      <div className="me-[160px] min-h-20 w-fit bg-[#14532d] pe-1 ps-4 pt-4 sm:me-48 sm:ps-6">
        <p className="text-lg font-bold leading-snug sm:text-xl">
          {ar ? 'كل سنة وانتوا طيبين' : 'Happy holidays'}
        </p>
        <p className="mt-0.5 text-[13px] leading-snug text-white/90 sm:text-sm">
          {ar ? 'سنة جديدة كلها صفقات ناجحة' : 'Wishing you a new year full of closed deals'}
        </p>
      </div>
      {/* eslint-disable-next-line @next/next/no-img-element -- small static SVG, nothing to optimize */}
      <img
        src="/assets/holiday/santa.svg"
        alt=""
        width={124}
        height={132}
        className="absolute bottom-1 end-9 h-[132px] w-[124px] [image-rendering:pixelated] rtl:-scale-x-100 sm:end-14"
      />
      <button
        type="button"
        onClick={hide}
        aria-label={ar ? 'إخفاء التهنئة' : 'Hide greeting'}
        className="absolute end-0 top-0 flex h-11 w-11 items-center justify-center rounded-xl text-white/80 transition-colors hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white"
      >
        <X size={18} />
      </button>
    </section>
  );
}
