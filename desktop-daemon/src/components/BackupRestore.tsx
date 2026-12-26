'use client';

import { useRef, useState } from 'react';
import { useTranslation } from '@/hooks/useTranslation';
import { apiFetch } from '@/lib/api-client';
import ModalDialog from './ModalDialog';

type Mode = 'merge' | 'replace';
type Preview = {
  name: string;
  payload: Record<string, unknown>;
  exportedAt: string;
  entries: number;
  discussions: number;
};

// The desktop Brain accepts up to 45 MiB including the selected restore mode.
const MAX_BYTES = 45 * 1024 * 1024;

async function previewFile(file: File): Promise<Preview> {
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
  const data = JSON.parse(raw);
  if (![1, 2].includes(data?.version) || typeof data.exportedAt !== 'string'
    || !Number.isFinite(Date.parse(data.exportedAt))) throw new Error('Invalid backup');
  const lists = ['entities', 'relationships', 'coreMemory', 'archivalMemory', 'notifications'];
  if (data.version === 2) lists.push('discussions', 'assertions', 'appMeta', 'ingestionDocuments',
    'ingestionChunks', 'entityMergeCandidates', 'entityMergeAudit', 'assertionConflictAudit',
    'behaviorEvents', 'proactiveInsights');
  if (lists.some(key => !Array.isArray(data[key]))) throw new Error('Incomplete backup');
  return {
    name: file.name, payload: data, exportedAt: data.exportedAt,
    entries: data.entities.length, discussions: data.discussions?.length ?? 0,
  };
}

export default function BackupRestore({ disabled, onRestored }: { disabled: boolean; onRestored: () => void }) {
  const { t, language } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [replace, setReplace] = useState(false);
  const [backedUp, setBackedUp] = useState(false);
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);

  async function select(file?: File) {
    if (!file || inFlight.current || disabled) return;
    setNotice(null);
    if (file.size > MAX_BYTES) {
      setNotice({ text: t('settings.backup_large'), error: true });
      return;
    }
    setReading(true);
    try {
      setPreview(await previewFile(file));
      setReplace(false);
      setBackedUp(false);
    } catch {
      setNotice({ text: t('toast.invalid_backup_json'), error: true });
    } finally {
      setReading(false);
    }
  }

  function dismiss() {
    if (!inFlight.current) setPreview(null);
  }

  async function restore(mode: Mode) {
    if (!preview || inFlight.current || disabled || (mode === 'replace' && (!replace || !backedUp))) return;
    // A mode field embedded in a file never determines the user's choice.
    const body = JSON.stringify({ ...preview.payload, mode });
    if (new Blob([body]).size > MAX_BYTES) {
      dismiss();
      setNotice({ text: t('settings.backup_large'), error: true });
      return;
    }
    inFlight.current = true;
    setSaving(true);
    try {
      const response = await apiFetch('/api/admin/import', {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(120000),
      });
      if (response.status === 400) {
        setNotice({ text: t('toast.invalid_backup_json'), error: true });
        return;
      }
      if (!response.ok) throw new Error('Unconfirmed restore');
      const result = await response.json();
      if (result?.mode !== mode || !Number.isSafeInteger(result.imported?.entities) || result.imported.entities < 0) {
        throw new Error('Missing restore receipt');
      }
      setNotice({ text: t('toast.restore_success').replace('{mode}', t('settings.restore_' + mode))
        .replace('{count}', String(result.imported.entities)), error: false });
      onRestored();
    } catch {
      // A lost response may follow a committed write. Never replay it.
      setNotice({ text: t('toast.restore_failed'), error: true });
    } finally {
      inFlight.current = false;
      setSaving(false);
      setPreview(null);
    }
  }

  return (
    <div className="p-4 bg-black/20 rounded-lg border border-white/10">
      <div className="flex flex-col sm:flex-row sm:items-center gap-3 justify-between">
        <div>
          <h4 className="text-white font-medium">{t('settings.restore')}</h4>
          <p className="text-sm mt-1 text-slate-400">{t('settings.restore_desc')}</p>
        </div>
        <button type="button" ref={trigger} onClick={() => input.current?.click()} disabled={disabled || reading || saving}
          className="shrink-0 px-4 py-2 border border-white/15 rounded-lg text-sm text-slate-200 hover:bg-white/10 disabled:opacity-50">
          {reading || saving ? t('settings.processing') : t('settings.choose_backup')}
        </button>
        <input ref={input} type="file" accept="application/json,.json" className="hidden" data-testid="backup-file"
          onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; void select(file); }} />
      </div>
      {notice && (
        <p data-testid="restore-result" role={notice.error ? 'alert' : 'status'}
          className={'mt-3 text-sm ' + (notice.error ? 'text-amber-200' : 'text-emerald-300')}>{notice.text}</p>
      )}
      {preview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3">
          <ModalDialog active titleId="restore-title" onDismiss={dismiss} returnFocusRef={trigger}
            className="w-full max-w-md max-h-full overflow-y-auto overscroll-contain rounded-xl border border-white/15 bg-[#10121c] p-4 sm:p-6 text-sm text-slate-200 shadow-xl">
            <div className="flex items-center justify-between gap-3">
              <h3 id="restore-title" className="text-base font-semibold text-white">
                {replace ? t('settings.replace_title') : t('settings.restore')}
              </h3>
              <button type="button" ref={cancel} data-testid="restore-cancel" disabled={saving} onClick={dismiss}
                className="rounded px-2 py-1.5 text-slate-200 hover:bg-white/10 disabled:opacity-50">{t('confirm.cancel_text')}</button>
            </div>
            <div className="my-4 rounded-lg bg-black/25 px-3 py-2">
              <p className="break-all font-medium text-white">{preview.name}</p>
              <p className="mt-1 text-xs text-slate-400">{new Date(preview.exportedAt).toLocaleString(language)} · {t('settings.backup_counts')
                .replace('{count}', String(preview.entries)).replace('{discussions}', String(preview.discussions))}</p>
            </div>
            {saving ? <p role="status">{t('settings.restore_pending')}</p> : replace ? (
              <div className="space-y-4">
                <p role="alert" className="leading-relaxed text-amber-200">{t('settings.replace_warning')}</p>
                <label className="flex items-start gap-2 leading-relaxed">
                  <input type="checkbox" className="mt-1" checked={backedUp} onChange={e => setBackedUp(e.target.checked)} />
                  {t('settings.backup_confirm')}
                </label>
                <button type="button" data-testid="restore-confirm-replace" disabled={!backedUp} onClick={() => void restore('replace')}
                  className="w-full rounded-lg bg-red-700 p-2.5 text-white hover:bg-red-600 disabled:opacity-50">{t('settings.replace_confirm')}</button>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="leading-relaxed">{t('settings.merge_hint')}</p>
                <button type="button" data-testid="restore-merge" onClick={() => void restore('merge')}
                  className="w-full rounded-lg bg-cyan-700 p-2.5 text-white hover:bg-cyan-600">{t('settings.restore_merge')}</button>
                <button type="button" data-testid="restore-replace" onClick={() => {
                  // Keep Escape inside the dialog when this button disappears.
                  cancel.current?.focus();
                  setReplace(true);
                }}
                  className="w-full rounded-lg p-2 text-amber-200 hover:bg-white/5">{t('settings.restore_replace')}…</button>
              </div>
            )}
          </ModalDialog>
        </div>
      )}
    </div>
  );
}
