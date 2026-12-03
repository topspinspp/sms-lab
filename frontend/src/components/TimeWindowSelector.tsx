export type TimeWindowSec = 60 | 300 | 900 | 1800 | 3600 | 0;

export interface TimeWindowOption {
  sec: TimeWindowSec;
  label: string;
  title: string;
}

export const STUB_WINDOW_OPTIONS: readonly TimeWindowOption[] = [
  { sec: 60, label: '1m', title: '近 1 分钟 (60 秒)' },
  { sec: 300, label: '5m', title: '近 5 分钟 (300 秒)' },
  { sec: 900, label: '15m', title: '近 15 分钟 (900 秒)' },
  { sec: 1800, label: '30m', title: '近 30 分钟 (1800 秒)' },
  { sec: 3600, label: '1h', title: '近 1 小时 (3600 秒)' },
] as const;

export const LOAD_WINDOW_OPTIONS: readonly TimeWindowOption[] = [
  ...STUB_WINDOW_OPTIONS,
  { sec: 0, label: '全部', title: '显示本次压测全部已采样数据' },
] as const;

export function formatWindowDuration(seconds: number): string {
  if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s === 0 ? `${m}m` : `${m}m${s}s`;
}

export function formatElapsedAxis(totalSeconds: number, useClockFormat: boolean): string {
  const sec = Math.max(0, Math.round(totalSeconds));
  if (!useClockFormat) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Downsamples a dense time series to at most `maxPoints` buckets while letting
 * callers control aggregation (e.g. mean for TPS, max for P95/P99 spikes).
 */
export function downsampleSeries<T>(
  items: T[],
  maxPoints: number,
  mergeBucket: (bucket: T[]) => T
): T[] {
  if (items.length <= maxPoints || maxPoints <= 0) {
    return items;
  }
  // Proportional slicing avoids the 50% resolution cliff right past maxPoints
  const out: T[] = new Array(maxPoints);
  const len = items.length;
  for (let k = 0; k < maxPoints; k++) {
    const start = Math.floor((k * len) / maxPoints);
    const end = Math.max(start + 1, Math.floor(((k + 1) * len) / maxPoints));
    out[k] = mergeBucket(items.slice(start, end));
  }
  return out;
}

export function TimeWindowSelector({
  value,
  onChange,
  includeAll = false,
  ariaLabel = '采样时间窗口',
}: {
  value: TimeWindowSec;
  onChange: (next: TimeWindowSec) => void;
  includeAll?: boolean;
  ariaLabel?: string;
}) {
  const options = includeAll ? LOAD_WINDOW_OPTIONS : STUB_WINDOW_OPTIONS;
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="inline-flex items-center rounded-[5px] border border-scope-line bg-scope p-0.5 text-xs"
    >
      {options.map((opt) => (
        <button
          key={opt.sec}
          type="button"
          title={opt.title}
          aria-pressed={value === opt.sec}
          onClick={() => onChange(opt.sec)}
          className={`rounded-[4px] px-2 py-1 font-medium tabular-nums transition-colors ${
            value === opt.sec
              ? 'bg-scope-pill text-scope-ink'
              : 'text-scope-ink-3 hover:text-scope-ink'
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}
