'use client';

import React from 'react';
import { Upload, Keyboard, X, GitBranch, Plug, ArrowRight } from 'lucide-react';
import { useTranslation } from '@/hooks/useTranslation';

interface EmptyStateProps {
  onLoadDemo: () => void;
  isLoadingDemo?: boolean;
  onUploadClick: () => void;
  onShowDecisionLog: () => void;
  onConnectMcp: () => void;
  onShowShortcuts: () => void;
  onDismiss?: () => void;
}

export default function EmptyState({
  onLoadDemo,
  isLoadingDemo = false,
  onUploadClick,
  onShowDecisionLog,
  onConnectMcp,
  onShowShortcuts,
  onDismiss,
}: EmptyStateProps) {
  const { t } = useTranslation();

  const guide = [
    { icon: Plug, label: t('empty.guide_mcp'), how: t('empty.guide_mcp_how'), onClick: onConnectMcp },
    { icon: GitBranch, label: t('empty.guide_log'), how: t('empty.guide_log_how'), onClick: onShowDecisionLog },
  ];

  return (
    <section aria-labelledby="empty-heading" className="mx-auto w-full max-w-2xl pt-3 sm:pt-8">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 id="empty-heading" className="text-lg font-semibold tracking-tight text-white sm:text-xl">{t('empty.title')}</h2>
          <p className="mt-1 text-sm leading-relaxed text-slate-300">{t('empty.subtitle')}</p>
        </div>
        {onDismiss && (
          <button type="button" onClick={onDismiss} data-testid="empty-dismiss"
            aria-label={t('empty.close_welcome')} title={t('empty.close_hint')}
            className="shrink-0 rounded-md p-1.5 text-slate-400 hover:bg-white/10 hover:text-white focus-visible:ring-2 focus-visible:ring-cyan-400">
            <X className="h-4 w-4" />
          </button>
        )}
      </div>
      <button type="button" onClick={onUploadClick} data-testid="empty-import"
        className="mt-4 flex w-full items-center gap-3 rounded-xl border border-cyan-500/35 bg-cyan-950/35 p-3 text-left hover:border-cyan-400 hover:bg-cyan-900/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 sm:p-4">
        <Upload className="h-5 w-5 shrink-0 text-cyan-300" />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-cyan-100 sm:text-base">{t('empty.upload_primary')}</span>
          <span className="mt-1 block text-xs leading-relaxed text-slate-300">{t('empty.upload_primary_hint')}</span>
        </span>
        <ArrowRight className="h-4 w-4 shrink-0 text-cyan-300" />
      </button>

      <div className="mt-4 grid gap-1 sm:grid-cols-2 sm:gap-3">
        {guide.map(({ icon: Icon, label, how, onClick }) => (
          <button type="button" key={label} onClick={onClick}
            className="flex items-start gap-3 rounded-lg p-3 text-left hover:bg-white/5 focus-visible:ring-2 focus-visible:ring-cyan-400">
            <Icon className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
            <span>
              <span className="block text-sm font-medium text-white">{label}</span>
              <span className="mt-1 block text-xs leading-relaxed text-slate-400">{how}</span>
            </span>
          </button>
        ))}
      </div>

      <details className="mt-4 border-t border-white/10 pt-3 text-xs text-slate-400">
        <summary className="cursor-pointer py-1.5 hover:text-white">{t('empty.sample_question')}</summary>
        <p id="empty-demo-disclosure" className="mt-1 leading-relaxed">{t('empty.demo_disclosure')}</p>
        <button type="button" onClick={onLoadDemo} disabled={isLoadingDemo} aria-describedby="empty-demo-disclosure"
          className="inline-flex min-h-9 items-center gap-2 text-cyan-300 hover:underline disabled:cursor-wait disabled:opacity-60">
          {isLoadingDemo && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-cyan-400 border-t-transparent" aria-hidden="true" />}
          {t(isLoadingDemo ? 'empty.generating_vectors' : 'empty.load_demo_optional')}
        </button>
      </details>
      <button type="button" onClick={onShowShortcuts} className="mt-2 flex items-center gap-2 py-2 text-xs text-slate-400 hover:text-cyan-300">
        <Keyboard className="h-3.5 w-3.5" />
        {t('empty.docs')}
      </button>
    </section>
  );
}
