import { useEffect, useState } from 'react';
import type {
  MoMessageItem,
  MockGatewayConfig,
  MockInboxItem,
  ProtocolType,
} from '@sms-lab/shared';
import {
  ChevronDown,
  ChevronRight,
  Inbox,
  Power,
  Save,
  Send,
  Trash2,
} from 'lucide-react';
import { api } from '../api/client.ts';
import { PROTOCOL_META, ProtocolBadge } from '../components/StatusBadge.tsx';
import { useToast } from '../components/Toast.tsx';

const GATEWAY_ROLE_NAME: Record<ProtocolType, string> = {
  cmpp2: '模拟 ISMG 网关',
  cmpp3: '模拟 ISMG 网关',
  sgip12: '模拟 SMG 网关',
  smgp3: '模拟 SMGW 网关',
};

const FAULT_PRESETS = [
  {
    label: '理想零延迟',
    patch: { submitDelayMs: 0, submitFailRate: 0, reportDelayMs: 30, reportFailRate: 0, maxTps: 0 },
  },
  {
    label: '50ms 延迟',
    patch: { submitDelayMs: 50, submitFailRate: 0, reportDelayMs: 120, reportFailRate: 0, maxTps: 0 },
  },
  {
    label: '10% 拒收',
    patch: { submitDelayMs: 10, submitFailRate: 0.1, reportDelayMs: 60, reportFailRate: 0, maxTps: 0 },
  },
  {
    label: '20% 回执失败',
    patch: { submitDelayMs: 5, submitFailRate: 0, reportDelayMs: 80, reportFailRate: 0.2, maxTps: 0 },
  },
];

interface MockDraft {
  submitDelayMs: number;
  submitFailPct: number; // 0..100
  reportDelayMs: number;
  reportFailPct: number; // 0..100
  maxTps: number;
}

export function MockGatewayPage({
  mocks,
  inbox,
  moInbox,
  onRefresh,
}: {
  mocks: MockGatewayConfig[];
  inbox: MockInboxItem[];
  moInbox: MoMessageItem[];
  onRefresh: () => void;
}) {
  const { pushToast } = useToast();
  const [drafts, setDrafts] = useState<Record<string, MockDraft>>({});
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [filterProto, setFilterProto] = useState<string>('all');
  const [inboxTab, setInboxTab] = useState<'mt' | 'mo'>('mt');
  const [savingProto, setSavingProto] = useState<string | null>(null);

  const [moProto, setMoProto] = useState<ProtocolType>('cmpp2');
  const [moSrcPhone, setMoSrcPhone] = useState('13800138888');
  const [moDestId, setMoDestId] = useState('10690001');
  const [moContent, setMoContent] = useState('TD 退订确认回复');
  const [moPushing, setMoPushing] = useState(false);

  useEffect(() => {
    const next: Record<string, MockDraft> = {};
    for (const m of mocks) {
      next[m.protocol] = {
        submitDelayMs: m.submitDelayMs,
        submitFailPct: Math.round((m.submitFailRate ?? 0) * 100),
        reportDelayMs: m.reportDelayMs,
        reportFailPct: Math.round((m.reportFailRate ?? 0) * 100),
        maxTps: m.maxTps,
      };
    }
    setDrafts(next);
  }, [mocks]);

  const toggleMock = async (m: MockGatewayConfig) => {
    try {
      if (m.running) {
        await api.stopMock(m.protocol);
        pushToast('info', `已停止 ${PROTOCOL_META[m.protocol].label} 模拟网关`);
      } else {
        await api.startMock(m.protocol);
        pushToast('success', `已启动 ${PROTOCOL_META[m.protocol].label} 模拟网关 (:${m.port})`);
      }
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const saveConfig = async (protocol: ProtocolType, override?: Partial<MockGatewayConfig>) => {
    setSavingProto(protocol);
    try {
      const d = drafts[protocol];
      const payload: Partial<MockGatewayConfig> =
        override ??
        (d
          ? {
              submitDelayMs: d.submitDelayMs,
              submitFailRate: Math.min(1, Math.max(0, d.submitFailPct / 100)),
              reportDelayMs: d.reportDelayMs,
              reportFailRate: Math.min(1, Math.max(0, d.reportFailPct / 100)),
              maxTps: d.maxTps,
            }
          : {});
      await api.updateMock(protocol, payload);
      pushToast('success', `${PROTOCOL_META[protocol].label} 网关模拟参数已生效`);
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingProto(null);
    }
  };

  const handlePushMo = async () => {
    if (!moSrcPhone.trim() || !moContent.trim()) {
      pushToast('error', '请填写模拟主叫手机和上行内容');
      return;
    }
    setMoPushing(true);
    try {
      const res = await api.pushMockMo(moProto, {
        srcPhone: moSrcPhone.trim(),
        destId: moDestId.trim() || '10690000',
        content: moContent,
      });
      setInboxTab('mo');
      pushToast(
        'success',
        `已从 ${moProto.toUpperCase()} 网关推送 ${res.pushedSegments} 段上行 MO 报文`
      );
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setMoPushing(false);
    }
  };

  const filteredInbox =
    filterProto === 'all' ? inbox : inbox.filter((i) => i.protocol === filterProto);
  const filteredMoInbox =
    filterProto === 'all' ? moInbox : moInbox.filter((i) => i.protocol === filterProto);

  return (
    <div className="space-y-6">
      {/* 2x2 Carrier Simulator Rack Matrix */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {mocks.map((m) => {
          const d = drafts[m.protocol] ?? {};
          const meta = PROTOCOL_META[m.protocol];
          return (
            <section
              key={m.protocol}
              className="rounded-[10px] border border-line bg-panel p-4 shadow-panel space-y-3.5"
              style={{ borderLeftWidth: '4px', borderLeftColor: meta.color }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2.5">
                    <ProtocolBadge protocol={m.protocol} showCarrier />
                    <h2 className="text-sm font-semibold text-ink">
                      {GATEWAY_ROLE_NAME[m.protocol]}
                    </h2>
                    <span
                      className={`inline-flex items-center gap-1 text-xs font-medium ${
                        m.running ? 'text-ok' : 'text-ink-3'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          m.running ? 'bg-ok' : 'bg-line-strong'
                        }`}
                      />
                      {m.running ? '运行中' : '已停止'}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-3 font-mono text-xs text-ink-3 tabular-nums">
                    <span>
                      监听 {m.host}:{m.port}
                    </span>
                    {m.sgipCallbackPort && <span>回执推往 127.0.0.1:{m.sgipCallbackPort}</span>}
                  </div>
                </div>

                <button
                  onClick={() => toggleMock(m)}
                  className={`inline-flex items-center gap-1.5 rounded-[5px] border px-3 py-1.5 text-xs font-medium transition-colors ${
                    m.running
                      ? 'border-line-strong bg-panel text-ink-2 hover:border-danger hover:text-danger'
                      : 'border-brand bg-brand text-white hover:bg-brand-hover'
                  }`}
                >
                  <Power className="h-3.5 w-3.5" />
                  <span>{m.running ? '停止网关' : '启动网关'}</span>
                </button>
              </div>

              {/* Counters Ledger */}
              <div className="grid grid-cols-3 divide-x divide-line rounded-[6px] border border-line bg-bench text-center">
                <div className="py-2">
                  <div className="text-[11px] text-ink-3">活动会话</div>
                  <div className="mt-0.5 font-mono text-sm font-semibold text-brand tabular-nums">
                    {m.activeSessions}
                  </div>
                </div>
                <div className="py-2">
                  <div className="text-[11px] text-ink-3">接收 / 拒收</div>
                  <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
                    <span className="text-ok">{m.totalReceived}</span>
                    <span className="mx-1 text-line-strong">/</span>
                    <span className="text-danger">{m.totalFailed}</span>
                  </div>
                </div>
                <div className="py-2">
                  <div className="text-[11px] text-ink-3">已推回执</div>
                  <div className="mt-0.5 font-mono text-sm font-semibold text-ink tabular-nums">
                    {m.totalReportsSent}
                  </div>
                </div>
              </div>

              {/* 5 Parameter Inputs */}
              <div className="grid grid-cols-2 items-end gap-2.5 sm:grid-cols-3 xl:grid-cols-5">
                <div>
                  <label className="mb-1 block text-[11px] text-ink-2">
                    Submit 延迟 (ms)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={d.submitDelayMs ?? 0}
                    onChange={(e) =>
                      setDrafts((p) => ({
                        ...p,
                        [m.protocol]: { ...p[m.protocol], submitDelayMs: Number(e.target.value) },
                      }))
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2 font-mono text-[13px] tabular-nums"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-ink-2">
                    Submit 失败率 (%)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={d.submitFailPct ?? 0}
                    onChange={(e) =>
                      setDrafts((p) => ({
                        ...p,
                        [m.protocol]: {
                          ...p[m.protocol],
                          submitFailPct: Math.min(100, Math.max(0, Number(e.target.value))),
                        },
                      }))
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2 font-mono text-[13px] tabular-nums"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-ink-2">
                    回执延迟 (ms)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={d.reportDelayMs ?? 0}
                    onChange={(e) =>
                      setDrafts((p) => ({
                        ...p,
                        [m.protocol]: { ...p[m.protocol], reportDelayMs: Number(e.target.value) },
                      }))
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2 font-mono text-[13px] tabular-nums"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-ink-2">
                    回执失败率 (%)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={d.reportFailPct ?? 0}
                    onChange={(e) =>
                      setDrafts((p) => ({
                        ...p,
                        [m.protocol]: {
                          ...p[m.protocol],
                          reportFailPct: Math.min(100, Math.max(0, Number(e.target.value))),
                        },
                      }))
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2 font-mono text-[13px] tabular-nums"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-ink-2">
                    限速上限 (TPS)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={d.maxTps ?? 0}
                    onChange={(e) =>
                      setDrafts((p) => ({
                        ...p,
                        [m.protocol]: { ...p[m.protocol], maxTps: Number(e.target.value) },
                      }))
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2 font-mono text-[13px] tabular-nums"
                  />
                </div>
              </div>

              {/* Combined Footer */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-ink-3">快捷注入：</span>
                  {FAULT_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      onClick={() => saveConfig(m.protocol, preset.patch)}
                      disabled={savingProto === m.protocol}
                      className="rounded-[4px] border border-line bg-bench px-2 py-0.5 text-[11px] text-ink-2 hover:border-brand hover:text-brand"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                <button
                  onClick={() => saveConfig(m.protocol)}
                  disabled={savingProto === m.protocol}
                  className="inline-flex items-center gap-1.5 rounded-[5px] border border-line-strong bg-bench px-3 py-1.5 text-xs font-medium text-ink hover:border-brand hover:bg-panel hover:text-brand"
                >
                  <Save className="h-3.5 w-3.5 text-brand" />
                  <span>应用模拟参数</span>
                </button>
              </div>
            </section>
          );
        })}
      </div>

      {/* MO Uplink Simulator */}
      <section className="rounded-[10px] border border-line bg-panel p-4 shadow-panel space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-ink">上行短信 (MO) 反向推送模拟</h2>
            <p className="text-xs text-ink-3">
              模拟手机终端向运营商网关回复短信（如 TD 退订、上行验证码、长上行回复），经 DELIVER 帧推送至本平台记录
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            {[
              { label: 'TD退订', text: 'TD' },
              { label: '回复确认', text: 'YES 确认续费' },
              { label: 'Emoji回复', text: '收到感谢 🎉👍' },
              {
                label: '长上行拆分',
                text: '上行长短信测试：这是一段超过70个字符的手机终端回复内容，用于验证网关反向拆片与DELIVER重组是否正确无损！',
              },
            ].map((q) => (
              <button
                key={q.label}
                type="button"
                onClick={() => setMoContent(q.text)}
                className="rounded-[4px] border border-line bg-bench px-2 py-0.5 text-ink-2 hover:border-brand hover:text-brand"
              >
                {q.label}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[130px_160px_150px_minmax(0,1fr)_auto]">
          <select
            value={moProto}
            onChange={(e) => setMoProto(e.target.value as ProtocolType)}
            className="h-9 rounded-[6px] border border-line-strong bg-panel px-2.5 text-xs text-ink"
          >
            <option value="cmpp2">CMPP 2.0</option>
            <option value="cmpp3">CMPP 3.0</option>
            <option value="sgip12">SGIP 1.2</option>
            <option value="smgp3">SMGP 3.0</option>
          </select>
          <input
            value={moSrcPhone}
            onChange={(e) => setMoSrcPhone(e.target.value)}
            placeholder="主叫手机号"
            className="h-9 rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-xs text-ink tabular-nums"
          />
          <input
            value={moDestId}
            onChange={(e) => setMoDestId(e.target.value)}
            placeholder="目的特服号"
            className="h-9 rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-xs text-ink tabular-nums"
          />
          <input
            value={moContent}
            onChange={(e) => setMoContent(e.target.value)}
            placeholder="输入上行回复内容..."
            className="h-9 rounded-[6px] border border-line-strong bg-panel px-3 text-xs text-ink"
          />
          <button
            type="button"
            onClick={handlePushMo}
            disabled={moPushing}
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-[6px] bg-brand px-4 text-xs font-semibold text-white hover:bg-brand-hover disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" />
            <span>{moPushing ? '推送中...' : '推送上行 MO'}</span>
          </button>
        </div>
      </section>

      {/* Mock Inbox (MT + MO Tabs) */}
      <section className="rounded-[10px] border border-line bg-panel shadow-panel">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center rounded-[6px] border border-line bg-well p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setInboxTab('mt')}
                className={`rounded-[4px] px-3 py-1 font-medium transition-colors ${
                  inboxTab === 'mt' ? 'bg-panel text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                }`}
              >
                下行收件箱 MT ({filteredInbox.length})
              </button>
              <button
                type="button"
                onClick={() => setInboxTab('mo')}
                className={`rounded-[4px] px-3 py-1 font-medium transition-colors ${
                  inboxTab === 'mo' ? 'bg-panel text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                }`}
              >
                上行 MO 记录 ({filteredMoInbox.length})
              </button>
            </div>
            <span className="text-xs text-ink-3">
              {inboxTab === 'mt'
                ? '自动重组长短信，点击可展开各分片 UDH/Hex'
                : '接收网关推送的 DELIVER / MO 上行短信并自动重组'}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <select
              value={filterProto}
              onChange={(e) => setFilterProto(e.target.value)}
              className="rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 text-xs text-ink"
            >
              <option value="all">全部协议</option>
              <option value="cmpp2">CMPP 2.0</option>
              <option value="cmpp3">CMPP 3.0</option>
              <option value="sgip12">SGIP 1.2</option>
              <option value="smgp3">SMGP 3.0</option>
            </select>
            <button
              onClick={async () => {
                if (inboxTab === 'mt') {
                  await api.clearMockInbox();
                  pushToast('info', '已清空 Mock 下行收件箱');
                } else {
                  await api.clearMoInbox();
                  pushToast('info', '已清空上行 MO 记录');
                }
                onRefresh();
              }}
              className="inline-flex items-center gap-1 rounded-[5px] border border-line-strong bg-panel px-3 py-1.5 text-xs text-ink-2 hover:bg-bench"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{inboxTab === 'mt' ? '清空收件箱' : '清空 MO'}</span>
            </button>
          </div>
        </div>

        {inboxTab === 'mo' ? (
          <div className="divide-y divide-line">
            {filteredMoInbox.length === 0 ? (
              <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
                <div className="flex h-10 w-10 items-center justify-center rounded-full border border-line bg-bench text-ink-3">
                  <Inbox className="h-5 w-5" />
                </div>
                <p className="mt-3 text-xs font-medium text-ink-2">暂无上行 MO 记录</p>
                <p className="mt-1 text-xs text-ink-3">
                  可在上方使用「推送上行 MO」验证网关 DELIVER 推送与长上行重组能力
                </p>
              </div>
            ) : (
              filteredMoInbox.slice(0, 50).map((mo) => (
                <div key={mo.id} className="px-4 py-3 hover:bg-hover">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <ProtocolBadge protocol={mo.protocol} />
                        <span className="font-mono font-medium text-ink tabular-nums">
                          {mo.srcPhone} → {mo.destId}
                        </span>
                        <span className="font-mono text-[11px] text-ink-3">
                          Fmt={mo.msgFmt}
                        </span>
                        {mo.isLongSms && (
                          <span className="rounded-[4px] border border-ok/30 bg-ok/10 px-1.5 py-0.5 font-mono text-[11px] text-ok">
                            上行长短信已重组
                          </span>
                        )}
                      </div>
                      <div className="text-sm text-ink whitespace-pre-wrap break-all">
                        {mo.text}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] text-ink-3 tabular-nums">
                      {new Date(mo.receivedAt).toLocaleTimeString('zh-CN')}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        ) : (
        <div className="divide-y divide-line">
          {filteredInbox.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-full border border-line bg-bench text-ink-3">
                <Inbox className="h-5 w-5" />
              </div>
              <p className="mt-3 text-xs font-medium text-ink-2">暂无网关收件记录</p>
              <p className="mt-1 text-xs text-ink-3">
                前往「场景实验室」或「压测编排」发送短信后，此处将实时展示并重组长短信内容
              </p>
            </div>
          ) : (
            filteredInbox.slice(0, 50).map((item) => {
              const expanded = expandedId === item.id;
              return (
                <div key={item.id} className="px-4 py-3 hover:bg-hover">
                  <button
                    onClick={() => setExpandedId(expanded ? null : item.id)}
                    className="flex w-full items-start justify-between gap-3 text-left"
                  >
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2.5 text-xs">
                        {expanded ? (
                          <ChevronDown className="h-3.5 w-3.5 text-ink-3" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 text-ink-3" />
                        )}
                        <ProtocolBadge protocol={item.protocol} />
                        <span className="font-mono font-medium text-ink tabular-nums">
                          {item.phone}
                        </span>
                        <span className="text-ink-3">{item.encodingName}</span>
                        {item.isLongSms && (
                          <span
                            className={`rounded-[4px] border px-1.5 py-0.5 font-mono text-[11px] tabular-nums ${
                              item.completed
                                ? 'border-ok/30 bg-ok/10 text-ok'
                                : 'border-warn/30 bg-warn/10 text-warn'
                            }`}
                          >
                            长短信 {item.receivedParts}/{item.totalParts} (Ref {item.refNum})
                          </span>
                        )}
                      </div>
                      <div className="pl-5 text-sm text-ink whitespace-pre-wrap break-all">
                        {item.text}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] text-ink-3 tabular-nums">
                      {new Date(item.updatedAt).toLocaleTimeString('zh-CN')}
                    </span>
                  </button>

                  {expanded && (
                    <div className="mt-3 space-y-2 pl-5">
                      {item.segments.map((seg) => (
                        <div
                          key={seg.seq}
                          className="rounded-[5px] border border-scope-line bg-scope p-2.5 font-mono text-[11px] text-[#E6EDF5]"
                        >
                          <div className="flex flex-wrap gap-3 text-[#94A3B8]">
                            <span className="font-semibold text-[#7DD3FC]">
                              分片 {seg.seq}/{seg.total} ({seg.rawLength}B)
                            </span>
                            {seg.udhHex && (
                              <span className="text-[#FBBF24]">UDH {seg.udhHex}</span>
                            )}
                          </div>
                          <div className="mt-1 break-all text-[#34D399]">{seg.bodyHex}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
        )}
      </section>
    </div>
  );
}
