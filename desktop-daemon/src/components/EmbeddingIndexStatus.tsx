'use client';

import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { useTranslation } from '@/hooks/useTranslation';

type IndexStatus = {
  state: 'ready' | 'needs_rebuild' | 'interrupted' | 'rebuilding' | 'unavailable';
  dimensions?: { entities: number; assertions: number; target: number };
  progress?: { phase: 'entities' | 'assertions' | 'archives'; done: number; total: number };
  localRebuild: boolean;
};

interface Props {
  index: IndexStatus;
  modelReady: boolean;
  refresh: () => Promise<void>;
}

export default function EmbeddingIndexStatus({ index, modelReady, refresh }: Props) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const { dimensions, state, progress } = index;
  const busy = pending || state === 'rebuilding';
  const canRebuild = modelReady && index.localRebuild && (state === 'needs_rebuild' || state === 'interrupted');

  useEffect(() => {
    if (!busy) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await refresh();
      if (active) timer = setTimeout(poll, 3000);
    };
    timer = setTimeout(poll, 1500);
    return () => { active = false; clearTimeout(timer); };
  }, [busy, refresh]);

  async function rebuild() {
    if (busy || !canRebuild || !confirming) return;
    setConfirming(false);
    setError('');
    setPending(true);
    try {
      const response = await apiFetch('/api/admin/embedding/rebuild', {
        method: 'POST', body: JSON.stringify({ confirm: true, localOnly: true }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        if (body.error !== 'EMBEDDING_REBUILD_IN_PROGRESS') {
          setError(body.error === 'EMBEDDING_SOURCE_CHANGED' ? 'index_changed' : 'index_failed');
        }
      }
    } catch {
      // The server may still be working. Only re-read its status, never replay a POST.
      setError('index_check_again');
    } finally {
      await refresh();
      setPending(false);
    }
  }

  if (!busy && state === 'ready' && dimensions) {
    return <p className="mt-2 text-xs text-gray-300" role="status">
      {t('settings.index_ready').replace('{n}', String(dimensions.target))}
    </p>;
  }

  const running = progress?.total
    ? t('settings.index_' + progress.phase)
      + ' ' + progress.done + ' / ' + progress.total
    : t('settings.index_starting');
  const description = state === 'unavailable' || !dimensions ? t('settings.index_unavailable')
    : state === 'interrupted' ? t('settings.index_interrupted')
    : dimensions.entities !== dimensions.target || dimensions.assertions !== dimensions.target
      ? t('settings.index_legacy').replace('{old}', String(dimensions.entities !== dimensions.target ? dimensions.entities : dimensions.assertions))
        .replace('{n}', String(dimensions.target))
      : t('settings.index_incomplete');

  return <div className="mt-3 border-t border-white/10 pt-3 text-xs leading-relaxed">
    {busy ? <div role="status" className="text-cyan-300">
      <div className="flex items-center gap-2">
        <RefreshCw aria-hidden className="h-3.5 w-3.5 shrink-0 animate-spin" />
        {running}
      </div>
      {progress && progress.total > 0 && <progress value={progress.done} max={progress.total}
        aria-label={running} className="mt-2 block h-1 w-full accent-cyan-400" />}
      <p className="mt-1 text-gray-400">{t('settings.index_running')}</p>
    </div> : <>
      <p role="status" className="text-amber-300">{description}</p>
      {error && <p role="alert" className="mt-1 text-amber-200">{t('settings.' + error)}</p>}
      {canRebuild && (confirming ? <>
        <p className="mt-2 text-gray-300">{t('settings.index_confirm_detail')}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" className="rounded-md bg-cyan-700 px-3 py-1.5 text-white hover:bg-cyan-600"
            onClick={rebuild}>{t('settings.index_confirm')}</button>
          <button type="button" className="rounded-md px-3 py-1.5 text-gray-200 hover:bg-white/10"
            onClick={() => setConfirming(false)}>{t('settings.index_cancel')}</button>
        </div>
      </> : <button type="button" className="mt-2 rounded-md border border-cyan-700 px-3 py-1.5 text-cyan-300 hover:bg-cyan-900/40"
        onClick={() => setConfirming(true)}>
        {t(state === 'interrupted' ? 'settings.index_resume' : 'settings.index_rebuild')}
      </button>)}
      {!canRebuild && state !== 'unavailable' && <p className="mt-1 text-gray-400">{t('settings.index_model_required')}</p>}
    </>}
  </div>;
}
