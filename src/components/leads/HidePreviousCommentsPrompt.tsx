'use client';
import React, { useState } from 'react';
import { EyeOff, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import Modal from '@/components/ui/Modal';
import { createClient } from '@/lib/supabase/client';

/**
 * Asked after an admin/manager reassigns lead(s): "Hide previous comments from the new agent?"
 * Yes → the database stores hide_previous_comments + reassigned_at on the new agent's assignment, and the
 * lead_comments read rule (RLS) then shows that agent only comments written after the reassign. Admins and managers
 * still see the full history; nothing is deleted. No → nothing changes (the new agent sees the full history).
 */
export default function HidePreviousCommentsPrompt({
  leadIds,
  onDone,
}: {
  leadIds: string[] | null;
  onDone: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const open = !!leadIds && leadIds.length > 0;

  const answer = async (hide: boolean) => {
    if (!leadIds) return;
    if (!hide) {
      onDone();
      return;
    }
    setSaving(true);
    const { data, error } = await createClient().rpc('set_reassign_comment_visibility', {
      p_lead_ids: leadIds,
      p_hide: true,
    });
    setSaving(false);
    if (error) {
      toast.error(error.message || 'Could not hide the previous comments');
      return;
    }
    toast.success(
      `Previous comments hidden from the new agent on ${Number(data) || leadIds.length} lead${(Number(data) || leadIds.length) === 1 ? '' : 's'}`
    );
    onDone();
  };

  return (
    <Modal open={open} onClose={() => !saving && onDone()} title="Hide previous comments?" size="sm">
      <div className="space-y-4">
        <div className="flex gap-3">
          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-amber-600">
            <EyeOff size={17} />
          </span>
          <p className="text-sm text-foreground">
            Hide previous comments from the new agent?
            <span className="mt-1 block text-xs text-muted-foreground">
              {leadIds && leadIds.length > 1 ? `${leadIds.length} leads. ` : ''}
              The new agent will only see comments added from now on. Admins and managers still see the full history.
              Nothing is deleted.
            </span>
          </p>
        </div>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={() => void answer(false)}
            className="h-10 rounded-lg border border-border px-4 text-sm font-medium hover:bg-muted disabled:opacity-60"
          >
            No, show all
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void answer(true)}
            className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-60"
          >
            {saving && <Loader2 size={14} className="animate-spin" />}
            Yes, hide
          </button>
        </div>
      </div>
    </Modal>
  );
}
