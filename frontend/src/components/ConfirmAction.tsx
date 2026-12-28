import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useToast } from './Toast.tsx';

interface Action {
  title: string;
  detail: string;
  accept: string;
  run: () => Promise<unknown>;
}

const ConfirmContext = createContext<((action: Action) => void) | null>(null);

export function useConfirmAction() {
  const confirm = useContext(ConfirmContext);
  if (!confirm) throw new Error('Missing ConfirmProvider');
  return confirm;
}

// Keep the target and its action together. Changing the selection or switching
// pages must never transfer confirmation to a different row.
export function ConfirmProvider({ children, scope }: { children: ReactNode; scope: string }) {
  const [action, setAction] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const { pushToast } = useToast();

  useLayoutEffect(() => {
    if (action) dialog.current?.showModal();
    else dialog.current?.close();
  }, [action]);

  useLayoutEffect(() => { setAction(null); }, [scope]);

  const execute = async () => {
    if (!action || busy) return;
    setBusy(true);
    try {
      await action.run();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setAction(null);
    }
  };

  return (
    <ConfirmContext.Provider value={(next) => { if (!busy) setAction(next); }}>
      {children}
      <dialog
        ref={dialog}
        role="alertdialog"
        aria-label={action?.title}
        aria-describedby="confirm-action-detail"
        aria-busy={busy}
        onCancel={(e) => {
          e.preventDefault();
          if (!busy) setAction(null);
        }}
        className="m-auto max-h-[90dvh] w-[min(30rem,92vw)] overflow-y-auto rounded-xl border border-line bg-panel p-5 text-ink shadow-2xl backdrop:bg-black/45"
      >
        <h3 className="text-base font-semibold">{action?.title}</h3>
        <p id="confirm-action-detail" className="mt-2 whitespace-pre-line text-sm leading-relaxed break-words text-ink-2">
          {action?.detail}
        </p>
        <div className="mt-5 flex justify-end gap-2 text-sm">
          <button type="button" disabled={busy} onClick={() => setAction(null)}
            className="rounded-md border border-line-strong px-3 py-2 hover:bg-well disabled:opacity-50">
            取消
          </button>
          <button type="button" disabled={busy} onClick={execute}
            className="rounded-md bg-danger px-3 py-2 font-medium text-white disabled:opacity-60">
            {busy ? '处理中…' : action?.accept}
          </button>
        </div>
      </dialog>
    </ConfirmContext.Provider>
  );
}
