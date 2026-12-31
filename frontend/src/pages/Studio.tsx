import React, { useEffect, useState } from 'react';
import {
  dataset,
  parseCsvText,
  serializeCsvDataPool,
  type Dossier,
  type ReportBlock,
  type WireProfile,
} from '@sms-lab/shared';
import { request, getStoredAuthToken, setStoredAuthToken } from '../api/client';
import { BookOpenCheck, FileText, FileBarChart2, FolderClock, RefreshCw, Download } from 'lucide-react';
import { SignalArt } from '../components/LabMark';
import './studio.css';
type Row = Record<string, string>;
type Channel = {
  id: string;
  name: string;
  protocol: string;
  enabled: boolean;
  host: string;
  port: number;
  local: boolean;
  updatedAt?: string;
  mock?: string;
  callback: boolean;
  config: {
    connections: number;
    windowSize: number;
    receiptPolicy: string;
    receiptTimeOrder: boolean;
    wireProfile?: WireProfile;
  };
};
type State = {
  role: string;
  secured: boolean;
  channels: Channel[];
  projects: { name: string; id: string; channels: string[]; environment: string }[];
  runs: { id: string; name: string; started_at: string; channels: string[]; status: string }[];
  plans: { id: string; name: string; channels: string[]; qps: number; seconds: number; mode: string }[];
  jobs: {
    id: string;
    state: string;
    due: number;
    channels: string[];
    results: { id: string; qps: number; actual: number; passed: boolean }[];
  }[];
  versions: Row[];
  users: Row[];
  monitor: { limits: Record<string, number | boolean>; alerts: Row[]; latest: Row[] };
};
const post = <T,>(action: string, data: unknown = {}) =>
  request<T>('/api/studio/' + action, { method: 'POST', body: JSON.stringify(data) });
function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function csv(rows: Row[], name: string) {
  const safe = rows.map((r) =>
    Object.fromEntries(Object.entries(r).map(([k, v]) => [k, /^\s*[-+=@]/.test(v) ? "'" + v : v])),
  );
  download(
    new Blob(['\ufeff' + serializeCsvDataPool(safe)], { type: 'text/csv;charset=utf-8' }),
    name + '.csv',
  );
}
function Grid({ rows, heads }: { rows: (string | number)[][]; heads?: string[] }) {
  return (
    <div className="st-scroll">
      <table>
        <thead>
          <tr>{(heads || rows[0])?.map((s, i) => <th key={i}>{s}</th>)}</tr>
        </thead>
        <tbody>
          {rows.slice(heads ? 0 : 1).map((row, j) => (
            <tr key={j}>
              {row.map((s, i) => (
                <td key={i}>{s}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
function Fields({
  labels,
  value,
  on,
  choices = {},
  big = [],
}: {
  labels: Row;
  value: Row;
  on: (r: Row) => void;
  choices?: Record<string, string[][]>;
  big?: string[];
}) {
  return (
    <div className="st-fields">
      {Object.entries(labels).map(([k, l]) => {
        const props = {
          value: value[k] || '',
          onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
            on({ ...value, [k]: e.target.value }),
        };
        return (
          <label key={k} className={big.includes(k) ? 'st-wide' : ''}>
            {l}
            {choices[k] ? (
              <select {...props}>
                {choices[k].map(([id, n]) => (
                  <option key={id} value={id}>
                    {n}
                  </option>
                ))}
              </select>
            ) : big.includes(k) ? (
              <textarea rows={k === 'profile' ? 9 : 2} {...props} />
            ) : (
              <input type={k === 'start' ? 'datetime-local' : 'text'} {...props} />
            )}
          </label>
        );
      })}
    </div>
  );
}
function Block({ b }: { b: ReportBlock }) {
  if (b.kind === 'kpi')
    return (
      <div className="st-kpi">
        {b.cells.map(([k, v]) => (
          <div key={k}>
            {k}
            <b>{v}</b>
          </div>
        ))}
      </div>
    );
  if (b.kind === 'funnel')
    return (
      <div>
        <h4>{b.title}</h4>
        {b.stages.map(({ name, count, share, ratio }, i) => (
          <div key={name} className="my-3">
            <div className="flex flex-wrap justify-between gap-1">
              <span>{name}</span>
              <b>
                {count}　{share}
              </b>
            </div>
            {ratio != null && (
              <div className="mt-1 h-2 bg-slate-200" aria-hidden="true">
                <div
                  style={{
                    width: ratio * 100 + '%',
                    height: '100%',
                    background: i === b.stages.length - 1 ? '#007e75' : '#125ea5',
                  }}
                />
              </div>
            )}
          </div>
        ))}
      </div>
    );
  if (b.kind === 'chart') {
    const max = Math.max(1, ...b.points.flatMap((p) => p.slice(1)));
    return (
      <div>
        <h4>{b.title}</h4>
        <small>蓝色为提交 PDU/s，绿色为回执 条/s · 纵轴 0 至 {max.toFixed(2)}</small>
        <svg viewBox="0 0 500 106" className="w-full">
          {[1, 2].map((k) => (
            <polyline
              key={k}
              fill="none"
              stroke={k === 1 ? '#2170c8' : '#00947e'}
              strokeDasharray={k === 2 ? '6 3' : ''}
              strokeWidth="2"
              points={b.points
                .map((p) =>
                  [
                    4 + ((p[0] - b.points[0][0]) * 492) / (b.points.at(-1)![0] - b.points[0][0] || 1),
                    102 - (p[k] * 97) / max,
                  ].join(','),
                )
                .join(' ')}
            />
          ))}
        </svg>
        {b.points[0][0].toFixed(1)} 至 {b.points.at(-1)![0].toFixed(1)} 秒
      </div>
    );
  }
  return (
    <div>
      <h4>{b.title}</h4>
      {b.kind === 'note' ? <p>{b.text}</p> : <Grid rows={b.rows} />}
    </div>
  );
}
const profileSample = JSON.stringify(
  {
    format: 'json',
    skipAuth: false,
    request: { account: 'user', phone: 'mobile', content: 'text' },
    response: { code: 'result', msgId: 'smsId' },
    callback: { stat: 'status', msgId: 'smsId' },
    success: '0',
    ack: 'OK',
  },
  null,
  2,
);
const tabs = ['交付报告', '业务核验', '计划编排', '专项与数据', '监测告警', '配置版本', '项目权限'];
const cols =
  'channelId,messageId,phone,carrierId,submittedAt,forwardedAt,rawStatus,expectedStatus,expectedRoute,actualRoute,expectedContent,actualContent,expectedUnits,price,charged';
const policies = [
  ['latest', '最新'],
  ['first', '首次'],
  ['success', '成功优先'],
  ['manual', '人工裁决'],
];
type Check = {
  rows: Row[];
  total: number;
  local: number;
  unlisted: number;
  missing: number;
  filtered: number;
  differences: number;
  delta: number;
};
type Inspection = {
  mo?: string;
  resources?: string;
  network?: string;
  batches: { start: string; count: number; received: number; duplicates: number }[];
};
export function Studio({
  route,
  restricted,
  onRefresh,
}: {
  route: string;
  restricted?: boolean;
  onRefresh?: () => void;
}) {
  const initial = new URLSearchParams(route.split('?')[1]).get('run') || '';
  const [state, set] = useState<State>(),
    [tab, open] = useState(0),
    [busy, lock] = useState(false),
    [message, say] = useState(''),
    [error, fail] = useState('');
  const [project, scope] = useState(''),
    [rid, choose] = useState(initial),
    [cid, pick] = useState('');
  const [form, edit] = useState<Row>({
    project: '短信平台性能验证',
    client: '内部评审',
    author: '测试组',
    classification: '内部',
    revision: 'V1.0',
  });
  const [archives, archiveList] = useState<Row[]>([]);
  const [doc, preview] = useState<Dossier>(),
    [index, turn] = useState(0);
  const reportArea = React.useRef<HTMLElement>(null);
  useEffect(() => {
    if (doc && reportArea.current && reportArea.current.getBoundingClientRect().top < 64) {
      reportArea.current.scrollIntoView({ block: 'start' });
    }
  }, [doc]);
  const [review, show] = useState<Check>(),
    [filter, query] = useState(''),
    [offset, page] = useState(0),
    [diff, only] = useState(false),
    [csvFile, upload] = useState<File>();
  const [rules, mapRules] = useState('');
  const [policy, select] = useState('latest'),
    [events, display] = useState<Row[]>([]);
  const [sequence, add] = useState<string[]>([]),
    [job, plan] = useState<Row>({
      repeat: '1',
      wait: '5',
      failure: 'stop',
      low: '10',
      high: '100',
      seconds: '60',
      rate: '99',
      p99: '500',
      mode: 'normal',
      split: 'no',
    });
  const [data, gen] = useState<Row>({
      seed: '2026',
      count: '100',
      prefix: '1380013',
      pattern: '测试编号 {n}，验证码 {code}',
    }),
    [mo, batch] = useState<Row>({ count: '20', rate: '5', dest: '10690000' }),
    [info, inspect] = useState<Inspection>();
  const [limits, adjust] = useState<Row>({}),
    [config, change] = useState<Row>({}),
    [group, groupEdit] = useState<Row>({ role: 'viewer' }),
    [ids, tick] = useState<string[]>([]),
    [key, issued] = useState('');
  const load = async () => {
    const s = await post<State>('state', { run: initial });
    set(s);
    if (s.monitor && !Object.keys(limits).length)
      adjust(Object.fromEntries(Object.entries(s.monitor.limits).map(([k, v]) => [k, String(v)])));
  };
  const act = async (fn: () => Promise<unknown>, success = '') => {
    if (busy) return;
    lock(true);
    fail('');
    say('');
    try {
      await fn();
      say(success);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      lock(false);
    }
  };
  useEffect(() => {
    void act(load);
  }, []);
  useEffect(() => {
    if (!busy && [2, 4].includes(tab)) {
      const t = setInterval(() => {
        void load().catch(() => fail('刷新失败'));
      }, 5000);
      return () => clearInterval(t);
    }
  });
  const selected = state?.projects.find((p) => p.id === project);
  const within = (ids: string[]) => !selected || ids.every((id) => selected.channels.includes(id));
  const runs = state?.runs.filter((r) => within(r.channels)) || [],
    run =
      runs.find((r) => r.id === rid) ||
      runs.find((r) => !['running', 'draining'].includes(r.status)) ||
      runs[0];
  const channels = state?.channels.filter((c) => within([c.id])) || [],
    ch = channels.find((c) => c.id === cid) || channels[0];
  useEffect(() => {
    preview(undefined);
    archiveList([]);
    show(undefined);
    inspect(undefined);
    page(0);
    turn(0);
  }, [run?.id]);
  useEffect(() => {
    if (ch?.config)
      change({
        receiptPolicy: ch.config.receiptPolicy,
        windowSize: String(ch.config.windowSize),
        connections: String(ch.config.connections),
        receiptTimeOrder: String(ch.config.receiptTimeOrder),
        profile: ch.config.wireProfile ? JSON.stringify(ch.config.wireProfile, null, 2) : '',
      });
  }, [ch?.id, ch?.updatedAt]);
  const admin = state?.role === 'admin';
  const plans = state?.plans?.filter((p) => within(p.channels)) || [];
  const payload = () => ({
    run: run?.id,
    options: Object.fromEntries(
      Object.entries(form)
        .filter(([, v]) => v.trim())
        .map(([k, v]) => [
          k,
          ['minRate', 'maxP99', 'minReceipt', 'minTps', 'minDelivery', 'minEndToEnd', 'minMo'].includes(k)
            ? Number(v)
            : v,
        ]),
    ),
  });
  const exportFile = async (type: string, archive?: string) => {
    const r = await fetch('/api/studio/' + type, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getStoredAuthToken() },
      body: JSON.stringify({ ...payload(), expected: doc?.id, archive }),
    });
    if (!r.ok) throw Error((await r.json()).error);
    download(await r.blob(), (archive || doc!.id) + '.' + type);
  };
  const check = async (offset: number) => {
    show(await post<Check>('review', { run: run?.id, query: filter, diff, offset }));
    page(offset);
  };
  const submit = async (action: string, b: unknown) => {
    await post(action, b);
    await load();
    onRefresh?.();
  };
  const button = (label: string, fn: () => Promise<unknown>, msg = '操作完成', disabled = false) => (
    <button disabled={busy || disabled} onClick={() => void act(fn, msg)}>
      {label === '查看历史定稿' && <FolderClock size={16} />}
      {label === '刷新' && <RefreshCw size={15} />}
      {(label === '下载 Word' || label === '下载 PDF') && <Download size={15} />}
      {label}
    </button>
  );
  if (!state)
    return (
      <div role="status">
        {error || '读取交付工作台…'}
        {error && button('重试', load)}
      </div>
    );
  return (
    <section className="studio">
      <div className="st-row st-heading">
        <h2>测试交付</h2>
        {restricted && (
          <button
            onClick={() => {
              setStoredAuthToken('');
              location.reload();
            }}
          >
            退出
          </button>
        )}
        <select
          aria-label="项目环境"
          value={project}
          onChange={(e) => {
            scope(e.target.value);
            add([]);
            preview(undefined);
            edit({ ...form, baseline: '' });
          }}
        >
          <option value="">全部授权项目</option>
          {state.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} / {p.environment}
            </option>
          ))}
        </select>
        {button('刷新', load, '已刷新')}
      </div>
      <nav className="st-row" aria-label="交付功能">
        {tabs.map((n, i) =>
          admin || i === 0 || (i === 1 && state.role === 'analyst') ? (
            <button
              key={i}
              aria-pressed={tab === i}
              onClick={() => {
                open(i);
                say('');
                fail('');
                issued('');
              }}
            >
              {n}
            </button>
          ) : null,
        )}
      </nav>
      {(error || message || busy) && (
        <div className={error ? 'st-error' : 'st-feedback'} role="status">
          {busy ? '处理中…' : error || message}
        </div>
      )}
      {[0, 1, 3, 4].includes(tab) && (
        <label>
          关联任务
          <select
            value={run?.id || ''}
            onChange={(e) => {
              choose(e.target.value);
              edit({ ...form, baseline: '' });
            }}
          >
            {!runs.length && <option>请先执行压测</option>}
            {runs.map((r) => (
              <option key={r.id} value={r.id}>
                {new Date(r.started_at).toLocaleString()} · {r.name} ·{' '}
                {(
                  {
                    completed: '已完成',
                    running: '运行中',
                    draining: '等待回执',
                    stopped: '已停止',
                    failed: '异常结束',
                  } as Record<string, string>
                )[r.status] || r.status}
              </option>
            ))}
          </select>
        </label>
      )}
      {[1, 3, 5].includes(tab) && admin && (
        <label>
          操作通道
          <select value={ch?.id || ''} onChange={(e) => pick(e.target.value)}>
            {channels.map((c) => (
              <option value={c.id} key={c.id}>
                {c.name} · {c.protocol} · {c.id}
              </option>
            ))}
          </select>
        </label>
      )}
      {tab === 0 && (
        <div className="st-split">
          <article className="st-editor">
            <h3>
              <FileText size={19} />
              报告信息
            </h3>
            <Fields
              value={form}
              on={(v) => {
                edit(v);
                preview(undefined);
              }}
              labels={{
                project: '项目名称',
                client: '交付对象',
                author: '编制团队',
                reviewer: '复核人',
                revision: '文档版本',
                classification: '保密级别',
                version: '被测版本',
                baseline: '对比基线',
                environment: '环境与资源',
                topology: '测试拓扑',
                scope: '目标与范围',
                notes: '评审意见',
                minRate: '最低提交成功率 %',
                maxP99: '最高提交 P99 ms',
                minReceipt: '最低回执回收率 %',
                minTps: '最低平均 PDU/s',
                minDelivery: '最低回执送达率 %',
                minEndToEnd: '最低端到端成功率 %',
                minMo: '最低专项上行接收率 %',
              }}
              choices={{
                classification: ['内部', '客户保密', '公开样例'].map((s) => [s, s]),
                baseline: [
                  ['', '不比较'],
                  ...runs
                    .filter((r) => r.id !== run?.id && ['completed', 'stopped', 'failed'].includes(r.status))
                    .map((r) => [r.id, r.name + ' · ' + new Date(r.started_at).toLocaleString()]),
                ],
              }}
              big={['environment', 'topology', 'scope', 'notes']}
            />
            <p>端到端成功率按最终送达数除以提交号码人次计算。回执回收率仅统计已返回标识的部分。</p>
            <p>
              未填的提交成功率与 P99 沿用已启用的任务 SLA。其他空项仅供观察。请勿填写号码、正文或访问凭据。
            </p>
          </article>
          <article className="st-preview" ref={reportArea}>
            <div className="st-row st-preview-heading">
              <h3>
                <BookOpenCheck size={19} />
                {doc ? '报告预览' : '客户交付件'}
              </h3>
              {admin &&
                button(
                  '查看历史定稿',
                  async () => {
                    const rows = await post<Row[]>('archives', { run: run?.id });
                    archiveList(rows);
                    if (!rows.length) throw Error('该任务还没有定稿');
                  },
                  '已读取历史定稿',
                  !run,
                )}
              {button(
                '生成预览',
                async () => {
                  preview(await post<Dossier>('preview', payload()));
                  turn(0);
                },
                '请复核后导出',
                !run,
              )}
            </div>
            {archives.map((a) => (
              <div key={a.id} className="st-row">
                {a.created} · {a.revision} · {a.id}
                {button('定稿 Word', () => exportFile('docx', a.id))}
                {button('定稿 PDF', () => exportFile('pdf', a.id))}
              </div>
            ))}
            {!doc ? (
              <>
                <div className="document-face">
                  <SignalArt />
                  <span>
                    <FileBarChart2 size={17} /> 短信平台性能测试报告
                  </span>
                  <strong>{form.project.trim() || '未填写项目名称'}</strong>
                  <span>
                    {form.client || '未填写交付对象'}　·　{form.revision || '待定版本'}　·　
                    {form.classification}
                  </span>
                </div>
                <p>预览后可下载可编辑的 Word 和嵌入中文字体的 PDF。迟到回执或补记改变结论时请重新预览。</p>
                <ol className="st-index">
                  {[
                    '验收摘要与指标判定',
                    '测试环境和执行参数',
                    '吞吐趋势及分位时延',
                    '业务漏斗与补记对照',
                    '状态、上行、计费核验',
                    '基线比较与复测建议',
                    '分通道统计',
                  ].map((n, i) => (
                    <li key={i}>
                      <span>0{i + 1}</span>
                      {n}
                    </li>
                  ))}
                </ol>
              </>
            ) : (
              <>
                <div className="st-row st-exports">
                  <h3>{doc.verdict}</h3>
                  {button('下载 Word', () => exportFile('docx'), '已生成 Word')}
                  {button('下载 PDF', () => exportFile('pdf'), '已生成 PDF')}
                  {admin &&
                    button(
                      '保存定稿',
                      async () => {
                        if (
                          !confirm('确认保存此版报告内容？后续回执变更不影响定稿，删除任务将同时删除定稿。')
                        )
                          throw Error('已取消');
                        await post('freeze', { ...payload(), expected: doc.id });
                        archiveList(await post<Row[]>('archives', { run: run?.id }));
                      },
                      '已归档当前报告',
                    )}
                </div>
                <p>
                  {doc.project} · {doc.client} · {doc.revision} · {doc.classification} · {doc.id}
                </p>
                <div className="st-row st-chapters">
                  {doc.pages.map((p, i) => (
                    <button key={i} aria-pressed={index === i} onClick={() => turn(i)}>
                      {i + 1} {p.title}
                    </button>
                  ))}
                </div>
                <h3>{doc.pages[index].title}</h3>
                <p>{doc.pages[index].intro}</p>
                {doc.pages[index].blocks.map((b, i) => (
                  <Block key={i} b={b} />
                ))}
              </>
            )}
          </article>
        </div>
      )}
      {tab === 1 && (
        <>
          {admin && ch && (
            <article>
              <h3>通道体检 · 静态检查</h3>
              <p>
                {ch.enabled ? '已启用' : '未启用'} ·{' '}
                {ch.local ? '内置挡板可用' : '需确认目标 ' + ch.host + ':' + ch.port} ·{' '}
                {ch.protocol.startsWith('http')
                  ? ch.callback
                    ? '已配置回调'
                    : '检查轮询或自动监听'
                  : '检查连接池状态'}{' '}
                · 连接 {ch.config.connections} · 窗口 {ch.config.windowSize}
              </p>
            </article>
          )}
          <article>
            <h3>链路追踪与业务对账</h3>
            <p>
              按通道、消息标识和号码关联。expectedStatus 填转换规则生效后的预期状态。price 和 charged
              以万分之一元为单位。相同业务键重新导入会更新证据，短信正文只保存摘要。
            </p>
            <label>
              可选状态规则，每行填写 通道ID,原始状态,预期状态。清单中的预期状态优先。
              <textarea
                rows={2}
                value={rules}
                onChange={(e) => mapRules(e.target.value)}
                placeholder="ch-test,DELIVRD,SF:0122"
              />
            </label>
            <div className="st-row">
              <button onClick={() => download(new Blob(['\ufeff' + cols + '\r\n']), 'evidence.csv')}>
                下载清单模板
              </button>
              <input
                type="file"
                aria-label="对账清单"
                accept=".csv"
                onChange={(e) => upload(e.target.files?.[0])}
              />
              {button(
                '导入清单',
                async () => {
                  const rows = parseCsvText(await csvFile!.text(), true);
                  if (!confirm('确认写入 ' + rows.length + ' 行核验数据？同键旧证据将被替换。'))
                    throw Error('已取消');
                  await post('evidence', {
                    run: run?.id,
                    rows,
                    rules: rules.trim() ? parseCsvText('channelId,raw,expected\n' + rules, true) : [],
                  });
                  preview(undefined);
                  await check(0);
                },
                '证据已导入',
                !csvFile || !run,
              )}
            </div>
            <div className="st-row">
              <input
                placeholder="消息 ID / 号码 / 上游 ID / 状态"
                value={filter}
                onChange={(e) => query(e.target.value)}
              />
              <label>
                <input type="checkbox" checked={diff} onChange={(e) => only(e.target.checked)} /> 仅差异
              </label>
              {button('查询核对', () => check(0), '核对完成', !run)}
            </div>
            {review && (
              <>
                <p>
                  本地业务键 {review.local} · 外部清单 {review.total} · 无清单 {review.unlisted} · 无本地记录{' '}
                  {review.missing} · 差异 {review.differences} · 金额差 {review.delta / 10000} 元
                </p>
                <Grid
                  heads={[
                    '通道',
                    '消息 ID',
                    '号码',
                    '上游 ID',
                    '提交',
                    '转发',
                    '原始状态',
                    '预期状态',
                    '最终状态',
                    '首次回执',
                    '最近回执',
                    '命中',
                    '修正',
                    '计费',
                    '核对',
                  ]}
                  rows={review.rows.map((r) => Object.values(r))}
                />
                <div className="st-row">
                  {button('上一页', () => check(offset - 200), '', !offset)}
                  {offset + review.rows.length} / {review.filtered}
                  {button('下一页', () => check(offset + 200), '', offset + 200 >= review.filtered)}
                  <button disabled={!review.rows.length} onClick={() => csv(review.rows, 'review')}>
                    导出本页
                  </button>
                </div>
              </>
            )}
          </article>
          <article>
            <h3>回执故障演练</h3>
            <p>在独立内存库依次写入失败、重复、成功、旧回执和新失败，调用实际覆盖与去重逻辑，不触发发送。</p>
            <div className="st-row">
              <select
                aria-label="覆盖策略"
                value={policy}
                onChange={(e) => {
                  select(e.target.value);
                  display([]);
                }}
              >
                {policies.map(([v, n]) => (
                  <option key={v} value={v}>
                    {n}
                  </option>
                ))}
              </select>
              {button('运行演练', async () => display(await post('drill', { policy })))}
            </div>
            {events.length > 0 && (
              <Grid
                heads={['输入', '业务时间', '生效状态', '命中', '冲突', '修正', '计费', '待裁决']}
                rows={events.map((e) => [
                  e.stat,
                  e.doneTime,
                  e.status,
                  e.hits,
                  e.conflicts,
                  e.corrections,
                  e.cost,
                  e.pendingId || '—',
                ])}
              />
            )}
          </article>
        </>
      )}
      {tab === 2 && (
        <>
          <article>
            <h3>计划队列</h3>
            <p>
              从压测页保存的计划中依次添加。通道独立运行时，每个通道各自执行一份完整负载。容量探索按倍增、二分、复测执行，实际速率至少达到目标的
              95%。
            </p>
            <div className="st-row">
              {!plans.length && <a href="#loadtest">先保存压测计划</a>}
              {plans.map((p) => (
                <button key={p.id} onClick={() => add([...sequence, p.id])}>
                  ＋ {p.name} · {p.qps} QPS
                </button>
              ))}
            </div>
            {sequence.map((id, i) => {
              const p = plans.find((p) => p.id === id);
              return (
                <div key={i} className="st-row">
                  {i + 1} · {p?.name} / {p?.mode} · {p?.channels.join(', ')}{' '}
                  <button onClick={() => add(sequence.filter((_, j) => i !== j))}>移出</button>
                </div>
              );
            })}
            <Fields
              labels={{
                mode: '执行方式',
                split: '通道调度',
                start: '启动时间（本地，空即立即）',
                repeat: '循环次数',
                wait: '间隔秒',
                failure: '失败处理',
                ...(job.mode === 'capacity'
                  ? {
                      low: '起始 QPS',
                      high: '最高 QPS',
                      seconds: '每档秒数',
                      rate: '最低成功率 %',
                      p99: '最高 P99 ms',
                    }
                  : {}),
                confirm: '非内置目标确认，按计划顺序逗号分隔',
              }}
              value={job}
              on={plan}
              choices={{
                mode: [
                  ['normal', '顺序执行'],
                  ['capacity', '自动容量探索'],
                ],
                split: [
                  ['no', '沿用原计划'],
                  ['yes', '按通道独立运行'],
                ],
                failure: [
                  ['stop', '终止'],
                  ['skip', '继续'],
                  ['retry', '重试一次'],
                ],
              }}
            />
            <p>
              本次目标{' '}
              {[...new Set(sequence.flatMap((id) => plans.find((p) => p.id === id)?.channels || []))]
                .map((id) => {
                  const c = channels.find((x) => x.id === id);
                  return c?.local ? c.name + '（本机）' : c?.host + ':' + c?.port;
                })
                .join(', ')}
            </p>
            {button(
              '确认编排',
              async () => {
                if (!confirm('将按所列计划发送短信，重试或循环会增加发送量。确认执行？'))
                  throw Error('已取消');
                await submit('schedule', {
                  ...Object.fromEntries(
                    ['repeat', 'wait', 'low', 'high', 'seconds', 'rate', 'p99'].map((k) => [
                      k,
                      Number(job[k]),
                    ]),
                  ),
                  plans: sequence,
                  start: job.start ? Date.parse(job.start) : 0,
                  failure: job.failure,
                  capacity: job.mode === 'capacity',
                  split: job.split === 'yes',
                  confirm: job.confirm,
                });
                add([]);
              },
              '已创建任务',
              !sequence.length,
            )}
          </article>
          {state.jobs
            .filter((j) => within(j.channels))
            .map((j) => (
              <article key={j.id}>
                <div className="st-row">
                  <b>{j.state}</b>
                  {j.channels.join(', ')} · {new Date(j.due).toLocaleString()}
                  {['等待', '执行中', '启动中'].includes(j.state) &&
                    button('取消任务', async () => {
                      if (!confirm('将停止当前阶段并取消后续执行，确认继续？')) throw Error('已放弃');
                      await submit('cancel', { id: j.id });
                    })}
                </div>
                {j.results.map((r) => (
                  <a key={r.id} className="block" href={'#reports?run=' + r.id}>
                    {r.id} · 目标 {r.qps} · 实测 {r.actual} · {r.passed ? '通过' : '未通过'}
                  </a>
                ))}
              </article>
            ))}
        </>
      )}

      {tab === 3 && (
        <>
          <article>
            <h3>上行专项</h3>
            <p>
              保持关联任务的本地通道在线，先确认挡板上行推送或轮询配置。用独立批次标识统计接收和重复数量。
            </p>
            <Fields
              labels={{ count: '上行条数', rate: '每秒条数', dest: '目的服务码' }}
              value={mo}
              on={batch}
            />
            <div className="st-row">
              {button(
                '启动上行',
                async () => {
                  if (!confirm('确认向所选通道对应的本地挡板发起上行专项？')) throw Error('已取消');
                  await post('mo', {
                    run: run?.id,
                    channel: ch?.id,
                    count: Number(mo.count),
                    rate: Number(mo.rate),
                    dest: mo.dest,
                  });
                  preview(undefined);
                },
                '已创建专项，请稍后核验接收',
                !ch || !run,
              )}
              {button(
                '核验接收',
                async () => inspect(await post('inspect', { run: run?.id })),
                '已更新',
                !run,
              )}
            </div>
            {info && (
              <Grid
                heads={['启动时间', '计划', '去重接收', '重复']}
                rows={info.batches.map((b) => [b.start, b.count, b.received, b.duplicates])}
              />
            )}
          </article>
          <article>
            <h3>可重现数据集</h3>
            <p>
              相同种子和参数生成相同 CSV。模板支持 {'{code}、{n}、{phone}'}
              。生成的号码可能对应真实用户，仅用于隔离挡板。
            </p>
            <Fields
              labels={{
                seed: '整数种子',
                count: '条数（最多 50000）',
                prefix: '号码前缀',
                pattern: '内容模板',
              }}
              value={data}
              on={gen}
              big={['pattern']}
            />
            {button('生成 CSV', async () =>
              csv(
                dataset(Number(data.seed), Number(data.count), data.prefix, data.pattern),
                'dataset-' + data.seed,
              ),
            )}
          </article>
        </>
      )}
      {tab === 4 && (
        <>
          <article>
            <h3>网络与服务器</h3>
            <p>
              HTTP 主进程按通道采样。服务器通过采集角色 POST /api/studio/metrics，字段为
              channel、cpu、memory、disk，使用率按百分数填写。
            </p>
            {button(
              '查看任务采样',
              async () => inspect(await post('inspect', { run: run?.id })),
              '已更新',
              !run,
            )}
            {info && (
              <p>
                {info.resources || '无服务器上报'}　{info.network || '无分段记录'}
              </p>
            )}
            <Grid
              heads={['最近上报', '通道', 'CPU %', '内存 %', '磁盘 %']}
              rows={state.monitor.latest.map((v) => [
                new Date(Number(v.at)).toLocaleString(),
                v.channel,
                v.cpu,
                v.memory,
                v.disk,
              ])}
            />
          </article>
          <article>
            <h3>后台告警</h3>
            <Fields
              labels={{ enabled: '告警记录', cpu: '服务器 CPU %', pending: '待回执上限', p99: 'P99 ms' }}
              value={limits}
              on={adjust}
              choices={{
                enabled: [
                  ['false', '停用'],
                  ['true', '开启'],
                ],
              }}
            />
            {button('保存阈值', () =>
              submit('limits', {
                enabled: limits.enabled === 'true',
                cpu: Number(limits.cpu),
                pending: Number(limits.pending),
                p99: Number(limits.p99),
              }),
            )}
            <Grid
              heads={['时间', '任务', '事件']}
              rows={state.monitor.alerts.map((v) => [
                new Date(Number(v.at)).toLocaleString(),
                v.run,
                v.reason,
              ])}
            />
          </article>
        </>
      )}
      {tab === 5 && ch && (
        <article>
          <h3>通道版本 · {ch.name}</h3>
          <p>保存窗口、并发、回执策略及字段映射。地址、账号、密码保持不变。变更后请重新连接已有会话。</p>
          <Fields
            value={config}
            on={change}
            labels={{
              connections: '连接数',
              windowSize: '窗口',
              receiptPolicy: '回执覆盖策略',
              receiptTimeOrder: '按业务时间防倒退',
              comment: '本次变更说明',
              ...(ch.protocol === 'http_gw' ? { profile: 'HTTP GW 自定义适配 · 留空恢复内置格式' } : {}),
            }}
            choices={{
              receiptPolicy: policies,
              receiptTimeOrder: [
                ['true', '开启'],
                ['false', '关闭'],
              ],
            }}
            big={['profile']}
          />
          {ch.protocol === 'http_gw' && (
            <>
              <p>
                request、response 和 callback 按标准字段映射为目标字段。format 支持 json 或 form，skipAuth
                跳过独立鉴权，ack 为回调应答正文。
              </p>
              <div className="st-row">
                <button onClick={() => change({ ...config, profile: profileSample })}>填入映射示例</button>
                {ch.mock &&
                  button('应用到挡板 ' + ch.mock, async () => {
                    if (!confirm('确认替换该挡板对所有调用方的字段映射？')) throw Error('已取消');
                    await submit('wireMock', {
                      id: ch.mock,
                      profile: config.profile ? JSON.parse(config.profile) : null,
                    });
                  })}
              </div>
            </>
          )}
          {button('保存通道版本', () =>
            submit('version', {
              channel: ch.id,
              updatedAt: ch.updatedAt,
              comment: config.comment,
              config: {
                connections: Number(config.connections),
                windowSize: Number(config.windowSize),
                receiptPolicy: config.receiptPolicy,
                receiptTimeOrder: config.receiptTimeOrder === 'true',
                wireProfile: config.profile ? JSON.parse(config.profile) : undefined,
              },
            }),
          )}
          {state.versions
            .filter((v) => v.channel === ch.id)
            .map((v) => (
              <details key={v.id}>
                <summary>
                  {new Date(Number(v.stamp)).toLocaleString()} · {v.comment}
                </summary>
                <pre>{JSON.stringify(JSON.parse(v.data), null, 2)}</pre>
                {button('恢复此版本', async () => {
                  if (!confirm('确认恢复该版本覆盖当前设置？')) throw Error('已取消');
                  await submit('version', {
                    channel: ch.id,
                    updatedAt: ch.updatedAt,
                    comment: '恢复 ' + v.comment.slice(0, 40),
                    restore: v.id,
                  });
                })}
              </details>
            ))}
        </article>
      )}
      {tab === 6 && (
        <>
          <article>
            <h3>项目环境</h3>
            <Fields labels={{ name: '项目名称', environment: '环境名称' }} value={group} on={groupEdit} />
            <div className="st-row">
              {state.channels.map((c) => (
                <label key={c.id}>
                  <input
                    type="checkbox"
                    checked={ids.includes(c.id)}
                    onChange={(e) => tick(e.target.checked ? [...ids, c.id] : ids.filter((x) => x !== c.id))}
                  />{' '}
                  {c.name}
                </label>
              ))}
            </div>
            {button('创建项目', async () => {
              await submit('project', { name: group.name, environment: group.environment, channels: ids });
              tick([]);
            })}
            <Grid
              heads={['项目', '环境', '授权通道']}
              rows={state.projects.map((p) => [p.name, p.environment, p.channels.join(', ')])}
            />
          </article>
          <article>
            <h3>项目成员</h3>
            <p>按通道授权，任务的所有通道都在项目内才可访问。成员仅可用交付工作台。采集口令仅能上报资源。</p>
            {!state.secured ? (
              <p>
                当前为本机免口令模式。多人使用前请配置 SMS_LAB_AUTH_TOKEN
                或管理口令文件并重启，再为成员分配权限。
              </p>
            ) : (
              <>
                <Fields
                  value={group}
                  on={groupEdit}
                  labels={{ user: '成员名称', role: '角色', project: '所属项目' }}
                  choices={{
                    role: [
                      ['viewer', '查看与导出'],
                      ['analyst', '核验与导出'],
                      ['agent', '服务器采集'],
                    ],
                    project: [
                      ['', '请选择'],
                      ...state.projects.map((p) => [p.id, p.name + ' / ' + p.environment]),
                    ],
                  }}
                />
                {button('签发成员口令', async () => {
                  issued(
                    (
                      await post<{ key: string }>('user', {
                        name: group.user,
                        project: group.project,
                        role: group.role,
                      })
                    ).key,
                  );
                  await load();
                })}
                {key && (
                  <label>
                    仅显示一次，妥善保存
                    <input readOnly value={key} onFocus={(e) => e.target.select()} />
                    <button onClick={() => issued('')}>隐藏</button>
                  </label>
                )}
                {state.users.map((u) => (
                  <div className="st-row" key={u.id}>
                    {u.name} · {u.role} · {state.projects.find((p) => p.id === u.project)?.name}
                    {button('撤销口令', async () => {
                      if (!confirm('确认立即撤销 ' + u.name + ' 的访问口令？')) throw Error('已取消');
                      issued('');
                      await submit('revoke', { id: u.id });
                    })}
                  </div>
                ))}
              </>
            )}
          </article>
        </>
      )}
    </section>
  );
}
