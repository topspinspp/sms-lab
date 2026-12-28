import { useEffect, useState, type ComponentPropsWithoutRef } from 'react';
import { Eye, EyeOff } from 'lucide-react';

// Never substitute a mask for the real form value. Hide on tab switches or
// after a short reveal, including when an input is reused for another record.
export function useReveal(scope = '') {
  const [shown, setShown] = useState<string | null>(null);
  const visible = shown === scope;
  const setVisible = (show: boolean) => setShown(show ? scope : null);
  useEffect(() => { setShown(null); }, [scope]);
  useEffect(() => {
    if (!visible) return;
    const hide = () => setShown(null);
    const timer = window.setTimeout(hide, 15_000);
    window.addEventListener('blur', hide);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('blur', hide);
      document.removeEventListener('visibilitychange', hide);
    };
  }, [visible]);
  return { visible, setVisible };
}

function RevealButton({ label, visible, toggle, disabled }: {
  label: string; visible: boolean; toggle: () => void; disabled?: boolean;
}) {
  const Icon = visible ? EyeOff : Eye;
  return (
    <button type="button" disabled={disabled} onClick={toggle}
      aria-label={(visible ? '隐藏' : '显示') + label} aria-pressed={visible}
      className="shrink-0 rounded p-1.5 text-ink-3 hover:bg-well hover:text-ink disabled:opacity-50">
      <Icon className="h-4 w-4" />
    </button>
  );
}

type Props = Omit<ComponentPropsWithoutRef<'input'>, 'type'> & { label: string };

export function SecretInput({ label, className, disabled, ...props }: Props) {
  const { visible, setVisible } = useReveal();
  return (
    <div className="relative min-w-0" onBlur={(e) => {
      if (!e.currentTarget.contains(e.relatedTarget)) setVisible(false);
    }}>
      <input {...props} type={visible && !disabled ? 'text' : 'password'} disabled={disabled}
        aria-label={label} autoComplete="new-password" spellCheck={false}
        autoCorrect="off" autoCapitalize="none" className={className + ' pr-10'} />
      <span className="absolute inset-y-0 right-1 flex items-center">
        <RevealButton label={label} visible={visible} disabled={disabled} toggle={() => setVisible(!visible)} />
      </span>
    </div>
  );
}

// Keep multi-line paste, selection and editing intact. Hide the underlying text even
// when selected, without putting mask characters into the imported data.
export function ImportText({ sensitive, ...props }: ComponentPropsWithoutRef<'textarea'> & { sensitive: boolean }) {
  const { visible, setVisible } = useReveal();
  const hidden = sensitive && !visible && !!props.value;
  return (
    <div onBlur={(e) => {
      if (!e.currentTarget.contains(e.relatedTarget)) setVisible(false);
    }}>
      {sensitive && (
        <div className="mb-1 flex items-center justify-between text-ink-2">
          <span>导入内容可能包含明文密钥</span>
          <RevealButton label="账号导入内容" visible={visible} toggle={() => setVisible(!visible)} />
        </div>
      )}
      <div className="relative">
        <textarea {...props} spellCheck={false} autoComplete="off" aria-label={sensitive ? '账号导入内容' : '规则导入内容'}
          style={hidden ? { opacity: 0 } : undefined} />
        {hidden && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-md border border-line bg-bench text-ink-2">
            已隐藏 {String(props.value).length} 个字符，可点击上方按钮查看
          </div>
        )}
      </div>
    </div>
  );
}

export function SecretText({ label, value }: { label: string; value: string }) {
  const { visible, setVisible } = useReveal();
  if (!value) return <>未设置</>;
  return (
    <span className="inline-flex max-w-full items-center gap-1" onBlur={() => setVisible(false)}>
      <span className="min-w-0 break-all">{visible ? value : '••••••••'}</span>
      <RevealButton label={label} visible={visible} toggle={() => setVisible(!visible)} />
    </span>
  );
}
