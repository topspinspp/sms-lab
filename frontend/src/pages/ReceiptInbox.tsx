import { useEffect, useState } from 'react';
import type { ReceiptPage, TestRunRecord } from '@sms-lab/shared';
import { api } from '../api/client.ts';
import { useConfirmAction } from '../components/ConfirmAction.tsx';
import { useToast } from '../components/Toast.tsx';

const input = 'block mt-1 h-9 w-full min-w-0 rounded-md border border-line-strong bg-panel px-2 text-ink';
const button = 'rounded-md border border-line-strong px-3 py-2 font-medium hover:bg-well disabled:opacity-50';
const empty = { state: '', channelId: '', runId: '', phone: '', messageId: '', status: '' };
const states = [['','全部'],['unmatched','未匹配'],['matched','已匹配'],['late','迟到补记'],
  ['duplicate','重复推送'],['conflict','状态冲突'],['failed','送达失败']];
const size = 30;

export function ReceiptInbox({ runs, initialRun, reload, openRun }: {
  runs: TestRunRecord[]; initialRun: string; reload: () => Promise<void>; openRun: (id: string) => void;
}) {
  const [draft, setDraft] = useState({ ...empty, runId: initialRun });
  const [query, setQuery] = useState({ ...draft, offset: 0 });
  const [page, setPage] = useState<ReceiptPage>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [auto, setAuto] = useState(false);
  const [version, setVersion] = useState(0);
  const [importRun, setImportRun] = useState(initialRun);
  const [channel, setChannel] = useState('');
  const [source, setSource] = useState('');
  const { pushToast } = useToast();
  const confirm = useConfirmAction();
  const selected = runs.find(r => r.id === importRun);
  const refresh = () => setVersion(x => x + 1);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const request = async () => {
      setBusy(true);
      const params = new URLSearchParams({ limit: String(size) });
      for (const [k, v] of Object.entries(query)) if (String(v).trim()) params.set(k, String(v).trim());
      try {
        const data = await api.listReceipts(params);
        if (cancelled) return;
        setError(false);
        setPage(data);
      } catch { if (!cancelled) setError(true); }
      finally {
        if (!cancelled) {
          setBusy(false);
          if (auto) timer = setTimeout(request, 5000);
        }
      }
    };
    void request();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query, version, auto]);

  function associate() {
    if (!selected || !channel || !source.trim()) return pushToast('error', '请选择任务、通道并填写提交清单');
    const rows = source.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const targets = rows.map(line => {
      const [id, phone, ...more] = line.split(/[,，\t]/).map(s => s.trim());
      return { id, phone: more.length ? '' : phone };
    });
    const bad = targets.findIndex(t => !t.id || !/^\+?\d{3,20}$/.test(t.phone));
    if (bad >= 0) return pushToast('error', '第 ' + (bad + 1) + ' 行格式有误，请填写消息 ID 和完整号码');
    if (targets.length > 30000) return pushToast('error', '每次最多 30000 条，请分批导入');
    confirm({
      title: '确认补关联历史回执',
      detail: '将 ' + targets.length + ' 行提交清单关联到「' + selected.name + '」的通道 ' + channel +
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

  const runLabel = (r: TestRunRecord) => r.name + ' · ' + r.id;
  return <section className="min-w-0 space-y-4 rounded-xl border border-line bg-panel p-4 text-xs text-ink-2">
    <div className="flex flex-wrap items-center gap-3">
      <h2 className="mr-auto text-base font-semibold text-ink">状态报告收件箱</h2>
      <label className="flex items-center gap-1"><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} />每 5 秒刷新</label>
      <button className={button} disabled={busy} onClick={refresh}>刷新回执</button>
    </div>
    <form className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4" onSubmit={e => {
      e.preventDefault(); setQuery({ ...draft, offset: 0 });
    }}>
      <label className="min-w-0">回执分类<select className={input} value={draft.state}
        onChange={e => setDraft({ ...draft, state: e.target.value, runId: e.target.value === 'unmatched' ? '' : draft.runId })}>
        {states.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label className="min-w-0">所属任务<select className={input} value={draft.runId} disabled={draft.state === 'unmatched'}
        onChange={e => setDraft({ ...draft, runId: e.target.value })}>
        <option value="">全部任务</option>{runs.map(r => <option key={r.id} value={r.id}>{runLabel(r)}</option>)}
      </select></label>
      <label className="min-w-0">接收通道<select className={input} value={draft.channelId}
        onChange={e => setDraft({ ...draft, channelId: e.target.value })}>
        <option value="">全部通道</option>{page?.channels.map(id => <option key={id} value={id}>{id}</option>)}
      </select></label>
      {([['messageId','消息 ID'],['phone','完整手机号'],['status','状态码']] as const).map(([key,label]) =>
        <label key={key} className="min-w-0">{label}<input className={input} autoComplete="off" value={draft[key]}
          placeholder={key === 'status' ? '如 DELIVRD' : '精确查询'} onChange={e => setDraft({ ...draft, [key]: e.target.value })} /></label>)}
      <div className="flex items-end gap-2">
        <button type="submit" className="rounded-md bg-brand px-4 py-2 text-white">查询回执</button>
        <button type="button" className={button} onClick={() => { setDraft(empty); setQuery({ ...empty, offset: 0 }); }}>重置</button>
      </div>
    </form>
    {error ? <p role="alert" className="text-danger">回执加载失败，请刷新重试。</p> : page && <>
      <div className="flex flex-wrap gap-x-6 gap-y-2 rounded-md bg-well p-3 tabular-nums">
        <strong className="text-ink">筛选结果 {page.total} 条唯一回执</strong>
        <span>未匹配 {page.unmatched}</span><span>迟到补记 {page.late}</span><span>重复推送 {page.duplicates} 次</span>
      </div>
      {!page.items.length ? <p className="py-6 text-center">没有符合条件的回执</p> :
        <div className="divide-y divide-line">{page.items.map(r => <article
          key={r.receiptId}
          className="grid min-w-0 gap-2 break-all py-3 leading-5 md:grid-cols-[1fr_1.5fr_1fr_1fr]">
          <div><strong className={r.delivered ? 'text-brand' : 'text-danger'}>{r.status}</strong> · {r.phone}
            <div>{r.protocol} · {r.channelId}</div></div>
          <div><code className="select-all text-ink">{r.messageId}</code>
            <div>{r.runId ? <button className="break-all text-left text-brand hover:underline" onClick={() => openRun(r.runId!)}>
              {r.late ? '迟到补记' : '已匹配'} · {r.runId}</button> : <span className="text-warn">未匹配</span>}</div></div>
          <div>收到 {r.hits} 次 · 重复 {r.hits - 1} 次
            {!!r.conflicts && <div className="text-warn">冲突 {r.conflicts} 次，按首条统计</div>}
            {r.doneTime && <div>报告时间 {r.doneTime}</div>}</div>
          <div>首次 {new Date(r.firstAt).toLocaleString()}<div>最近 {new Date(r.lastAt).toLocaleString()}</div></div>
        </article>)}</div>}
      <div className="flex flex-wrap items-center justify-end gap-3">
        <button className={button} disabled={!query.offset || busy} onClick={() => setQuery({ ...query, offset: query.offset-size })}>上一页</button>
        <span>第 {query.offset / size + 1} 页</span>
        <button className={button} disabled={query.offset + size >= page.total || busy} onClick={() => setQuery({ ...query, offset: query.offset+size })}>下一页</button>
      </div>
    </>}
    <details className="rounded-md border border-line p-3">
      <summary className="cursor-pointer font-semibold text-ink">补关联旧任务 · 导入原始提交清单</summary>
      <p className="my-3 leading-5">新任务自动关联。仅对升级前已开启回执追踪、原回执为零的已结束任务使用。每行填写消息 ID,完整手机号，保留前导零。只关联相同通道和号码的回执，不按时间猜测。重复导入不重复计数。</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="min-w-0">历史任务<select className={input} value={importRun}
          onChange={e => {setImportRun(e.target.value); setChannel('');}}>
          <option value="">请选择任务</option>{runs.filter(r => r.finishedAt && r.config.enableReportTracking).map(r =>
            <option key={r.id} value={r.id}>{runLabel(r)}</option>)}
        </select></label>
        <label className="min-w-0">原提交通道<select className={input} value={channel} onChange={e => setChannel(e.target.value)}>
          <option value="">请选择通道</option>{selected?.summary?.channelMetrics.map(c =>
            <option value={c.channelId} key={c.channelId}>{c.channelName} · {c.channelId}</option>)}
        </select></label>
      </div>
      <textarea className={input + ' my-3 min-h-24 py-2 font-mono'} aria-label="原始提交清单" spellCheck={false}
        placeholder="00001234567890,13800130000" value={source} onChange={e => setSource(e.target.value)} />
      <button className={button} onClick={associate}>核对并关联</button>
    </details>
  </section>;
}
