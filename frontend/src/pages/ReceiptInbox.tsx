import { useRef } from 'react';
import { useDraftState } from '../components/WorkspaceDrafts.tsx';
import { useEffect, useState } from 'react';
import type { ReceiptPage, ReceiptItem, ReceiptHistory, TestRunRecord } from '@sms-lab/shared';
import { PROTOCOL_META } from '../components/StatusBadge.tsx';
import { api } from '../api/client.ts';
import { useConfirmAction } from '../components/ConfirmAction.tsx';
import { useToast } from '../components/Toast.tsx';

const input = 'block mt-1 h-9 w-full min-w-0 rounded-md border border-line-strong bg-panel px-2 text-ink';
const button = 'rounded-md border border-line-strong px-3 py-2 font-medium hover:bg-well disabled:opacity-50';
const empty = { state: '', protocol: '', channelId: '', runId: '', phone: '', messageId: '', status: '' };
const states = [
  ['', '全部'],
  ['unmatched', '未匹配'],
  ['matched', '已匹配'],
  ['late', '迟到补记'],
  ['pending', '待确认'],
  ['corrected', '已修正'],
  ['duplicate', '重复推送'],
  ['conflict', '状态冲突'],
  ['failed', '送达失败'],
];

const actions = {
  initial: '首次接收',
  duplicate: '重复推送',
  applied: '已自动修正',
  older: '较早报告，已忽略',
  kept: '按策略保留',
  pending: '待确认',
  superseded: '候选已失效',
  approved: '已确认覆盖',
  rejected: '已确认保留',
};
const policies = { latest: '最新状态', first: '首次状态', success: '成功优先', manual: '手动确认' };
const outcome = (status: string, delivered: number) => status + (delivered ? '（送达）' : '（失败）');

function History({ row }: { row: ReceiptItem }) {
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<ReceiptHistory>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let ignore = false;
    setFailed(false);
    setData(undefined);
    api
      .receiptHistory(row.receiptId, offset)
      .then((result) => {
        if (!ignore) setData(result);
      })
      .catch(() => {
        if (!ignore) setFailed(true);
      });
    return () => {
      ignore = true;
    };
  }, [row.receiptId, row.hits, row.pendingId, offset, retry]);
  if (failed)
    return (
      <button className={button} onClick={() => setRetry((x) => x + 1)}>
        加载轨迹失败，重试
      </button>
    );
  if (!data) return <div>加载回执轨迹中…</div>;
  return (
    <section className="min-w-0 rounded-md bg-well px-3 py-2 md:col-span-4" aria-label="回执变更轨迹">
      {data.total < row.hits && <p>升级前的部分重推只保留了统计次数。</p>}
      <ol className="divide-y divide-line">
        {data.items.map((item) => (
          <li key={item.eventId} className="grid gap-1 py-2 sm:grid-cols-2 lg:grid-cols-3">
            <div>
              {new Date(item.at).toLocaleString()}
              <div className="text-ink-3">报告时间 {item.doneTime || '未提供'}</div>
            </div>
            <div>
              {item.previousStatus != null && outcome(item.previousStatus, item.previousDelivered!) + ' → '}
              {outcome(item.status, item.delivered)}
            </div>
            <div>
              <strong>{actions[item.action]}</strong>
              {item.policy && ' · ' + policies[item.policy]}
              {item.decidedAt && <div>{new Date(item.decidedAt).toLocaleString()}</div>}
            </div>
          </li>
        ))}
      </ol>
      {data.total > 20 && (
        <div className="flex flex-wrap items-center gap-2 pt-2">
          <button className={button} disabled={!offset} onClick={() => setOffset(offset - 20)}>
            更新的记录
          </button>
          <span>共 {data.total} 条</span>
          <button
            className={button}
            disabled={offset + 20 >= data.total}
            onClick={() => setOffset(offset + 20)}
          >
            更早的记录
          </button>
        </div>
      )}
    </section>
  );
}

export function ReceiptInbox({
  initial,
  runs,
  initialRun,
  reload,
  openRun,
}: {
  initial?: { channelId: string; messageId: string };
  runs: TestRunRecord[];
  initialRun: string;
  reload: () => Promise<void>;
  openRun: (id: string) => void;
}) {
  const scope = 'receipts.' + (initial ? 'lookup' : initialRun);
  const [size, setSize] = useDraftState(scope + '.size', 30);
  const [draft, setDraft] = useDraftState(scope + '.draft', { ...empty, runId: initialRun });
  const [query, setQuery] = useDraftState(scope + '.query', { ...draft, offset: 0 });
  const [pages, setPages] = useDraftState<{ beforeAt: string; beforeId: number }[]>(scope + '.pages', []);
  const [checked, setChecked] = useState<number[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [exporting, setExporting] = useState(0);
  const listTop = useRef<HTMLDivElement>(null);
  const move = useRef(false);
  const countKey = useRef('');
  const [position] = useDraftState(scope + '.position', { y: 0 });
  const restore = useRef(position.y);
  useEffect(() => {
    const watch = () => {
      position.y = window.scrollY;
    };
    window.addEventListener('scroll', watch);
    return () => window.removeEventListener('scroll', watch);
  }, [position]);
  const fresh = (next: typeof draft) => {
    setPages([]);
    setQuery({ ...next, offset: 0 });
    setChecked([]);
    setExpanded(undefined);
  };
  const [page, setPage] = useState<ReceiptPage>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState<number>();
  const [auto, setAuto] = useState(false);
  const [version, setVersion] = useState(0);
  const [importRun, setImportRun] = useDraftState('receipt.importRun', initialRun);
  const [channel, setChannel] = useDraftState('receipt.importChannel', '');
  const [source, setSource] = useDraftState('dirty.receiptSource', '');
  const [showImport, toggleImport] = useDraftState('receipt.open', false);
  const { pushToast } = useToast();
  const confirm = useConfirmAction();
  useEffect(() => {
    if (initial) {
      const next = { ...empty, ...initial };
      setDraft(next);
      fresh(next);
    }
  }, [initial]);
  useEffect(() => {
    if (initialRun && !source && initialRun !== importRun) {
      setImportRun(initialRun);
      setChannel('');
    }
  }, [initialRun]);
  const selected = runs.find((r) => r.id === importRun);
  const refresh = () => setVersion((x) => x + 1);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const request = async () => {
      setBusy(true);
      const params = new URLSearchParams({ limit: String(size) });
      const before = pages[query.offset / size - 1];
      if (before) {
        params.set('beforeAt', before.beforeAt);
        params.set('beforeId', String(before.beforeId));
      }
      for (const [k, v] of Object.entries(query)) if (String(v).trim()) params.set(k, String(v).trim());
      const key = JSON.stringify([
        query.channelId,
        query.protocol,
        query.phone,
        query.status,
        query.runId,
        query.messageId,
        version,
      ]);
      if (key !== countKey.current || auto) params.set('categories', '1');
      try {
        const data = await api.listReceipts(params);
        if (cancelled) return;
        setError(false);
        setPage(data);
        setChecked((prev) => prev.filter((id) => data.items.some((i) => i.pendingId === id)));
        if (data.categories) {
          countKey.current = key;
          setCounts(data.categories);
        }
        if (query.offset >= data.total && query.offset > 0) {
          fresh({ ...query });
          return;
        }
        if (move.current) {
          move.current = false;
          requestAnimationFrame(() => listTop.current?.scrollIntoView({ block: 'start' }));
        } else if (restore.current) {
          const y = restore.current;
          restore.current = 0;
          requestAnimationFrame(() => window.scrollTo(0, y));
        }
      } catch {
        if (!cancelled) setError(true);
      } finally {
        if (!cancelled) {
          setBusy(false);
          if (auto) timer = setTimeout(request, 5000);
        }
      }
    };
    void request();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, version, auto, pages, size]);

  function review(row: ReceiptItem, approve: boolean) {
    const eventId = row.pendingId;
    if (!eventId || row.pendingStatus == null) return;
    const current = outcome(row.status, row.delivered);
    const next = outcome(row.pendingStatus, row.pendingDelivered!);
    confirm({
      title: approve ? '确认覆盖回执状态' : '确认保留当前状态',
      detail:
        `${row.channelId} · ${row.messageId} · ${row.phone}。当前 ${current}，候选 ${next}。` +
        (approve ? '确认后同步修正关联报告，不会增加计费。' : '此候选将被拒绝，处理记录会保留。'),
      accept: approve ? '确认覆盖' : '确认保留',
      run: async () => {
        try {
          const result = await api.resolveReceipt(row.receiptId, eventId, approve);
          pushToast('success', '已处理，当前回执状态为 ' + result.status);
          await reload();
        } finally {
          refresh();
        }
      },
    });
  }

  function associate() {
    if (!selected || !channel || !source.trim()) return pushToast('error', '请选择任务、通道并填写提交清单');
    const rows = source
      .trim()
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const targets = rows.map((line) => {
      const [id, phone, ...more] = line.split(/[,，\t]/).map((s) => s.trim());
      return { id, phone: more.length ? '' : phone };
    });
    const bad = targets.findIndex((t) => !t.id || !/^\+?\d{3,20}$/.test(t.phone));
    if (bad >= 0) return pushToast('error', '第 ' + (bad + 1) + ' 行格式有误，请填写消息 ID 和完整号码');
    if (targets.length > 30000) return pushToast('error', '每次最多 30000 条，请分批导入');
    confirm({
      title: '确认补关联历史回执',
      detail:
        '将 ' +
        targets.length +
        ' 行提交清单关联到「' +
        selected.name +
        '」的通道 ' +
        channel +
        '。已收到和后续匹配的回执会计入该任务，操作无法撤销。请核实清单来源。',
      accept: '确认关联',
      run: async () => {
        const result = await api.associateReceipts(importRun, channel, targets);
        pushToast('success', '新增关联 ' + result.registered + ' 条，已补记 ' + result.credited + ' 条回执');
        setSource('');
        refresh();
        await reload();
      },
    });
  }

  const batch = (approve: boolean) => {
    const rows = page?.items.filter((r) => r.pendingId && checked.includes(r.pendingId)) ?? [];
    if (!rows.length) return;
    confirm({
      title: '核对 ' + rows.length + ' 条待确认回执',
      detail:
        (approve ? '采用候选并修正历史统计，不重复计费。' : '拒绝候选并保留当前状态。') +
        rows
          .slice(0, 6)
          .map((r) => r.messageId + ' ' + r.status + ' → ' + r.pendingStatus)
          .join('，') +
        (rows.length > 6 ? ' 等' : ''),
      accept: approve ? '批量采用' : '批量保留',
      run: async () => {
        try {
          const r = await api.resolveBatch(
            rows.map((x) => ({ id: x.receiptId, eventId: x.pendingId! })),
            approve
          );
          pushToast('success', '已处理 ' + r.count + ' 条');
          await reload();
        } finally {
          setChecked([]);
          refresh();
        }
      },
    });
  };
  const exportRows = async () => {
    if (!page?.total || exporting) return;
    const params = new URLSearchParams({ limit: '200' });
    for (const [k, v] of Object.entries(query))
      if (k !== 'offset' && String(v).trim()) params.set(k, String(v).trim());
    const parts: BlobPart[] = [];
    let n = 0;
    setExporting(1);
    try {
      while (n < page.total) {
        const rows = (await api.listReceipts(params)).items;
        if (!rows.length) break;
        parts.push(new Blob([rows.map((x) => JSON.stringify(x)).join('\\n') + '\\n']));
        n += rows.length;
        setExporting(n);
        const last = rows.at(-1)!;
        params.set('beforeAt', last.lastAt);
        params.set('beforeId', String(last.receiptId));
        if (rows.length < 200) break;
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(parts, { type: 'application/x-ndjson' }));
      a.download = 'receipts-' + Date.now() + '.jsonl';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      pushToast('success', '导出 ' + n + ' 条脱敏回执');
    } catch {
      pushToast('error', '导出中断，请重新查询后重试');
    } finally {
      setExporting(0);
    }
  };
  const pager = (top = false) =>
    page && (
      <div className="flex flex-wrap items-center justify-end gap-2">
        {top && (
          <select
            className={input + ' !w-auto'}
            aria-label="每页回执数"
            value={size}
            onChange={(e) => {
              setSize(Number(e.target.value));
              fresh(query);
            }}
          >
            {[20, 30, 50, 100, 200].map((n) => (
              <option key={n} value={n}>
                每页 {n} 条
              </option>
            ))}
          </select>
        )}
        <button
          className={button}
          disabled={!query.offset || busy}
          onClick={() => {
            move.current = true;
            setChecked([]);
            setExpanded(undefined);
            setQuery({ ...query, offset: query.offset - size });
          }}
        >
          上一页
        </button>
        <span>
          第 {query.offset / size + 1} 页 / 共 {Math.max(1, Math.ceil(page.total / size))} 页
        </span>
        <button
          className={button}
          disabled={query.offset + size >= page.total || busy}
          onClick={() => {
            const last = page.items.at(-1);
            if (!last) return;
            move.current = true;
            setChecked([]);
            setExpanded(undefined);
            setPages([
              ...pages.slice(0, query.offset / size),
              { beforeAt: last.lastAt, beforeId: last.receiptId },
            ]);
            setQuery({ ...query, offset: query.offset + size });
          }}
        >
          下一页
        </button>
      </div>
    );
  const runLabel = (r: TestRunRecord) => r.name + ' · ' + r.id;
  return (
    <section className="min-w-0 space-y-4 rounded-xl border border-line bg-panel p-4 text-xs text-ink-2">
      <div className="flex flex-wrap items-center gap-3">
        <div className="mr-auto">
          <h1 className="text-base font-semibold text-ink">状态报告收件箱</h1>
          <p className="mt-1 text-ink-3">按通道、协议、消息 ID 和号码去重。点击关联任务可查看原报告。</p>
        </div>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />每 5 秒刷新
        </label>
        <button className={button} disabled={busy} onClick={refresh}>
          刷新回执
        </button>
      </div>
      <details
        open={showImport}
        onToggle={(e) => toggleImport(e.currentTarget.open)}
        className="rounded-md border border-line p-3"
      >
        <summary className="cursor-pointer font-semibold text-ink">补关联旧任务 · 导入原始提交清单</summary>
        <p className="my-3 leading-5">
          新任务自动关联。仅对升级前已开启回执追踪、原回执为零的已结束任务使用。每行填写消息
          ID,完整手机号，保留前导零。只关联相同通道和号码的回执，不按时间猜测。重复导入不重复计数。
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="min-w-0">
            历史任务
            <select
              className={input}
              value={importRun}
              onChange={(e) => {
                setImportRun(e.target.value);
                setChannel('');
              }}
            >
              <option value="">请选择任务</option>
              {runs
                .filter(
                  (r) =>
                    r.finishedAt && r.config.enableReportTracking && r.config.executionMode !== 'performance'
                )
                .map((r) => (
                  <option key={r.id} value={r.id}>
                    {runLabel(r)}
                  </option>
                ))}
            </select>
          </label>
          <label className="min-w-0">
            原提交通道
            <select className={input} value={channel} onChange={(e) => setChannel(e.target.value)}>
              <option value="">请选择通道</option>
              {selected?.summary?.channelMetrics?.map((c) => (
                <option value={c.channelId} key={c.channelId}>
                  {c.channelName} · {c.channelId}
                </option>
              ))}
            </select>
          </label>
        </div>
        <textarea
          className={input + ' my-3 min-h-24 py-2 font-mono'}
          aria-label="原始提交清单"
          spellCheck={false}
          placeholder="00001234567890,13800130000"
          value={source}
          onChange={(e) => setSource(e.target.value)}
        />
        {source && (
          <div role="status" className="flex gap-2 items-center text-warn">
            会话草稿 · {source.split(/\r?\n/).filter((x) => x.trim()).length} 行，刷新后丢失
            <button
              className={button}
              onClick={() =>
                confirm({
                  title: '放弃清单草稿',
                  detail: '清空本次输入，不影响已关联回执。',
                  accept: '确认放弃',
                  run: async () => setSource(''),
                })
              }
            >
              放弃草稿
            </button>
          </div>
        )}
        <button className={button} onClick={associate}>
          核对并关联
        </button>
      </details>
      <div className="workspace-switch" role="group" aria-label="回执分类">
        {states.map(([key, label]) => (
          <button
            type="button"
            key={key}
            aria-pressed={query.state === key}
            onClick={() => {
              const next = { ...draft, state: key, runId: key === 'unmatched' ? '' : draft.runId };
              setDraft(next);
              fresh(next);
            }}
          >
            {label} <span aria-hidden="true">{counts[key || 'total'] ?? ''}</span>
          </button>
        ))}
      </div>
      <form
        className="grid grid-cols-1 gap-3 rounded-lg border border-line bg-bench/50 p-3 min-[350px]:grid-cols-2 lg:grid-cols-4"
        onSubmit={(e) => {
          e.preventDefault();
          fresh(draft);
        }}
      >
        <label className="min-w-0">
          接收协议
          <select
            className={input}
            value={draft.protocol}
            onChange={(e) => setDraft({ ...draft, protocol: e.target.value })}
          >
            <option value="">全部协议</option>
            {Object.entries(PROTOCOL_META).map(([key, meta]) => (
              <option key={key} value={key}>
                {meta.label}
              </option>
            ))}
          </select>
        </label>
        <label className="min-w-0">
          所属任务
          <select
            className={input}
            value={draft.runId}
            disabled={draft.state === 'unmatched'}
            onChange={(e) => setDraft({ ...draft, runId: e.target.value })}
          >
            <option value="">全部任务</option>
            {draft.runId && !runs.some((r) => r.id === draft.runId) && (
              <option value={draft.runId}>{draft.runId}</option>
            )}
            {runs.map((r) => (
              <option key={r.id} value={r.id}>
                {runLabel(r)}
              </option>
            ))}
          </select>
        </label>
        <label className="min-w-0">
          接收通道
          <select
            className={input}
            value={draft.channelId}
            onChange={(e) => setDraft({ ...draft, channelId: e.target.value })}
          >
            <option value="">全部通道</option>
            {page?.channels.map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
        </label>
        {(
          [
            ['messageId', '消息 ID'],
            ['phone', '完整手机号'],
            ['status', '状态码'],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="min-w-0">
            {label}
            <input
              className={input}
              autoComplete="off"
              value={draft[key]}
              placeholder={key === 'status' ? '如 DELIVRD' : '精确查询'}
              onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
            />
          </label>
        ))}
        <div className="col-span-full flex items-end justify-end gap-2 lg:col-span-2">
          <button type="submit" className="rounded-md bg-brand px-4 py-2 text-white">
            查询回执
          </button>
          <button
            type="button"
            className={button}
            onClick={() => {
              setDraft(empty);
              fresh(empty);
            }}
          >
            重置
          </button>
        </div>
      </form>
      <div ref={listTop} className="scroll-mt-20 flex flex-wrap items-center justify-between gap-2">
        <button
          className={button}
          disabled={!page?.total || busy || !!exporting || error}
          onClick={() =>
            confirm({
              title: '导出筛选结果',
              detail:
                '按已应用的查询条件导出约 ' +
                page?.total +
                ' 条脱敏 JSONL，导出期间新到或变更的回执可能影响结果。',
              accept: '确认导出',
              run: exportRows,
            })
          }
        >
          {exporting ? '导出中 ' + exporting : '导出筛选结果'}
        </button>
        {pager(true)}
      </div>
      {!!checked.length && (
        <div className="flex flex-wrap items-center gap-2">
          已勾选 {checked.length} 条
          <button disabled={busy || error} className={button} onClick={() => batch(true)}>
            采用勾选项
          </button>
          <button disabled={busy || error} className={button} onClick={() => batch(false)}>
            保留勾选项
          </button>
        </div>
      )}
      {error ? (
        <p role="alert" className="text-danger">
          回执加载失败，请刷新重试。
        </p>
      ) : (
        page && (
          <>
            <div className="flex flex-wrap gap-x-6 gap-y-2 rounded-md bg-well p-3 tabular-nums">
              <strong className="text-ink">筛选结果 {page.total} 条唯一回执</strong>
              <span>未匹配 {page.unmatched}</span>
              <span>迟到补记 {page.late}</span>
              <span>重复推送 {page.duplicates} 次</span>
              <span>冲突 {page.conflicts} 次</span>
              <span>已修正 {page.corrections} 次</span>
              <span>待确认 {page.pending} 条</span>
            </div>
            {!page.items.length ? (
              <p className="py-6 text-center">没有符合条件的回执</p>
            ) : (
              <div className="divide-y divide-line">
                <div className="hidden grid-cols-[1fr_1.5fr_1fr_1fr] gap-2 rounded-t-md bg-bench py-2 font-medium text-ink-2 md:grid">
                  <span>状态与通道</span>
                  <span>消息 ID 与任务</span>
                  <span>推送与修正</span>
                  <span>接收时间</span>
                </div>
                {page.items.map((r) => (
                  <article
                    key={r.receiptId}
                    className="grid min-w-0 gap-2 break-all py-3 leading-5 hover:bg-hover max-md:px-1 md:grid-cols-[1fr_1.5fr_1fr_1fr]"
                  >
                    <div>
                      <strong className={r.delivered ? 'text-brand' : 'text-danger'}>{r.status}</strong> ·{' '}
                      {r.phone}
                      <div>
                        {PROTOCOL_META[r.protocol]?.label ?? r.protocol} · {r.channelId}
                      </div>
                    </div>
                    <div>
                      <code className="select-all text-ink">{r.messageId}</code>
                      <div>
                        {r.runId ? (
                          <button
                            className="break-all text-left text-brand hover:underline"
                            onClick={() => openRun(r.runId!)}
                          >
                            {r.late ? '迟到补记' : '已匹配'} · {r.runId}
                          </button>
                        ) : (
                          <span className="text-warn">未匹配</span>
                        )}
                      </div>
                    </div>
                    <div>
                      收到 {r.hits} 次 · 重复 {r.hits - 1 - r.conflicts} 次
                      {!!r.conflicts && (
                        <div className="text-warn">
                          冲突 {r.conflicts} 次 · 修正 {r.corrections} 次
                        </div>
                      )}
                      {r.doneTime && <div>报告时间 {r.doneTime}</div>}
                    </div>
                    <div>
                      首次 {new Date(r.firstAt).toLocaleString()}
                      <div>最近 {new Date(r.lastAt).toLocaleString()}</div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 md:col-span-4">
                      <button
                        className="text-brand"
                        aria-expanded={expanded === r.receiptId}
                        onClick={() => setExpanded(expanded === r.receiptId ? undefined : r.receiptId)}
                      >
                        {expanded === r.receiptId ? '收起轨迹' : '查看轨迹'}
                      </button>
                      {r.pendingId != null && (
                        <>
                          <input
                            type="checkbox"
                            aria-label={'勾选候选 ' + r.messageId}
                            checked={checked.includes(r.pendingId)}
                            onChange={(e) =>
                              setChecked(
                                e.target.checked
                                  ? [...checked, r.pendingId!]
                                  : checked.filter((v) => v !== r.pendingId)
                              )
                            }
                          />
                          <span className="text-warn">
                            待确认 {outcome(r.pendingStatus!, r.pendingDelivered!)}
                          </span>
                          <button className={button} disabled={busy || error} onClick={() => review(r, true)}>
                            采用新状态
                          </button>
                          <button
                            className={button}
                            disabled={busy || error}
                            onClick={() => review(r, false)}
                          >
                            保留当前状态
                          </button>
                        </>
                      )}
                    </div>
                    {expanded === r.receiptId && (
                      <aside
                        className="receipt-drawer"
                        aria-label="回执详情"
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setExpanded(undefined);
                        }}
                      >
                        <div className="mb-3 flex justify-between gap-3">
                          <strong>
                            {r.messageId} · {r.phone}
                          </strong>
                          <button className={button} autoFocus onClick={() => setExpanded(undefined)}>
                            关闭详情
                          </button>
                        </div>
                        <History row={r} />
                      </aside>
                    )}
                  </article>
                ))}
              </div>
            )}
            {pager()}
          </>
        )
      )}
    </section>
  );
}
