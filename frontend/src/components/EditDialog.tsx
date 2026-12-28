import {
  createContext, useContext, useEffect, useLayoutEffect, useRef,
  type ComponentPropsWithoutRef, type ReactNode,
} from 'react';

const CloseContext = createContext<(() => void) | null>(null);

export function CloseEditDialog(props: Omit<ComponentPropsWithoutRef<'button'>, 'onClick'>) {
  const close = useContext(CloseContext);
  return <button {...props} type="button" onClick={close ?? undefined} />;
}

export function useUnsavedWarning(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [enabled]);
}

interface Props {
  label: string;
  drawer?: boolean;
  dirty?: boolean;
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
}

// A drag that starts in an input and ends outside produces a click on the
// common ancestor. Only an explicit close control or Escape should dismiss.
export function EditDialog({ label, drawer, dirty, busy, onClose, children }: Props) {
  useUnsavedWarning(Boolean(dirty || busy));
  const panel = useRef<HTMLDivElement>(null);
  const confirm = useRef<HTMLDialogElement>(null);
  const requestClose = () => {
    if (busy) return;
    if (dirty) confirm.current?.showModal();
    else onClose();
  };

  useLayoutEffect(() => {
    const trigger = document.activeElement;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    panel.current?.focus({ preventScroll: true });
    return () => {
      document.body.style.overflow = previous;
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  return (
    <div
      ref={panel}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      aria-busy={busy}
      tabIndex={-1}
      className={`fixed inset-0 z-50 flex bg-black/45 backdrop-blur-[1px] outline-none ${
        drawer ? 'justify-end' : 'items-center justify-center p-4'
      }`}
      onMouseDown={(e) => { if (e.target === e.currentTarget) e.preventDefault(); }}
      onKeyDown={(e) => {
        if (confirm.current?.open || e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          if (!e.repeat) requestClose();
        }
        if (e.key === 'Tab') {
          const controls = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(
            'input, select, textarea, button, a[href], [tabindex]'
          )).filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length);
          const first = controls[0];
          const last = controls.at(-1);
          if (!first || e.target === e.currentTarget || (e.shiftKey ? e.target === first : e.target === last)) {
            e.preventDefault();
            (e.shiftKey ? last : first)?.focus();
          }
        }
      }}
    >
      <CloseContext.Provider value={requestClose}>{children}</CloseContext.Provider>
      <dialog
        ref={confirm}
        role="alertdialog"
        aria-label="放弃未保存的更改？"
        className="m-auto w-[min(24rem,90vw)] rounded-xl border border-line bg-panel p-5 text-ink shadow-2xl backdrop:bg-black/45"
      >
        <h3 className="text-base font-semibold">放弃未保存的更改？</h3>
        <p className="mt-2 text-sm text-ink-2">放弃后，本次输入的内容将丢失。</p>
        <div className="mt-5 flex justify-end gap-2 text-sm">
          <button type="button" className="rounded-md border border-line-strong px-3 py-2 hover:bg-well"
            onClick={() => confirm.current?.close()}>继续编辑</button>
          <button type="button" className="rounded-md bg-danger px-3 py-2 font-medium text-white"
            onClick={onClose}>放弃更改</button>
        </div>
      </dialog>
    </div>
  );
}
