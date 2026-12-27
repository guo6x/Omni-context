"use client";

import { X, Keyboard } from "lucide-react";
import { useTranslation } from "@/hooks/useTranslation";
import ModalDialog from "./ModalDialog";

interface KeyboardShortcut {
  id: string;
  key: string;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  description: string;
  global: boolean;
}

interface ShortcutsHelpProps {
  shortcuts: KeyboardShortcut[];
  onClose: () => void;
}

function formatKey(shortcut: KeyboardShortcut) {
  const keys = [];
  if (shortcut.ctrl) keys.push("Ctrl");
  if (shortcut.shift) keys.push("Shift");
  if (shortcut.alt) keys.push("Alt");
  keys.push(shortcut.key.toUpperCase());
  return keys.join("+");
}

export default function ShortcutsHelp({ shortcuts, onClose }: ShortcutsHelpProps) {
  const { t } = useTranslation();
  const groups = [
    { title: t('shortcuts.global'), items: shortcuts.filter(s => s.global) },
    { title: t('shortcuts.in_app'), items: shortcuts.filter(s => !s.global) },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 sm:p-5"
      onClick={onClose}
      onKeyDown={(event) => {
        // Keep the command bar behind this dialog from taking focus.
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <ModalDialog active titleId="shortcuts-title" onDismiss={onClose}
        className="flex max-h-full w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#0a0b12] text-slate-100 shadow-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-3 sm:px-5">
          <h2 id="shortcuts-title" className="flex items-center gap-2 text-base font-semibold">
            <Keyboard aria-hidden="true" className="h-5 w-5 text-cyan-400" />
            {t('shortcuts.help')}
          </h2>
          <button type="button" aria-label={t('settings.close')} onClick={onClose}
            className="rounded-lg p-2 text-slate-400 hover:bg-white/10 hover:text-white focus-visible:outline-cyan-400">
            <X aria-hidden="true" className="h-5 w-5" />
          </button>
        </div>
        <div tabIndex={0} role="region" aria-labelledby="shortcuts-title"
          className="min-h-0 space-y-5 overflow-y-auto overscroll-contain p-4 focus-visible:outline-offset-[-2px] focus-visible:outline-cyan-500 sm:p-5">
          {groups.map(({ title, items }) => items.length > 0 && (
            <section key={title}>
              <h3 className="mb-1 text-sm font-medium text-cyan-300">{title}</h3>
              <dl className="divide-y divide-white/5">
                {items.map(shortcut => (
                  <div key={shortcut.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-2.5">
                    <dt className="min-w-0 flex-[1_1_11rem] text-sm leading-5 text-slate-200">{shortcut.description}</dt>
                    <dd className="max-w-full">
                      <kbd className="block rounded-md border border-white/10 bg-white/5 px-2 py-1 font-mono text-xs text-slate-100 [overflow-wrap:anywhere]">
                        {formatKey(shortcut)}
                      </kbd>
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
        <p className="shrink-0 border-t border-white/10 px-4 py-3 text-xs text-slate-400 sm:px-5">
          {t('shortcuts.help_keys')}
        </p>
      </ModalDialog>
    </div>
  );
}
