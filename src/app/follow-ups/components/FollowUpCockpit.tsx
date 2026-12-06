'use client';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlarmClock, CheckCheck, ChevronRight, Copy, MessageCircle, Pencil, StickyNote, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';

import { EmptyState } from '@/app/components/team-home/ui';
import { useLanguage } from '@/contexts/LanguageContext';
import { sanitizeEgyptPhone } from '@/lib/whatsapp';
import { addDays, addFollowUpNote, completeFollowUp, rescheduleFollowUp } from './followUpOps';
import FollowUpCard, { dayDiff } from './FollowUpCard';
import type { FollowUp } from './mockFollowUps';

/* ──────────────────────────────────────────────────────────────────────────
   Follow-up list: grouped cards (Late / Today for "To do") + one action sheet per card
   (snooze, note, mark done, edit, delete, WhatsApp message). Writes live in followUpOps.ts.
   ────────────────────────────────────────────────────────────────────────── */

const HOT_STAGES = new Set(['Meeting', 'Interested', 'Reservation', 'Negotiation', 'Site Visit', 'Reservations']);
const AWAITING_RE = /no answer|busy|unreach|voicemail|not reachable|switched off/i;

type Heat = 'hot' | 'awaiting' | 'normal';
type SheetMode = 'menu' | 'message' | 'note' | 'snooze';
type Mode = 'todo' | 'upcoming' | 'done';

const isLate = (fu: FollowUp, today: string) => {
  const due = (fu.dueDate || '').slice(0, 10);
  return !!due && dayDiff(today, due) > 0;
};

/* ── Message templates (filled from real fields) ─────────────────────────── */
type Tone = 'friendly' | 'direct' | 'formal';
type Lang = 'en' | 'ar';

function buildTemplate(fu: FollowUp, sig: { heat: Heat }, tone: Tone, lang: Lang): string {
  const first = (fu.contactName || '').trim().split(/\s+/)[0] || (lang === 'ar' ? 'حضرتك' : 'there');
  const me = (fu.agent || '').trim() || (lang === 'ar' ? 'مستشارك العقاري' : 'your advisor');
  const project = (fu.propertyInterest || '').trim();
  if (lang === 'ar') {
    const about = project ? ` بخصوص ${project}` : '';
    if (sig.heat === 'awaiting')
      return tone === 'formal'
        ? `السيد/ة ${first}، حاولت الاتصال بحضرتك${about}. برجاء تحديد الوقت المناسب للتواصل.`
        : tone === 'direct'
          ? `أهلاً ${first}، اتصلت بيك${about} ومردتش. قولي وقت مناسب أكلمك فيه النهاردة؟`
          : `أهلاً ${first} 👋 أنا ${me} من Brokly. حاولت أكلمك${about}، تحب أكلمك أمتى؟`;
    if (sig.heat === 'hot')
      return tone === 'formal'
        ? `السيد/ة ${first}، أود تأكيد الخطوة التالية${about}. ما هو الموعد المناسب لحضرتك؟`
        : tone === 'direct'
          ? `أهلاً ${first}، نأكد الميعاد${about}؟ ابعتلي الوقت المناسب وأنا هرتب كل حاجة.`
          : `أهلاً ${first} 👋 أنا ${me}. جاهزين نكمل${about} — إيه الوقت اللي يناسبك نتقابل أو نتكلم؟`;
    return tone === 'formal'
      ? `السيد/ة ${first}، أتمنى أن تكون بخير. أتابع مع حضرتك${about}. هل يناسبك التحدث قريباً؟`
      : tone === 'direct'
        ? `أهلاً ${first}، لسه مهتم${about ? ' ' + about.trim() : ''}؟ رد بـ "أيوه" وأبعتلك الخيارات المتاحة.`
        : `أهلاً ${first} 👋 أنا ${me} من Brokly. حبيت أطمن عليك${about} — تحب أبعتلك آخر التفاصيل؟`;
  }
  const about = project ? ` about ${project}` : '';
  if (sig.heat === 'awaiting')
    return tone === 'formal'
      ? `Dear ${first}, I tried to reach you${about}. Please let me know a convenient time to speak.`
      : tone === 'direct'
        ? `Hi ${first}, I called you${about} and couldn't get through. When is a good time today?`
        : `Hi ${first} 👋 it's ${me} from Brokly. I tried calling${about}. When would be a good time to reach you?`;
  if (sig.heat === 'hot')
    return tone === 'formal'
      ? `Dear ${first}, I would like to confirm our next step${about}. Which time suits you best?`
      : tone === 'direct'
        ? `Hi ${first}, let's lock in the next step${about}. Send me a time and I'll arrange everything.`
        : `Hi ${first} 👋 it's ${me}. Ready to move forward${about}. What time works for a quick meeting or call?`;
  return tone === 'formal'
    ? `Dear ${first}, I hope you are well. I am following up${about}. Would you be available to speak soon?`
    : tone === 'direct'
      ? `Hi ${first}, are you still interested${project ? ` in ${project}` : ''}? Reply YES and I'll send the available options.`
      : `Hi ${first} 👋 it's ${me} from Brokly. Just checking in${about} — shall I send the latest details?`;
}

function heatOf(fu: FollowUp): Heat {
  if (AWAITING_RE.test(fu.lastCallOutcome || '') || /no answer/i.test(fu.leadStatus || '')) return 'awaiting';
  if (HOT_STAGES.has(fu.leadStatus || '') || fu.priority === 'High') return 'hot';
  return 'normal';
}

function waLink(phone: string, text: string): string {
  // Same number rule as every other WhatsApp button: Egyptian numbers get 20, international ones never do.
  return `https://wa.me/${sanitizeEgyptPhone(phone)}?text=${encodeURIComponent(text)}`;
}

/* ── List ────────────────────────────────────────────────────────────────── */
interface Props {
  items: FollowUp[];
  mode: Mode;
  today: string;
  isAdmin: boolean;
  limit: number;
  onShowMore: () => void;
  onChanged: () => void | Promise<void>;
  onOpenLead: (leadId: string) => void;
  onEdit: (fu: FollowUp) => void;
  onCall?: (fu: FollowUp) => void;
  onDelete: (fu: FollowUp) => void;
  onReopen: (fu: FollowUp) => void;
  hasFilters: boolean;
  onClearFilters: () => void;
}

/** Memo wrapper so a card only re-renders when its own follow-up changes. */
const Row = React.memo(function Row({
  fu,
  mode,
  today,
  isAdmin,
  openSheet,
  onOpenLead,
  onCall,
  onReopen,
}: {
  fu: FollowUp;
  mode: Mode;
  today: string;
  isAdmin: boolean;
  openSheet: (id: string, m: SheetMode) => void;
  onOpenLead: (leadId: string) => void;
  onCall?: (fu: FollowUp) => void;
  onReopen: (fu: FollowUp) => void;
}) {
  return (
    <FollowUpCard
      fu={fu}
      today={today}
      isAdmin={isAdmin}
      onOpenLead={onOpenLead}
      onCall={onCall}
      onWhatsApp={() => openSheet(fu.id, 'message')}
      onMore={() => openSheet(fu.id, 'menu')}
      onReopen={mode === 'done' ? () => onReopen(fu) : undefined}
    />
  );
});

export default function FollowUpCockpit({
  items,
  mode,
  today,
  isAdmin,
  limit,
  onShowMore,
  onChanged,
  onOpenLead,
  onEdit,
  onCall,
  onDelete,
  onReopen,
  hasFilters,
  onClearFilters,
}: Props) {
  const { t } = useLanguage();
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [sheet, setSheet] = useState<{ id: string; mode: SheetMode } | null>(null);
  const [busy, setBusy] = useState(false);

  const visible = useMemo(() => items.filter((f) => !hidden.has(f.id)), [items, hidden]);
  const shown = useMemo(() => visible.slice(0, limit), [visible, limit]);
  const left = visible.length - shown.length;

  const sections = useMemo(() => {
    if (mode !== 'todo') return [{ key: 'all', title: '', total: visible.length, rows: shown }];
    const lateAll = visible.filter((f) => isLate(f, today)).length;
    const lateRows = shown.filter((f) => isLate(f, today));
    const todayRows = shown.filter((f) => !isLate(f, today));
    return [
      { key: 'late', title: t('fu.section.late'), total: lateAll, rows: lateRows },
      { key: 'today', title: t('fu.section.today'), total: visible.length - lateAll, rows: todayRows },
    ].filter((s) => s.rows.length > 0);
  }, [mode, visible, shown, today, t]);

  const hide = (ids: string[]) => setHidden((h) => new Set([...h, ...ids]));

  const doComplete = useCallback(
    async (fus: FollowUp[]) => {
      if (!fus.length || busy) return;
      setBusy(true);
      hide(fus.map((f) => f.id));
      try {
        for (const fu of fus) await completeFollowUp(fu);
        toast.success(fus.length === 1 ? `${t('fu.toast.done')}: ${fus[0].contactName}` : `${t('fu.toast.done')}: ${fus.length}`);
        await onChanged();
      } catch (e: any) {
        toast.error(e?.message || t('fu.toast.failed'));
        await onChanged();
      } finally {
        setBusy(false);
      }
    },
    [busy, onChanged, t]
  );

  const doSnooze = useCallback(
    async (fus: FollowUp[], date: string, time: string, reason: string) => {
      if (!fus.length || busy) return;
      setBusy(true);
      try {
        for (const fu of fus) await rescheduleFollowUp(fu, date, time, reason);
        hide(fus.map((f) => f.id)); // they come back in the right bucket after the refresh
        toast.success(t('fu.toast.snoozed', { date }));
        setSheet(null);
        await onChanged();
        setHidden(new Set());
      } catch (e: any) {
        toast.error(e?.message || t('fu.toast.failed'));
      } finally {
        setBusy(false);
      }
    },
    [busy, onChanged, t]
  );

  const openSheet = useCallback((id: string, m: SheetMode) => setSheet({ id, mode: m }), []);
  const closeSheet = useCallback(() => setSheet(null), []);
  const sheetItem = sheet ? items.find((f) => f.id === sheet.id) || null : null;

  // Close the sheet if its follow-up disappeared (e.g. after a refresh).
  useEffect(() => {
    if (sheet && !sheetItem) setSheet(null);
  }, [sheet, sheetItem]);

  if (visible.length === 0) {
    return (
      <EmptyState
        icon={CheckCheck}
        text={hasFilters ? t('fu.empty.filtered') : t(`fu.empty.${mode}`)}
        action={
          hasFilters ? (
            <button type="button" onClick={onClearFilters} className="text-xs font-semibold text-primary hover:underline">
              {t('fu.clear')}
            </button>
          ) : undefined
        }
      />
    );
  }

  return (
    <div className="space-y-4">
      {sections.map((s) => (
        <section key={s.key} className="space-y-2">
          {s.title && (
            <h2 className="px-1 text-xs font-semibold text-muted-foreground">
              {s.title} ({s.total})
            </h2>
          )}
          <div className="space-y-2">
            {s.rows.map((fu) => (
              <Row
                key={fu.id}
                fu={fu}
                mode={mode}
                today={today}
                isAdmin={isAdmin}
                openSheet={openSheet}
                onOpenLead={onOpenLead}
                onCall={onCall}
                onReopen={onReopen}
              />
            ))}
          </div>
        </section>
      ))}

      {left > 0 && (
        <button
          type="button"
          onClick={onShowMore}
          className="w-full rounded-[14px] border border-black/[0.07] py-3 text-sm font-semibold text-primary transition-colors hover:bg-muted/50 dark:border-zinc-800"
        >
          {t('fu.showMore', { n: left })}
        </button>
      )}

      {sheet && sheetItem && (
        <ActionSheet
          key={`${sheet.id}-${sheet.mode}`}
          fu={sheetItem}
          mode={sheet.mode}
          today={today}
          busy={busy}
          onMode={(m) => setSheet({ id: sheet.id, mode: m })}
          onClose={closeSheet}
          onDone={() => {
            setSheet(null);
            void doComplete([sheetItem]);
          }}
          onEdit={() => {
            setSheet(null);
            onEdit(sheetItem);
          }}
          onDelete={() => {
            setSheet(null);
            onDelete(sheetItem);
          }}
          onSnooze={(date, time, reason) => doSnooze([sheetItem], date, time, reason)}
          onNoteSaved={async () => {
            await onChanged();
          }}
        />
      )}
    </div>
  );
}

/* ── Action sheet: bottom sheet on phones, side panel from sm up ─────────── */
function ActionSheet({
  fu,
  mode,
  today,
  busy,
  onMode,
  onClose,
  onDone,
  onEdit,
  onDelete,
  onSnooze,
  onNoteSaved,
}: {
  fu: FollowUp;
  mode: SheetMode;
  today: string;
  busy: boolean;
  onMode: (m: SheetMode) => void;
  onClose: () => void;
  onDone: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onSnooze: (date: string, time: string, reason: string) => void;
  onNoteSaved: () => void | Promise<void>;
}) {
  const { t, lang: uiLang } = useLanguage();
  const open = fu.status !== 'Completed' && fu.status !== 'Cancelled';
  const [lang, setLang] = useState<Lang>(uiLang === 'ar' ? 'ar' : 'en');
  const [text, setText] = useState('');
  const [touched, setTouched] = useState(false);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [reasonKey, setReasonKey] = useState('');
  const [date, setDate] = useState(addDays(today, 1));
  const [time, setTime] = useState('10:00');

  const heat = useMemo(() => heatOf(fu), [fu]);

  // Regenerate the draft when the language changes, unless the agent has already edited it by hand.
  useEffect(() => {
    if (!touched) setText(buildTemplate(fu, { heat }, 'friendly', lang));
  }, [lang, touched, fu, heat]);

  const phone = fu.leadPhone || fu.contactPhone || '';

  const saveNote = async () => {
    if (!note.trim() || saving) return;
    setSaving(true);
    try {
      await addFollowUpNote(fu, note.trim());
      toast.success(t('fu.toast.noteSaved'));
      setNote('');
      await onNoteSaved();
      onClose();
    } catch (e: any) {
      toast.error(e?.message || t('fu.toast.failed'));
    } finally {
      setSaving(false);
    }
  };

  const quickDates: [string, string][] = [
    [t('fu.snz.tomorrow'), addDays(today, 1)],
    [t('fu.snz.3d'), addDays(today, 3)],
    [t('fu.snz.week'), addDays(today, 7)],
  ];

  const rowCls =
    'flex w-full items-center gap-3 rounded-[10px] px-3 py-3 text-start text-sm font-medium text-foreground transition-colors hover:bg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-lime-400';

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label={fu.contactName}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <button type="button" aria-label={t('fu.close')} onClick={onClose} className="absolute inset-0 bg-black/40" tabIndex={-1} />
      <aside className="fixed inset-x-0 bottom-0 flex max-h-[85vh] flex-col rounded-t-[18px] border-t border-border bg-card shadow-2xl sm:inset-x-auto sm:inset-y-0 sm:end-0 sm:max-h-none sm:w-full sm:max-w-md sm:rounded-none sm:border-s sm:border-t-0">
        <header className="flex items-start justify-between gap-3 border-b border-border p-4">
          <div className="min-w-0">
            <p className="truncate text-base font-bold text-foreground">{fu.contactName}</p>
            {fu.leadStatus && <p className="truncate text-xs text-muted-foreground">{fu.leadStatus}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('fu.close')}
            className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X size={18} />
          </button>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          {mode === 'menu' && (
            <div className="space-y-1">
              <button type="button" className={rowCls} onClick={() => onMode('snooze')}>
                <AlarmClock size={18} className="text-muted-foreground" /> <span className="flex-1">{t('fu.snooze')}</span>
                <ChevronRight size={16} className="text-muted-foreground rtl:rotate-180" />
              </button>
              <button type="button" className={rowCls} onClick={() => onMode('note')}>
                <StickyNote size={18} className="text-muted-foreground" /> <span className="flex-1">{t('fu.addNote')}</span>
                <ChevronRight size={16} className="text-muted-foreground rtl:rotate-180" />
              </button>
              {open && (
                <button type="button" disabled={busy} className={`${rowCls} disabled:opacity-50`} onClick={onDone}>
                  <CheckCheck size={18} className="text-emerald-600" /> <span className="flex-1">{t('fu.markDone')}</span>
                </button>
              )}
              <button type="button" className={rowCls} onClick={onEdit}>
                <Pencil size={18} className="text-muted-foreground" /> <span className="flex-1">{t('fu.edit')}</span>
              </button>
              <button type="button" className={`${rowCls} text-red-600 dark:text-red-400`} onClick={onDelete}>
                <Trash2 size={18} /> <span className="flex-1">{t('fu.delete')}</span>
              </button>
            </div>
          )}

          {mode === 'message' && (
            <>
              <div className="inline-flex rounded-lg border border-border p-0.5" role="group" aria-label="Language">
                {(['ar', 'en'] as Lang[]).map((l) => (
                  <button
                    key={l}
                    type="button"
                    aria-pressed={lang === l}
                    onClick={() => {
                      setTouched(false);
                      setLang(l);
                    }}
                    className={`rounded-md px-2.5 py-1 text-xs font-semibold uppercase ${
                      lang === l ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {l === 'ar' ? 'عربي' : 'EN'}
                  </button>
                ))}
              </div>
              <textarea
                className="input-base min-h-[140px] w-full resize-y text-sm"
                dir={lang === 'ar' ? 'rtl' : 'ltr'}
                value={text}
                onChange={(e) => {
                  setTouched(true);
                  setText(e.target.value);
                }}
                aria-label={t('fu.whatsapp')}
              />
              <div className="flex gap-2">
                <a
                  href={phone ? waLink(phone, text) : undefined}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-disabled={!phone}
                  className={`btn-primary flex flex-1 items-center justify-center gap-1.5 text-sm ${phone ? '' : 'pointer-events-none opacity-50'}`}
                >
                  <MessageCircle size={15} />
                  {t('fu.msg.send')}
                </a>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(text).then(
                      () => toast.success(t('fu.msg.copied')),
                      () => toast.error(t('fu.toast.failed'))
                    );
                  }}
                  className="btn-secondary flex items-center gap-1.5 text-sm"
                >
                  <Copy size={14} />
                  {t('fu.msg.copy')}
                </button>
              </div>
              {!phone && <p className="text-xs text-red-500">{t('fu.msg.noPhone')}</p>}
            </>
          )}

          {mode === 'note' && (
            <>
              <textarea
                className="input-base min-h-[140px] w-full resize-y text-sm"
                placeholder={t('fu.note.placeholder')}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                aria-label={t('fu.addNote')}
                autoFocus
              />
              <button
                type="button"
                disabled={!note.trim() || saving}
                onClick={saveNote}
                className="btn-primary w-full text-sm disabled:opacity-50"
              >
                {saving ? t('fu.saving') : t('fu.note.save')}
              </button>
            </>
          )}

          {mode === 'snooze' && (
            <>
              <div>
                <div className="mb-2 flex flex-wrap gap-2">
                  {quickDates.map(([label, d]) => (
                    <button
                      key={d}
                      type="button"
                      aria-pressed={date === d}
                      onClick={() => setDate(d)}
                      className={`rounded-full border px-3 py-1.5 text-xs font-semibold ${
                        date === d ? 'border-primary bg-primary text-primary-foreground' : 'border-border text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input type="date" className="input-base" value={date} min={today} onChange={(e) => setDate(e.target.value)} aria-label="Date" />
                  <input type="time" className="input-base" value={time} onChange={(e) => setTime(e.target.value)} aria-label="Time" />
                </div>
              </div>
              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-muted-foreground">{t('fu.snz.reason')}</span>
                <select className="input-base w-full" value={reasonKey} onChange={(e) => setReasonKey(e.target.value)}>
                  <option value="" />
                  {['fu.snz.r1', 'fu.snz.r2', 'fu.snz.r3', 'fu.snz.r4'].map((k) => (
                    <option key={k} value={k}>
                      {t(k)}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                disabled={busy || !date}
                onClick={() => onSnooze(date, time || '10:00', reasonKey ? t(reasonKey) : '')}
                className="btn-primary w-full text-sm disabled:opacity-50"
              >
                {busy ? t('fu.saving') : t('fu.snz.save', { date })}
              </button>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
