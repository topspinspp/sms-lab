import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

// This store lives only as long as the workspace. Drafts can contain credentials.
const Drafts = createContext<Map<string, unknown> | null>(null);

export function WorkspaceDrafts({ children }: { children: ReactNode }) {
  const [drafts] = useState(() => new Map<string, unknown>());
  useLayoutEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if ([...drafts.entries()].some(([k, v]) => k.startsWith('dirty.') && !!v)) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [drafts]);
  return <Drafts.Provider value={drafts}>{children}</Drafts.Provider>;
}

export function useDraftState<T>(key: string, initial: T) {
  const drafts = useContext(Drafts);
  const defaults = useRef(initial);
  const [value, setValue] = useState<T>(() => (drafts?.has(key) ? (drafts.get(key) as T) : initial));
  useLayoutEffect(() => {
    drafts?.set(key, value);
  }, [drafts, key, value]);
  return [value, setValue, () => setValue(defaults.current)] as const;
}
