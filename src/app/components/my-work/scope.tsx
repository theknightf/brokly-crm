'use client';
import React from 'react';
import { User } from 'lucide-react';
import { useLanguage } from '@/contexts/LanguageContext';

/** Small pill on every card: these are MY numbers (not the team's). Text + icon, never colour alone. */
export function ScopeBadge({ className = '' }: { className?: string }) {
  const { t } = useLanguage();
  return (
    <span
      className={`inline-flex h-5 items-center gap-1 rounded-full bg-lime-400/15 px-2 text-[10px] font-semibold text-lime-700 dark:text-lime-300 ${className}`}
      title={t('mw.scope.title')}
    >
      <User size={10} aria-hidden />
      {t('mw.scope.me')}
    </span>
  );
}
