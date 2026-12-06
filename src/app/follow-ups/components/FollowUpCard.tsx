'use client';
import React from 'react';
import { MessageCircle, MoreHorizontal, Phone } from 'lucide-react';

import { CARD } from '@/app/components/team-home/ui';
import { useLanguage } from '@/contexts/LanguageContext';
import { isOpen } from './followUpOps';
import type { FollowUp } from './mockFollowUps';

export function dayDiff(a: string, b: string): number {
  return Math.round((new Date(`${a}T00:00:00Z`).getTime() - new Date(`${b}T00:00:00Z`).getTime()) / 86400000);
}

const day = (s?: string | null) => (s || '').slice(0, 10);
const localeOf = (lang: string) => (lang === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB');

const timeFmtCache = new Map<string, Intl.DateTimeFormat>();
function fmtTime(locale: string, time?: string | null): string {
  if (!time || !time.includes(':')) return '';
  let f = timeFmtCache.get(locale);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' });
    timeFmtCache.set(locale, f);
  }
  const d = new Date(`1970-01-01T${time.length === 5 ? time : time.slice(0, 8)}`);
  return Number.isNaN(d.getTime()) ? '' : f.format(d);
}

function fmtDate(locale: string, d: string): string {
  if (!d) return '';
  const x = new Date(`${d}T00:00:00`);
  return Number.isNaN(x.getTime()) ? '' : x.toLocaleDateString(locale, { day: 'numeric', month: 'short' });
}

interface Props {
  fu: FollowUp;
  today: string;
  isAdmin: boolean;
  onOpenLead: (leadId: string) => void;
  onCall?: (fu: FollowUp) => void;
  onWhatsApp: () => void;
  onMore: () => void;
  onReopen?: () => void;
}

function FollowUpCard({ fu, today, isAdmin, onOpenLead, onCall, onWhatsApp, onMore, onReopen }: Props) {
  const { t, lang } = useLanguage();
  const locale = localeOf(lang);
  const open = isOpen(fu);
  const d = day(fu.dueDate);
  const lateDays = open && d && d < today ? dayDiff(today, d) : 0;
  const isToday = open && d === today;
  const time = fmtTime(locale, fu.dueTime);
  const phone = fu.leadPhone || fu.contactPhone || '';

  let stripe = 'border-s-transparent';
  let label = '';
  let labelCls = 'text-muted-foreground';
  if (!open) {
    label = t('fu.doneOn', { date: fmtDate(locale, day(fu.completedAt) || d) });
  } else if (lateDays > 0) {
    stripe = 'border-s-red-500';
    label = t('fu.late', { n: lateDays });
    labelCls = 'font-semibold text-red-600 dark:text-red-400';
  } else if (isToday) {
    stripe = 'border-s-amber-500';
    label = t('fu.dueToday', { time }).trim();
    labelCls = 'font-semibold text-amber-600 dark:text-amber-400';
  } else {
    label = `${fmtDate(locale, d)} ${time}`.trim();
  }

  const meta: React.ReactNode[] = [];
  if (fu.leadStatus)
    meta.push(
      <span key="s" className="rounded border border-border bg-muted px-1.5 py-0.5 text-[11px] font-medium text-foreground">
        {fu.leadStatus}
      </span>
    );
  if (fu.propertyInterest) meta.push(<span key="p">{fu.propertyInterest}</span>);
  if (isAdmin && fu.agent) meta.push(<span key="a">{fu.agent}</span>);

  const iconBtn =
    'flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] border border-black/10 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-lime-400 dark:border-zinc-700';
  const callCls =
    'flex h-10 flex-1 items-center justify-center gap-1.5 rounded-[10px] bg-lime-500 text-sm font-semibold text-zinc-950 transition hover:bg-lime-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-lime-400 sm:flex-none sm:px-4';

  return (
    <div className={`${CARD} flex flex-col gap-2 border-s-4 p-3 sm:flex-row sm:items-center ${stripe} ${open ? '' : 'opacity-80'}`}>
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-baseline gap-2">
          {fu.leadId ? (
            <button
              type="button"
              onClick={() => onOpenLead(fu.leadId!)}
              className="min-w-0 truncate text-start text-sm font-bold text-foreground hover:text-primary hover:underline"
            >
              {fu.contactName || '—'}
            </button>
          ) : (
            <span className="min-w-0 truncate text-sm font-bold text-foreground">{fu.contactName || '—'}</span>
          )}
          <span className={`ms-auto shrink-0 text-xs ${labelCls}`}>{label}</span>
        </div>
        {meta.length > 0 && (
          <p className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
            {meta.map((m, i) => (
              <React.Fragment key={i}>
                {i > 0 && <span aria-hidden>·</span>}
                {m}
              </React.Fragment>
            ))}
          </p>
        )}
        {fu.notes && <p className="line-clamp-1 text-xs text-muted-foreground">{fu.notes}</p>}
      </div>

      <div className="flex items-center gap-2 sm:shrink-0">
        {open ? (
          <>
            {phone &&
              (onCall && fu.leadId ? (
                <button type="button" onClick={() => onCall(fu)} className={callCls} aria-label={`${t('fu.call')} ${fu.contactName}`}>
                  <Phone size={15} aria-hidden /> {t('fu.call')}
                </button>
              ) : (
                <a href={`tel:${phone}`} className={callCls} aria-label={`${t('fu.call')} ${fu.contactName}`}>
                  <Phone size={15} aria-hidden /> {t('fu.call')}
                </a>
              ))}
            <button type="button" onClick={onWhatsApp} className={iconBtn} title={t('fu.whatsapp')} aria-label={t('fu.whatsapp')}>
              <MessageCircle size={17} aria-hidden />
            </button>
          </>
        ) : (
          onReopen && (
            <button
              type="button"
              onClick={onReopen}
              className="btn-secondary flex h-10 flex-1 items-center justify-center text-sm sm:flex-none sm:px-4"
            >
              {t('fu.reopen')}
            </button>
          )
        )}
        <button type="button" onClick={onMore} className={iconBtn} title={t('fu.more')} aria-label={t('fu.more')}>
          <MoreHorizontal size={17} aria-hidden />
        </button>
      </div>
    </div>
  );
}

export default React.memo(FollowUpCard);
