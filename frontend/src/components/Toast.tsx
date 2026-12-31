import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';

export type ToastKind = 'success' | 'error' | 'info';

interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}

interface ToastContextValue {
  pushToast: (kind: ToastKind, message: string) => void;
}

const ToastContext = createContext<ToastContextValue>({
  pushToast: () => {},
});

let nextToastId = 1;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const timersRef = useRef<Map<number, number>>(new Map());

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const t of timers.values()) {
        window.clearTimeout(t);
      }
      timers.clear();
    };
  }, []);

  const dismiss = useCallback((id: number) => {
    const t = timersRef.current.get(id);
    if (t !== undefined) {
      window.clearTimeout(t);
      timersRef.current.delete(id);
    }
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback((kind: ToastKind, message: string) => {
    const id = nextToastId++;
    // Never keep server error strings or destination details in notification history.
    const category =
      message.match(
        /持续超阈值|配置|回执|推送|抓包|报告|通道|模板|挡板|压测|导入|导出|复制|保存|删除|更新|刷新|操作/
      )?.[0] ?? '操作';
    window.dispatchEvent(
      new CustomEvent('smslab:notice', { detail: { id, kind, category, time: Date.now() } })
    );
    setItems((prev) => [...prev.slice(-3), { id, kind, message }]);
    const timerId = window.setTimeout(() => {
      timersRef.current.delete(id);
      setItems((prev) => prev.filter((item) => item.id !== id));
    }, 3200);
    timersRef.current.set(id, timerId);
  }, []);

  return (
    <ToastContext.Provider value={{ pushToast }}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed top-[68px] right-5 z-50 flex w-full max-w-sm flex-col gap-2"
      >
        {items.map((item) => (
          <div
            key={item.id}
            className={`toast-enter pointer-events-auto flex items-center gap-2.5 rounded-[8px] border px-3.5 py-2.5 text-xs font-medium shadow-lg backdrop-blur-sm ${
              item.kind === 'success'
                ? 'border-ok/35 bg-panel/95 text-ink'
                : item.kind === 'error'
                  ? 'border-danger/40 bg-panel/95 text-danger'
                  : 'border-line-strong bg-panel/95 text-ink'
            }`}
          >
            {item.kind === 'success' && (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-ok" />
            )}
            {item.kind === 'error' && (
              <AlertCircle className="h-4 w-4 shrink-0 text-danger" />
            )}
            {item.kind === 'info' && (
              <Info className="h-4 w-4 shrink-0 text-brand" />
            )}
            <span className="min-w-0 flex-1 break-words">{item.message}</span>
            <button
              onClick={() => dismiss(item.id)}
              aria-label="关闭提示"
              className="rounded p-0.5 text-ink-3 hover:bg-well hover:text-ink"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}
