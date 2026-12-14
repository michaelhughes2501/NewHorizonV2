import React, { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, X } from 'lucide-react';

/*
 * In-page replacements for the browser's alert(), confirm() and prompt().
 *
 *   const { toast, confirm, compose } = useFeedback();
 *   toast('Kite sent.');                                  // short outcome message
 *   toast('Could not delete that.', 'error');
 *   if (!(await confirm({ title: 'Delete this entry?', danger: true }))) return;
 *   const text = await compose({ title: 'Message Sam', label: 'Message' }); // string | null
 *
 * Toasts are announced to screen readers. The dialog is a native <dialog>
 * opened with showModal(), so focus stays inside it and Esc cancels.
 */

type Tone = 'success' | 'error';
type Toast = { id: number; message: string; tone: Tone };

export type ConfirmOptions = {
  title: string;
  body?: string;
  confirmLabel?: string;
  /** Red confirm button; Cancel gets focus first so Enter can't destroy by accident. */
  danger?: boolean;
};

export type ComposeOptions = {
  title: string;
  label: string;
  placeholder?: string;
  confirmLabel?: string;
  maxLength?: number;
};

type Pending = { id: number } & (
  | { kind: 'confirm'; opts: ConfirmOptions; resolve: (ok: boolean) => void }
  | { kind: 'compose'; opts: ComposeOptions; resolve: (text: string | null) => void }
);

type FeedbackApi = {
  toast: (message: string, tone?: Tone) => void;
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
  compose: (opts: ComposeOptions) => Promise<string | null>;
};

const FeedbackContext = createContext<FeedbackApi | null>(null);

const TOAST_MS: Record<Tone, number> = { success: 4000, error: 7000 };
const MAX_TOASTS = 3;

/** Message to show when a request failed, preferring the server's own wording. */
export async function errorMessage(r: Response, fallback: string): Promise<string> {
  const d = await r.json().catch(() => null);
  return d && typeof d.error === 'string' && d.error ? d.error : fallback;
}

export function FeedbackProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [pending, setPending] = useState<Pending | null>(null);
  const nextId = useRef(0);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setToasts(p => p.filter(t => t.id !== id));
  }, []);

  const toast = useCallback((message: string, tone: Tone = 'success') => {
    const id = ++nextId.current;
    setToasts(p => [...p, { id, message, tone }].slice(-MAX_TOASTS));
    timers.current.set(id, setTimeout(() => dismiss(id), TOAST_MS[tone]));
  }, [dismiss]);

  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  // A new dialog request cancels one that is still open, so no promise is left hanging.
  const dialogId = useRef(0);
  // The element that had focus when the dialog was asked for, so focus can go back to it.
  const opener = useRef<HTMLElement | null>(null);
  type Request = Pending extends infer P ? (P extends Pending ? Omit<P, 'id'> : never) : never;
  const open = useCallback((req: Request) => {
    const next = { ...req, id: ++dialogId.current } as Pending;
    if (!document.querySelector('dialog[open]')) opener.current = document.activeElement as HTMLElement | null;
    setPending(prev => {
      if (prev) prev.kind === 'confirm' ? prev.resolve(false) : prev.resolve(null);
      return next;
    });
  }, []);

  const confirm = useCallback((opts: ConfirmOptions) =>
    new Promise<boolean>(resolve => open({ kind: 'confirm', opts, resolve })), [open]);

  const compose = useCallback((opts: ComposeOptions) =>
    new Promise<string | null>(resolve => open({ kind: 'compose', opts, resolve })), [open]);

  // Runs after the dialog has left the page, when the rest of it is focusable again.
  useEffect(() => {
    if (pending) return;
    const el = opener.current;
    opener.current = null;
    if (el && el.isConnected) el.focus();
  }, [pending]);

  const api = useMemo<FeedbackApi>(() => ({ toast, confirm, compose }), [toast, confirm, compose]);

  const finish = (value: boolean | string | null) => {
    if (!pending) return;
    if (pending.kind === 'confirm') pending.resolve(value === true);
    else pending.resolve(typeof value === 'string' ? value : null);
    setPending(null);
  };

  return (
    <FeedbackContext.Provider value={api}>
      {children}
      {pending && <FeedbackDialog key={pending.id} pending={pending} onDone={finish} />}
      <ToastRegion toasts={toasts} onDismiss={dismiss} />
    </FeedbackContext.Provider>
  );
}

export function useFeedback(): FeedbackApi {
  const ctx = useContext(FeedbackContext);
  if (!ctx) throw new Error('useFeedback must be used inside <FeedbackProvider>');
  return ctx;
}

// ─── Toasts ────────────────────────────────────────────────────────────────────

function ToastRegion({ toasts, onDismiss }: { toasts: Toast[]; onDismiss: (id: number) => void }) {
  // Both live regions stay mounted so screen readers announce what is added to them.
  // role="alert" is already assertive, so it gets no aria-live of its own.
  const region = (tone: Tone) => (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      aria-live={tone === 'error' ? undefined : 'polite'}
      data-toast-region={tone}
      // Spacing between the two regions only when the error one has messages.
      className="flex flex-col gap-2 [[data-toast-region=error]:not(:empty)+&]:mt-2"
    >
      {toasts.filter(t => t.tone === tone).map(t => (
        <div
          key={t.id}
          className={
            'pointer-events-auto flex w-full items-start gap-3 rounded-xl border px-4 py-3 text-sm shadow-2xl backdrop-blur-md ' +
            'animate-[rise_var(--duration-slow)_var(--ease-out-soft)_both] ' +
            (tone === 'error'
              ? 'border-red-500/30 bg-red-950/85 text-red-100'
              : 'border-line bg-surface/90 text-ink')
          }
        >
          {tone === 'error'
            ? <AlertTriangle size={16} aria-hidden className="mt-0.5 shrink-0 text-red-300" />
            : <CheckCircle2 size={16} aria-hidden className="mt-0.5 shrink-0 text-accent-ink" />}
          <p className="flex-1 leading-snug">{t.message}</p>
          <button
            onClick={() => onDismiss(t.id)}
            aria-label="Dismiss message"
            className="-m-1 shrink-0 rounded-md p-1 text-ink-3 transition-colors hover:text-ink"
          >
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );

  return (
    <div className="pointer-events-none fixed inset-x-4 bottom-4 z-[60] flex flex-col items-stretch sm:left-auto sm:right-6 sm:bottom-6 sm:w-96">
      {region('error')}
      {region('success')}
    </div>
  );
}

// ─── Dialog ────────────────────────────────────────────────────────────────────

const btn = 'rounded-xl px-4 py-2.5 text-sm font-semibold transition-[color,background-color,border-color,transform] active:scale-[0.97] disabled:opacity-50 disabled:active:scale-100';

function FeedbackDialog({ pending, onDone }: { pending: Pending; onDone: (v: boolean | string | null) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState('');
  const titleId = useId();
  const bodyId = useId();
  const fieldId = useId();

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);

  const cancel = () => onDone(pending.kind === 'confirm' ? false : null);
  const isCompose = pending.kind === 'compose';
  const danger = pending.kind === 'confirm' && pending.opts.danger;
  const trimmed = text.trim();

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isCompose) { if (trimmed) onDone(trimmed); }
    else onDone(true);
  };

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={pending.kind === 'confirm' && pending.opts.body ? bodyId : undefined}
      onCancel={e => { e.preventDefault(); cancel(); }}
      onClick={e => { if (e.target === ref.current) cancel(); }}
      className={
        'm-auto w-[min(28rem,calc(100vw-2rem))] rounded-2xl border border-line bg-surface p-0 text-ink shadow-2xl ' +
        'backdrop:bg-black/60 backdrop:backdrop-blur-sm animate-[rise_var(--duration-slow)_var(--ease-out-soft)_both]'
      }
    >
      <form onSubmit={submit} className="space-y-4 p-6">
        <h2 id={titleId} className="text-lg font-semibold text-ink">{pending.opts.title}</h2>

        {pending.kind === 'confirm' && pending.opts.body && (
          <p id={bodyId} className="text-sm leading-relaxed text-ink-2">{pending.opts.body}</p>
        )}

        {pending.kind === 'compose' && (
          <div>
            <label htmlFor={fieldId} className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-2">
              {pending.opts.label}
            </label>
            <textarea
              id={fieldId}
              autoFocus
              required
              rows={4}
              value={text}
              maxLength={pending.opts.maxLength}
              placeholder={pending.opts.placeholder}
              onChange={e => setText(e.target.value)}
              onKeyDown={e => {
                // Ctrl/Cmd+Enter sends, like the other message boxes in the app.
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); if (trimmed) onDone(trimmed); }
              }}
              className="w-full resize-y rounded-xl border border-line bg-surface-2 px-4 py-3 text-sm text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            />
          </div>
        )}

        <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
          <button type="button" onClick={cancel} autoFocus={!!danger} className={`${btn} border border-line text-ink-2 hover:bg-surface-3`}>
            Cancel
          </button>
          <button
            type="submit"
            autoFocus={pending.kind === 'confirm' && !danger}
            disabled={isCompose && !trimmed}
            className={`${btn} ${danger ? 'bg-red-600 text-white hover:bg-red-700' : 'bg-accent text-white hover:bg-accent-strong'}`}
          >
            {pending.opts.confirmLabel ?? (isCompose ? 'Send' : 'Confirm')}
          </button>
        </div>
      </form>
    </dialog>
  );
}
