import { useEffect, useRef, useState } from 'react';
import type {
  ChannelConfig,
  ChannelDispatchMode,
  EncodingMode,
  LoadMode,
  LoadTestConfig,
  LoadTestPlan,
  PacketCaptureMode,
  PhoneMode,
  RateLimitUnit,
  SmsTemplate,
  UdhMode,
} from '@sms-lab/shared';
import {
  BookmarkPlus,
  ChevronDown,
  ChevronUp,
  Play,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { api } from '../api/client.ts';
import { PROTOCOL_META, ProtocolBadge } from '../components/StatusBadge.tsx';
import { useToast } from '../components/Toast.tsx';

function LoadProfilePreviewSvg({
  loadMode,
  targetQps,
  stepStartQps,
  stepIncrementQps,
  stepIntervalSec,
  stepMaxQps,
  burstBaseQps,
  burstPeakQps,
  burstCycleSec,
  burstPeakSec,
  durationSec,
}: {
  loadMode: LoadMode;
  targetQps: number;
  stepStartQps: number;
  stepIncrementQps: number;
  stepIntervalSec: number;
  stepMaxQps: number;
  burstBaseQps: number;
  burstPeakQps: number;
  burstCycleSec: number;
  burstPeakSec: number;
  durationSec: number;
}) {
  const w = 280;
  const h = 92;
  const padX = 8;
  const padY = 12;
  const innerW = w - padX * 2;
  const innerH = h - padY * 2;
  const totalSec = Math.max(4, durationSec || 20);

  const sampleAt = (sec: number): number => {
    switch (loadMode) {
      case 'step': {
        const idx = Math.floor(sec / Math.max(1, stepIntervalSec));
        return Math.min(stepMaxQps, Math.max(1, stepStartQps + idx * stepIncrementQps));
      }
      case 'burst': {
        const c = Math.max(2, burstCycleSec);
        const p = Math.max(1, Math.min(c, burstPeakSec));
        return sec % c < p ? burstPeakQps : burstBaseQps;
      }
      default:
        return Math.max(1, targetQps);
    }
  };

  const samples: Array<{ t: number; qps: number }> = [];
  const steps = 40;
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * totalSec;
    samples.push({ t, qps: sampleAt(t) });
  }
  const maxQ = Math.max(10, ...samples.map((s) => s.qps)) * 1.15;

  const points = samples
    .map((pt, i) => {
      const x = padX + (i / steps) * innerW;
      const y = padY + innerH - (pt.qps / maxQ) * innerH;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      className="w-full rounded-[6px] border border-scope-line bg-scope-canvas"
    >
      <line x1={padX} y1={padY + innerH} x2={w - padX} y2={padY + innerH} stroke="var(--scope-grid)" />
      <line
        x1={padX}
        y1={padY + innerH / 2}
        x2={w - padX}
        y2={padY + innerH / 2}
        stroke="var(--scope-grid)"
        strokeDasharray="3 3"
      />
      <polyline fill="none" stroke="var(--scope-sky)" strokeWidth="2" points={points} />
    </svg>
  );
}

export interface LoadTestDraftState {
  name: string;
  selectedChannels: string[];
  loadMode: LoadMode;
  rateLimitUnit: RateLimitUnit;
  batchPhonesPerSubmit: number;
  targetQps: number;
  stepStartQps: number;
  stepIncrementQps: number;
  stepIntervalSec: number;
  stepMaxQps: number;
  burstBaseQps: number;
  burstPeakQps: number;
  burstCycleSec: number;
  burstPeakSec: number;
  totalMessages: number;
  durationSec: number;
  connectionsPerChannel: number;
  useChannelConnections?: boolean;
  channelDispatchMode?: ChannelDispatchMode;
  channelWeights?: Record<string, number>;
  windowSize: number;
  encodingMode: EncodingMode;
  udhMode: UdhMode;
  phoneMode: PhoneMode;
  phonePrefix: string;
  phonePoolText: string;
  enableReportTracking: boolean;
  drainTimeoutSec: number;
  normalizeCrlf: boolean;
  packetCaptureMode: PacketCaptureMode;
  packetSampleRate: number;
  loadWorkers: number;
  advancedOpen: boolean;
  slaEnabled: boolean;
  minSuccessRatePct: number;
  maxP99LatencyMs: number;
  maxConsecutiveFailures: number;
  autoStopOnBreach: boolean;
  webhookUrl: string;
  selectedPlanId: string;
  weights: Record<string, number>;
  weightsInitialized: boolean;
}

export function LoadTestConfigPage({
  channels,
  templates,
  isRunning,
  draft,
  onDraftChange,
  prefillConfig,
  onConsumePrefill,
  onSelectedChannelsChange,
  onStarted,
}: {
  channels: ChannelConfig[];
  templates: SmsTemplate[];
  isRunning: boolean;
  draft?: LoadTestDraftState | null;
  onDraftChange?: (draft: LoadTestDraftState) => void;
  prefillConfig?: LoadTestConfig | null;
  onConsumePrefill?: () => void;
  onSelectedChannelsChange?: (ids: string[]) => void;
  onStarted: () => void;
}) {
  const { pushToast } = useToast();
  const [name, setName] = useState(draft?.name ?? '三大运营商全场景混压测试');
  const [selectedChannels, setSelectedChannels] = useState<string[]>(
    draft?.selectedChannels ?? []
  );
  const [loadMode, setLoadMode] = useState<LoadMode>(draft?.loadMode ?? 'constant');
  const [rateLimitUnit, setRateLimitUnit] = useState<RateLimitUnit>(
    draft?.rateLimitUnit ?? 'logical'
  );
  const [batchPhonesPerSubmit, setBatchPhonesPerSubmit] = useState(
    draft?.batchPhonesPerSubmit ?? 1
  );
  const [targetQps, setTargetQps] = useState(draft?.targetQps ?? 100);
  const [stepStartQps, setStepStartQps] = useState(draft?.stepStartQps ?? 20);
  const [stepIncrementQps, setStepIncrementQps] = useState(draft?.stepIncrementQps ?? 30);
  const [stepIntervalSec, setStepIntervalSec] = useState(draft?.stepIntervalSec ?? 5);
  const [stepMaxQps, setStepMaxQps] = useState(draft?.stepMaxQps ?? 200);
  const [burstBaseQps, setBurstBaseQps] = useState(draft?.burstBaseQps ?? 30);
  const [burstPeakQps, setBurstPeakQps] = useState(draft?.burstPeakQps ?? 300);
  const [burstCycleSec, setBurstCycleSec] = useState(draft?.burstCycleSec ?? 12);
  const [burstPeakSec, setBurstPeakSec] = useState(draft?.burstPeakSec ?? 4);
  const [totalMessages, setTotalMessages] = useState(draft?.totalMessages ?? 1000);
  const [durationSec, setDurationSec] = useState(draft?.durationSec ?? 20);
  const [connectionsPerChannel, setConnectionsPerChannel] = useState(
    draft?.connectionsPerChannel ?? 2
  );
  const [useChannelConnections, setUseChannelConnections] = useState(
    draft?.useChannelConnections ?? false
  );
  const [channelDispatchMode, setChannelDispatchMode] = useState<ChannelDispatchMode>(
    draft?.channelDispatchMode ?? 'equal'
  );
  const [channelWeights, setChannelWeights] = useState<Record<string, number>>(
    draft?.channelWeights ?? {}
  );
  const [windowSize, setWindowSize] = useState(draft?.windowSize ?? 64);
  const [encodingMode, setEncodingMode] = useState<EncodingMode>(
    draft?.encodingMode ?? 'auto'
  );
  const [udhMode, setUdhMode] = useState<UdhMode>(draft?.udhMode ?? '6byte');
  const [phoneMode, setPhoneMode] = useState<PhoneMode>(draft?.phoneMode ?? 'sequence');
  const [phonePrefix, setPhonePrefix] = useState(draft?.phonePrefix ?? '1380013');
  const [phonePoolText, setPhonePoolText] = useState(draft?.phonePoolText ?? '');
  const [enableReportTracking, setEnableReportTracking] = useState(
    draft?.enableReportTracking ?? true
  );
  const [drainTimeoutSec, setDrainTimeoutSec] = useState(draft?.drainTimeoutSec ?? 3);
  const [normalizeCrlf, setNormalizeCrlf] = useState(draft?.normalizeCrlf ?? false);
  const [packetCaptureMode, setPacketCaptureMode] = useState<PacketCaptureMode>(
    draft?.packetCaptureMode ?? 'all'
  );
  const [packetSampleRate, setPacketSampleRate] = useState(draft?.packetSampleRate ?? 100);
  const [loadWorkers, setLoadWorkers] = useState(draft?.loadWorkers ?? 0);

  const [advancedOpen, setAdvancedOpen] = useState(draft?.advancedOpen ?? false);
  const [slaEnabled, setSlaEnabled] = useState(draft?.slaEnabled ?? false);
  const [minSuccessRatePct, setMinSuccessRatePct] = useState(
    draft?.minSuccessRatePct ?? 95
  );
  const [maxP99LatencyMs, setMaxP99LatencyMs] = useState(draft?.maxP99LatencyMs ?? 500);
  const [maxConsecutiveFailures, setMaxConsecutiveFailures] = useState(
    draft?.maxConsecutiveFailures ?? 20
  );
  const [autoStopOnBreach, setAutoStopOnBreach] = useState(
    draft?.autoStopOnBreach ?? true
  );
  const [webhookUrl, setWebhookUrl] = useState(draft?.webhookUrl ?? '');

  const [plans, setPlans] = useState<LoadTestPlan[]>([]);
  const [selectedPlanId, setSelectedPlanId] = useState(draft?.selectedPlanId ?? '');
  const [planNameInput, setPlanNameInput] = useState('');

  const [weights, setWeights] = useState<Record<string, number>>(draft?.weights ?? {});
  const weightsInitializedRef = useRef(Boolean(draft?.weightsInitialized));
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onSelectedChannelsChange?.(selectedChannels);
  }, [selectedChannels, onSelectedChannelsChange]);

  useEffect(() => {
    onDraftChange?.({
      name,
      selectedChannels,
      loadMode,
      rateLimitUnit,
      batchPhonesPerSubmit,
      targetQps,
      stepStartQps,
      stepIncrementQps,
      stepIntervalSec,
      stepMaxQps,
      burstBaseQps,
      burstPeakQps,
      burstCycleSec,
      burstPeakSec,
      totalMessages,
      durationSec,
      connectionsPerChannel,
      useChannelConnections,
      channelDispatchMode,
      channelWeights,
      windowSize,
      encodingMode,
      udhMode,
      phoneMode,
      phonePrefix,
      phonePoolText,
      enableReportTracking,
      drainTimeoutSec,
      normalizeCrlf,
      packetCaptureMode,
      packetSampleRate,
      loadWorkers,
      advancedOpen,
      slaEnabled,
      minSuccessRatePct,
      maxP99LatencyMs,
      maxConsecutiveFailures,
      autoStopOnBreach,
      webhookUrl,
      selectedPlanId,
      weights,
      weightsInitialized: weightsInitializedRef.current,
    });
  }, [
    onDraftChange,
    name,
    selectedChannels,
    loadMode,
    rateLimitUnit,
    batchPhonesPerSubmit,
    targetQps,
    stepStartQps,
    stepIncrementQps,
    stepIntervalSec,
    stepMaxQps,
    burstBaseQps,
    burstPeakQps,
    burstCycleSec,
    burstPeakSec,
    totalMessages,
    durationSec,
    connectionsPerChannel,
    useChannelConnections,
    channelDispatchMode,
    channelWeights,
    windowSize,
    encodingMode,
    udhMode,
    phoneMode,
    phonePrefix,
    phonePoolText,
    enableReportTracking,
    drainTimeoutSec,
    normalizeCrlf,
    packetCaptureMode,
    packetSampleRate,
    loadWorkers,
    advancedOpen,
    slaEnabled,
    minSuccessRatePct,
    maxP99LatencyMs,
    maxConsecutiveFailures,
    autoStopOnBreach,
    webhookUrl,
    selectedPlanId,
    weights,
  ]);

  const applyConfig = (cfg: LoadTestConfig) => {
    setName(cfg.name);
    const validIds =
      channels.length > 0
        ? cfg.channelIds.filter((id) =>
            channels.some((c) => c.id === id && c.enabled !== false)
          )
        : cfg.channelIds;
    setSelectedChannels(Array.from(new Set(validIds)));
    setLoadMode(cfg.loadMode);
    setRateLimitUnit(cfg.rateLimitUnit ?? 'logical');
    setBatchPhonesPerSubmit(cfg.batchPhonesPerSubmit ?? 1);
    setTargetQps(cfg.targetQps);
    setStepStartQps(cfg.stepStartQps);
    setStepIncrementQps(cfg.stepIncrementQps);
    setStepIntervalSec(cfg.stepIntervalSec);
    setStepMaxQps(cfg.stepMaxQps);
    setBurstBaseQps(cfg.burstBaseQps);
    setBurstPeakQps(cfg.burstPeakQps);
    setBurstCycleSec(cfg.burstCycleSec);
    setBurstPeakSec(cfg.burstPeakSec);
    setTotalMessages(cfg.totalMessages);
    setDurationSec(cfg.durationSec);
    setConnectionsPerChannel(cfg.connectionsPerChannel);
    setUseChannelConnections(Boolean(cfg.useChannelConnections));
    setChannelDispatchMode(cfg.channelDispatchMode ?? 'equal');
    setChannelWeights(cfg.channelWeights ?? {});
    setWindowSize(cfg.windowSize);
    setEncodingMode(cfg.encodingMode);
    setUdhMode(cfg.udhMode);
    setPhoneMode(cfg.phoneMode);
    setPhonePrefix(cfg.phonePrefix);
    setPhonePoolText((cfg.phonePool ?? []).join('\n'));
    setEnableReportTracking(cfg.enableReportTracking);
    setDrainTimeoutSec(cfg.drainTimeoutSec);
    setNormalizeCrlf(cfg.normalizeCrlf);
    setPacketCaptureMode(cfg.packetCaptureMode ?? 'all');
    setPacketSampleRate(cfg.packetSampleRate ?? 100);
    setLoadWorkers(cfg.loadWorkers ?? 0);
    if (cfg.sla) {
      setSlaEnabled(cfg.sla.enabled);
      setMinSuccessRatePct(cfg.sla.minSuccessRatePct);
      setMaxP99LatencyMs(cfg.sla.maxP99LatencyMs);
      setMaxConsecutiveFailures(cfg.sla.maxConsecutiveFailures);
      setAutoStopOnBreach(cfg.sla.autoStopOnBreach);
      if (cfg.sla.enabled) setAdvancedOpen(true);
    } else {
      setSlaEnabled(false);
    }
    setWebhookUrl(cfg.webhookUrl ?? '');
    if (cfg.webhookUrl) setAdvancedOpen(true);
    const nextW: Record<string, number> = {};
    for (const s of cfg.scenarios) {
      nextW[s.templateId] = s.weight;
    }
    weightsInitializedRef.current = true;
    setWeights(nextW);
  };

  useEffect(() => {
    api.listPlans().then(setPlans).catch(() => {});
  }, []);

  // Reconcile selectedChannels whenever channels change (prune disabled or deleted channels)
  useEffect(() => {
    if (channels.length === 0) return;
    setSelectedChannels((prev) => {
      const next = prev.filter((id) =>
        channels.some((c) => c.id === id && c.enabled !== false)
      );
      return next.length === prev.length ? prev : next;
    });
  }, [channels]);

  useEffect(() => {
    if (prefillConfig) {
      applyConfig(prefillConfig);
      onConsumePrefill?.();
      pushToast('info', `已回填配置：「${prefillConfig.name}」`);
    }
  }, [prefillConfig]);

  useEffect(() => {
    if (!weightsInitializedRef.current && templates.length > 0) {
      weightsInitializedRef.current = true;
      const init: Record<string, number> = {};
      for (const t of templates.slice(0, 4)) {
        init[t.id] = 1;
      }
      setWeights(init);
    }
  }, [templates]);

  const parsePhonePool = (): string[] =>
    phonePoolText
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 3);

  const toggleChannel = (id: string) => {
    setSelectedChannels((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const selectAllScenariosMix = () => {
    const next: Record<string, number> = {};
    for (const t of templates) {
      next[t.id] = 1;
    }
    setWeights(next);
    setSelectedChannels(channels.filter((c) => c.enabled !== false).map((c) => c.id));
    pushToast('info', '已勾选全部已启用协议通道与全场景混合模板');
  };

  const activeScenariosCount = Object.values(weights).filter((w) => w > 0).length;
  const totalConnections = useChannelConnections
    ? selectedChannels.reduce((sum, id) => {
        const ch = channels.find((c) => c.id === id);
        return sum + Math.max(1, Math.min(200, ch?.connections ?? 2));
      }, 0)
    : selectedChannels.length * Math.max(1, connectionsPerChannel);
  const totalWindowSlots = totalConnections * Math.max(1, windowSize);
  const parsedPool = parsePhonePool();

  const buildConfig = (): LoadTestConfig | null => {
    const scenarios = Object.entries(weights)
      .filter(([, w]) => w > 0)
      .map(([templateId, weight]) => ({ templateId, weight }));

    if (selectedChannels.length === 0) {
      setError('请至少选择一个目标协议通道');
      return null;
    }
    if (scenarios.length === 0) {
      setError('请至少勾选一个短信场景模板（权重需大于 0）');
      return null;
    }
    if (phoneMode === 'pool' && parsedPool.length === 0) {
      setError('自定义号码池模式下请导入或粘贴至少一个有效手机号');
      return null;
    }

    return {
      name,
      channelIds: selectedChannels,
      loadMode,
      rateLimitUnit,
      batchPhonesPerSubmit,
      targetQps,
      stepStartQps,
      stepIncrementQps,
      stepIntervalSec,
      stepMaxQps,
      burstBaseQps,
      burstPeakQps,
      burstCycleSec,
      burstPeakSec,
      totalMessages,
      durationSec,
      connectionsPerChannel,
      useChannelConnections,
      channelDispatchMode,
      channelWeights:
        channelDispatchMode === 'weighted'
          ? Object.fromEntries(
              selectedChannels.map((id) => [
                id,
                Math.max(1, Math.min(100, channelWeights[id] ?? 1)),
              ])
            )
          : undefined,
      windowSize,
      encodingMode,
      udhMode,
      phoneMode,
      phonePrefix,
      phonePool: parsedPool,
      scenarios,
      enableReportTracking,
      drainTimeoutSec,
      normalizeCrlf,
      packetCaptureMode,
      packetSampleRate: Math.max(1, Math.min(10000, Math.round(packetSampleRate || 100))),
      loadWorkers: Math.max(0, Math.min(16, Math.round(loadWorkers || 0))),
      sla: slaEnabled
        ? {
            enabled: true,
            minSuccessRatePct,
            maxP99LatencyMs,
            maxConsecutiveFailures,
            autoStopOnBreach,
          }
        : undefined,
      webhookUrl: webhookUrl.trim() || undefined,
    };
  };

  const handleSavePlan = async () => {
    setError(null);
    const cfg = buildConfig();
    if (!cfg) return;
    const planTitle = planNameInput.trim() || name.trim() || '未命名方案';
    try {
      const saved = await api.createPlan({
        id: selectedPlanId || undefined,
        name: planTitle,
        config: cfg,
      });
      const updated = await api.listPlans();
      setPlans(updated);
      setSelectedPlanId(saved.id);
      setPlanNameInput(saved.name);
      pushToast('success', `压测方案「${saved.name}」已保存`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeletePlan = async () => {
    if (!selectedPlanId) return;
    try {
      await api.deletePlan(selectedPlanId);
      setPlans((prev) => prev.filter((p) => p.id !== selectedPlanId));
      setSelectedPlanId('');
      pushToast('info', '已删除所选压测方案');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportPhoneFile = async (file: File) => {
    try {
      const text = await file.text();
      const cleaned = text
        .split(/[\r\n,;]+/)
        .map((s) => s.trim())
        .filter((s) => /^\+?\d{5,20}$/.test(s));
      if (cleaned.length === 0) {
        pushToast('error', '未在文件中识别到合法手机号格式');
        return;
      }
      setPhonePoolText(cleaned.join('\n'));
      pushToast('success', `已从 ${file.name} 导入 ${cleaned.length} 个手机号`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '读取号码池文件失败');
    }
  };

  const handleStart = async () => {
    setError(null);
    const cfg = buildConfig();
    if (!cfg) return;

    setSubmitting(true);
    try {
      await api.startLoadTest(cfg);
      pushToast('success', `压测任务「${name}」已启动`);
      onStarted();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      pushToast('error', msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
      {/* Left Main 3-Step Configuration */}
      <div className="min-w-0 space-y-5">
        {error && (
          <div className="rounded-[8px] border border-danger/40 bg-danger/10 px-4 py-3 text-sm text-danger">
            {error}
          </div>
        )}

        {/* Saved Plans Bar */}
        <section className="flex flex-wrap items-center justify-between gap-2.5 rounded-[10px] border border-line bg-panel px-4 py-3 shadow-panel">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-semibold text-ink-2">压测方案模板</span>
            <select
              value={selectedPlanId}
              onChange={(e) => {
                const pid = e.target.value;
                setSelectedPlanId(pid);
                const found = plans.find((p) => p.id === pid);
                if (found) {
                  applyConfig(found.config);
                  setPlanNameInput(found.name);
                  pushToast('info', `已加载方案「${found.name}」`);
                }
              }}
              className="h-8 min-w-[180px] rounded-[5px] border border-line-strong bg-panel px-2.5 text-xs text-ink"
            >
              <option value="">-- 选择已存方案 ({plans.length}) --</option>
              {plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            {selectedPlanId && (
              <button
                type="button"
                onClick={handleDeletePlan}
                title="删除所选方案"
                className="inline-flex h-8 items-center gap-1 rounded-[5px] border border-line-strong bg-bench px-2.5 text-xs text-ink-2 hover:border-danger hover:text-danger"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>删除</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <input
              value={planNameInput}
              onChange={(e) => setPlanNameInput(e.target.value)}
              placeholder="方案名称（默认同任务名）"
              className="h-8 w-44 rounded-[5px] border border-line-strong bg-panel px-2.5 text-xs text-ink"
            />
            <button
              type="button"
              onClick={handleSavePlan}
              className="inline-flex h-8 items-center gap-1.5 rounded-[5px] border border-brand/40 bg-brand/10 px-3 text-xs font-medium text-brand hover:bg-brand/15"
            >
              <BookmarkPlus className="h-3.5 w-3.5" />
              <span>{selectedPlanId ? '更新方案' : '保存当前方案'}</span>
            </button>
          </div>
        </section>

        {/* Step 1: Channels */}
        <section className="min-w-0 overflow-hidden rounded-[10px] border border-line bg-panel shadow-panel">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-3.5">
            <div className="flex items-center gap-2.5">
              <span className="flex h-5 w-5 items-center justify-center rounded-[4px] bg-ink font-mono text-[11px] font-semibold text-panel">
                1
              </span>
              <h2 className="text-sm font-semibold text-ink">选择压测目标通道</h2>
            </div>
            <div className="inline-flex items-center divide-x divide-line overflow-hidden rounded-[5px] border border-line bg-bench text-xs">
              <button
                type="button"
                onClick={() =>
                  setSelectedChannels(channels.filter((c) => c.enabled !== false).map((c) => c.id))
                }
                className="h-7 px-2.5 text-ink-2 transition-colors hover:bg-panel hover:text-brand"
              >
                全选
              </button>
              <button
                type="button"
                onClick={() =>
                  setSelectedChannels(
                    channels
                      .filter((c) => c.isBuiltinMock && c.enabled !== false)
                      .map((c) => c.id)
                  )
                }
                className="h-7 px-2.5 text-ink-2 transition-colors hover:bg-panel hover:text-brand"
              >
                仅内置 Mock
              </button>
              <button
                type="button"
                onClick={() => setSelectedChannels([])}
                className="h-7 px-2.5 text-ink-2 transition-colors hover:bg-panel hover:text-danger"
              >
                清空
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2.5 p-4 sm:grid-cols-2">
            {channels.map((ch) => {
              const isEnabled = ch.enabled !== false;
              const checked = isEnabled && selectedChannels.includes(ch.id);
              const meta = PROTOCOL_META[ch.protocol];
              return (
                <div
                  key={ch.id}
                  className={`flex items-center justify-between gap-2 rounded-[6px] border px-3.5 py-2.5 transition-colors ${
                    !isEnabled
                      ? 'border-line bg-bench/40 opacity-55'
                      : checked
                        ? 'border-brand bg-brand/8'
                        : 'border-line bg-bench/70 hover:border-line-strong hover:bg-hover'
                  }`}
                  style={{ borderLeftWidth: '3px', borderLeftColor: meta.color }}
                >
                  <label
                    className={`flex min-w-0 flex-1 items-center gap-3 ${
                      isEnabled ? 'cursor-pointer' : 'cursor-not-allowed'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!isEnabled}
                      onChange={() => isEnabled && toggleChannel(ch.id)}
                      className="h-4 w-4 shrink-0 accent-brand disabled:cursor-not-allowed"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-ink">
                          {ch.name}
                        </span>
                        {!isEnabled && (
                          <span className="shrink-0 rounded bg-well px-1.5 py-0.5 text-[11px] font-medium text-ink-3">
                            已停用
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap gap-3 text-xs text-ink-3 tabular-nums">
                        <span className="font-mono">
                          {ch.host}:{ch.port}
                        </span>
                        <span>账号 {ch.account}</span>
                        <span>默认 {ch.connections ?? 2} 连接</span>
                      </div>
                    </div>
                  </label>
                  <div className="flex shrink-0 items-center gap-2">
                    {checked && channelDispatchMode === 'weighted' && (
                      <div className="flex items-center gap-1 text-xs text-ink-2">
                        <span>权重</span>
                        <input
                          type="number"
                          min={1}
                          max={100}
                          aria-label={`${ch.name} 流量权重`}
                          value={channelWeights[ch.id] ?? 1}
                          onChange={(e) =>
                            setChannelWeights((prev) => ({
                              ...prev,
                              [ch.id]: Math.max(1, Math.min(100, Number(e.target.value) || 1)),
                            }))
                          }
                          className="h-7 w-14 rounded-[4px] border border-line-strong bg-panel px-1.5 text-right font-mono text-xs text-ink tabular-nums"
                        />
                      </div>
                    )}
                    <ProtocolBadge protocol={ch.protocol} />
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Step 2: Load Mode & Protocol Options */}
        <section className="min-w-0 overflow-hidden rounded-[10px] border border-line bg-panel shadow-panel">
          <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
            <div className="flex items-center gap-2.5">
              <span className="flex h-5 w-5 items-center justify-center rounded-[4px] bg-ink font-mono text-[11px] font-semibold text-panel">
                2
              </span>
              <h2 className="text-sm font-semibold text-ink">施压曲线与并发参数</h2>
            </div>
          </div>

          <div className="space-y-4 p-5">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink-2">
                  任务名称
                </label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-3 text-[13px] text-ink focus:border-brand focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink-2">
                  施压模式
                </label>
                <div className="grid h-9 grid-cols-4 rounded-[6px] border border-line bg-well p-0.5 text-xs">
                  {(
                    [
                      { id: 'constant', label: '恒定' },
                      { id: 'step', label: '阶梯' },
                      { id: 'burst', label: '脉冲' },
                      { id: 'fixed_count', label: '总量' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setLoadMode(m.id)}
                      className={`rounded-[4px] font-medium transition-colors ${
                        loadMode === m.id
                          ? 'bg-panel text-ink shadow-xs'
                          : 'text-ink-2 hover:text-ink'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 rounded-[8px] bg-bench/80 p-3.5 sm:grid-cols-4">
              {loadMode === 'fixed_count' ? (
                <div>
                  <label className="mb-1 block text-xs text-ink-2">总条数 (逻辑短信)</label>
                  <input
                    type="number"
                    min={1}
                    value={totalMessages}
                    onChange={(e) => setTotalMessages(Number(e.target.value))}
                    className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums focus:border-brand focus:outline-none"
                  />
                </div>
              ) : (
                <div>
                  <label className="mb-1 block text-xs text-ink-2">持续时长 (秒)</label>
                  <input
                    type="number"
                    min={1}
                    value={durationSec}
                    onChange={(e) => setDurationSec(Number(e.target.value))}
                    className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums focus:border-brand focus:outline-none"
                  />
                </div>
              )}

              {(loadMode === 'constant' || loadMode === 'fixed_count') && (
                <div>
                  <label className="mb-1 block text-xs text-ink-2">
                    目标速率 ({rateLimitUnit === 'pdu' ? 'PDU/s' : '条/s'})
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={targetQps}
                    onChange={(e) => setTargetQps(Number(e.target.value))}
                    className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm text-brand tabular-nums focus:border-brand focus:outline-none"
                  />
                </div>
              )}

              {loadMode === 'step' && (
                <>
                  <div>
                    <label className="mb-1 block text-xs text-ink-2">起始 QPS</label>
                    <input
                      type="number"
                      value={stepStartQps}
                      onChange={(e) => setStepStartQps(Number(e.target.value))}
                      className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-ink-2">阶梯步长</label>
                    <input
                      type="number"
                      value={stepIncrementQps}
                      onChange={(e) => setStepIncrementQps(Number(e.target.value))}
                      className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-ink-2">每阶时长 (秒)</label>
                    <input
                      type="number"
                      value={stepIntervalSec}
                      onChange={(e) => setStepIntervalSec(Number(e.target.value))}
                      className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-ink-2">峰值上限 QPS</label>
                    <input
                      type="number"
                      value={stepMaxQps}
                      onChange={(e) => setStepMaxQps(Number(e.target.value))}
                      className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                    />
                  </div>
                </>
              )}

              {loadMode === 'burst' && (
                <>
                  <div>
                    <label className="mb-1 block text-xs text-ink-2">基线 QPS</label>
                    <input
                      type="number"
                      value={burstBaseQps}
                      onChange={(e) => setBurstBaseQps(Number(e.target.value))}
                      className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-ink-2">峰值 QPS</label>
                    <input
                      type="number"
                      value={burstPeakQps}
                      onChange={(e) => setBurstPeakQps(Number(e.target.value))}
                      className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-ink-2">周期总长 (秒)</label>
                    <input
                      type="number"
                      value={burstCycleSec}
                      onChange={(e) => setBurstCycleSec(Number(e.target.value))}
                      className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-ink-2">峰值持续 (秒)</label>
                    <input
                      type="number"
                      value={burstPeakSec}
                      onChange={(e) => setBurstPeakSec(Number(e.target.value))}
                      className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                    />
                  </div>
                </>
              )}

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-xs text-ink-2">每通道连接数 (1-200)</label>
                  <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-brand">
                    <input
                      type="checkbox"
                      checked={useChannelConnections}
                      onChange={(e) => setUseChannelConnections(e.target.checked)}
                      className="accent-brand"
                    />
                    <span>按通道配置</span>
                  </label>
                </div>
                <input
                  type="number"
                  min={1}
                  max={200}
                  disabled={useChannelConnections}
                  value={connectionsPerChannel}
                  onChange={(e) =>
                    setConnectionsPerChannel(
                      Math.max(1, Math.min(200, Number(e.target.value) || 1))
                    )
                  }
                  title={
                    useChannelConnections
                      ? '已启用按各通道自身配置的连接数建连'
                      : '统一覆盖所有选中通道的连接数'
                  }
                  className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums disabled:bg-well disabled:text-ink-3"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-ink-2">滑动窗口大小</label>
                <input
                  type="number"
                  min={1}
                  max={2048}
                  value={windowSize}
                  onChange={(e) => setWindowSize(Number(e.target.value))}
                  className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
              <div>
                <label className="mb-1 block text-xs text-ink-2">字符编码策略</label>
                <select
                  value={encodingMode}
                  onChange={(e) => setEncodingMode(e.target.value as EncodingMode)}
                  className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 text-[13px] text-ink"
                >
                  <option value="auto">Auto（纯ASCII用0，其余UCS-2）</option>
                  <option value="ucs2">强制 UCS-2 / UTF-16BE</option>
                  <option value="gb18030">GB18030 (MsgFmt=15)</option>
                  <option value="gbk">GBK (MsgFmt=15)</option>
                  <option value="ascii">ASCII (MsgFmt=0)</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs text-ink-2">长短信 UDH 模式</label>
                <select
                  value={udhMode}
                  onChange={(e) => setUdhMode(e.target.value as UdhMode)}
                  className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 text-[13px] text-ink"
                >
                  <option value="6byte">6 字节 UDH (134B/片)</option>
                  <option value="7byte">7 字节 UDH (132B/片)</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs text-ink-2">限速控制口径</label>
                <div className="grid h-9 grid-cols-2 rounded-[6px] border border-line bg-well p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setRateLimitUnit('logical')}
                    className={`rounded-[4px] font-medium ${
                      rateLimitUnit === 'logical' ? 'bg-panel text-ink shadow-xs' : 'text-ink-2'
                    }`}
                  >
                    逻辑短信/s
                  </button>
                  <button
                    type="button"
                    onClick={() => setRateLimitUnit('pdu')}
                    className={`rounded-[4px] font-medium ${
                      rateLimitUnit === 'pdu' ? 'bg-panel text-ink shadow-xs' : 'text-ink-2'
                    }`}
                  >
                    底层 PDU/s
                  </button>
                </div>
              </div>
              <div>
                <label className="mb-1 block text-xs text-ink-2">
                  单包群发人数 (1..100)
                </label>
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={batchPhonesPerSubmit}
                  onChange={(e) =>
                    setBatchPhonesPerSubmit(Math.max(1, Math.min(100, Number(e.target.value))))
                  }
                  className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-[13px] tabular-nums"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs text-ink-2">被叫号码生成</label>
                <select
                  value={phoneMode}
                  onChange={(e) => setPhoneMode(e.target.value as PhoneMode)}
                  className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 text-[13px] text-ink"
                >
                  <option value="sequence">顺序递增号段</option>
                  <option value="random">随机号段</option>
                  <option value="pool">自定义号码池 (粘贴或导入文件)</option>
                </select>
              </div>
              {phoneMode !== 'pool' ? (
                <div>
                  <label className="mb-1 block text-xs text-ink-2">号段前缀 (7位)</label>
                  <input
                    value={phonePrefix}
                    onChange={(e) => setPhonePrefix(e.target.value)}
                    className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-[13px] tabular-nums"
                  />
                </div>
              ) : (
                <div className="flex items-end justify-between gap-2 pb-0.5">
                  <span className="font-mono text-xs text-ink-2 tabular-nums">
                    已识别有效号码：<strong className="text-brand">{parsedPool.length}</strong> 个
                  </span>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".txt,.csv"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleImportPhoneFile(f);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[5px] border border-line-strong bg-bench px-3 text-xs font-medium text-ink hover:border-brand hover:text-brand"
                  >
                    <Upload className="h-3.5 w-3.5 text-brand" />
                    <span>导入 TXT / CSV</span>
                  </button>
                </div>
              )}
            </div>

            {phoneMode === 'pool' && (
              <textarea
                rows={3}
                value={phonePoolText}
                onChange={(e) => setPhonePoolText(e.target.value)}
                placeholder="每行或逗号分隔输入真实测试手机号，例如：&#10;13800138001&#10;13800138002"
                className="w-full rounded-[6px] border border-line-strong bg-bench p-2.5 font-mono text-xs text-ink focus:border-brand focus:bg-panel focus:outline-none"
              />
            )}

            {/* Multi-Channel Traffic Dispatch Strategy */}
            {selectedChannels.length >= 2 && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] bg-bench/80 px-3.5 py-2.5 text-xs">
                <span className="font-medium text-ink">多通道流量分流策略</span>
                <div className="inline-flex divide-x divide-line overflow-hidden rounded-[5px] border border-line bg-panel">
                  {(
                    [
                      { id: 'equal', label: '均匀轮询 (1:1)' },
                      { id: 'by_connections', label: '按连接数比例' },
                      { id: 'weighted', label: '自定义权重' },
                    ] as const
                  ).map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      onClick={() => setChannelDispatchMode(mode.id)}
                      className={`px-2.5 py-1 text-xs transition-colors ${
                        channelDispatchMode === mode.id
                          ? 'bg-brand/12 font-semibold text-brand'
                          : 'text-ink-2 hover:bg-bench hover:text-ink'
                      }`}
                    >
                      {mode.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* High-Speed Client Packet Capture & Multi-Core Worker Engine */}
            <div className="rounded-[8px] bg-bench/80 p-3.5 space-y-3 text-xs">
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-[1.35fr_1fr]">
                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <label className="font-medium text-ink">
                      客户端报文抓包模式（高速压测开关）
                    </label>
                    <span className="text-[11px] text-ink-3">
                      {packetCaptureMode === 'off'
                        ? '零解码开销，释放极限发压吞吐'
                        : packetCaptureMode === 'sample'
                          ? `每 ${Math.max(1, packetSampleRate)} 帧抽样 1 帧 (${(100 / Math.max(1, packetSampleRate)).toFixed(packetSampleRate >= 1000 ? 2 : 1)}%)`
                          : '逐帧全量解码与审计'}
                    </span>
                  </div>
                  <div className="grid h-9 grid-cols-3 rounded-[6px] border border-line bg-well p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setPacketCaptureMode('all')}
                      className={`rounded-[4px] font-medium transition-colors ${
                        packetCaptureMode === 'all'
                          ? 'bg-panel text-ink shadow-xs'
                          : 'text-ink-2 hover:text-ink'
                      }`}
                    >
                      全量抓包
                    </button>
                    <button
                      type="button"
                      onClick={() => setPacketCaptureMode('sample')}
                      className={`rounded-[4px] font-medium transition-colors ${
                        packetCaptureMode === 'sample'
                          ? 'bg-panel text-brand shadow-xs'
                          : 'text-ink-2 hover:text-ink'
                      }`}
                    >
                      按比例抽样
                    </button>
                    <button
                      type="button"
                      onClick={() => setPacketCaptureMode('off')}
                      className={`rounded-[4px] font-medium transition-colors ${
                        packetCaptureMode === 'off'
                          ? 'bg-brand text-white shadow-xs'
                          : 'text-ink-2 hover:text-ink'
                      }`}
                    >
                      关闭抓包 (高速)
                    </button>
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <label className="font-medium text-ink">发压多核并行引擎</label>
                    <span className="text-[11px] text-ink-3">
                      Worker Threads 并行编码发包
                    </span>
                  </div>
                  <select
                    value={loadWorkers}
                    onChange={(e) => setLoadWorkers(Number(e.target.value))}
                    aria-label="发压多核并行引擎"
                    className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 text-xs text-ink"
                  >
                    <option value={0}>自动（高 QPS 自动启用多核 Worker）</option>
                    <option value={1}>单核主线程 (1)</option>
                    <option value={2}>2 核并行 Worker</option>
                    <option value={4}>4 核并行 Worker（推荐万级 PDU）</option>
                    <option value={8}>8 核并行 Worker（30,000+ PDU 冲刺）</option>
                  </select>
                </div>
              </div>

              {packetCaptureMode === 'sample' && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-ink-2">抽样比例预设</span>
                    <div className="inline-flex divide-x divide-line overflow-hidden rounded-[5px] border border-line bg-panel">
                      {[
                        { label: '10% (1/10)', val: 10 },
                        { label: '1% (1/100)', val: 100 },
                        { label: '0.1% (1/1000)', val: 1000 },
                      ].map((preset) => (
                        <button
                          key={preset.val}
                          type="button"
                          onClick={() => setPacketSampleRate(preset.val)}
                          className={`px-2.5 py-1 text-xs tabular-nums transition-colors ${
                            packetSampleRate === preset.val
                              ? 'bg-brand/12 font-semibold text-brand'
                              : 'text-ink-2 hover:bg-bench hover:text-ink'
                          }`}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-ink-2">自定义：每</span>
                    <input
                      type="number"
                      min={1}
                      max={10000}
                      value={packetSampleRate}
                      onChange={(e) =>
                        setPacketSampleRate(
                          Math.max(1, Math.min(10000, Number(e.target.value) || 1))
                        )
                      }
                      aria-label="抓包抽样间隔"
                      className="w-20 rounded-[4px] border border-line-strong bg-panel px-2 py-1 font-mono text-xs tabular-nums"
                    />
                    <span className="text-ink-2">帧抽 1 帧</span>
                  </div>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 border-t border-line pt-3 text-xs text-ink-2">
              <div className="flex flex-wrap items-center gap-6">
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={enableReportTracking}
                    onChange={(e) => setEnableReportTracking(e.target.checked)}
                    className="accent-brand"
                  />
                  <span>追踪异步状态回执</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={normalizeCrlf}
                    onChange={(e) => setNormalizeCrlf(e.target.checked)}
                    className="accent-brand"
                  />
                  <span>将 \r\n 标准化为 \n</span>
                </label>
                <div className="flex items-center gap-2">
                  <span>结束排空等待</span>
                  <input
                    type="number"
                    min={0}
                    max={30}
                    value={drainTimeoutSec}
                    onChange={(e) => setDrainTimeoutSec(Number(e.target.value))}
                    className="w-14 rounded-[4px] border border-line-strong bg-panel px-2 py-1 font-mono text-xs tabular-nums"
                  />
                  <span>秒</span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setAdvancedOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-bench px-2.5 py-1 text-xs font-medium text-ink-2 hover:text-ink"
              >
                <span>SLA 熔断与 Webhook</span>
                {advancedOpen ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </button>
            </div>

            {advancedOpen && (
              <div className="space-y-3 rounded-[6px] border border-line bg-bench p-3.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <label className="flex cursor-pointer items-center gap-2 font-medium text-ink">
                    <input
                      type="checkbox"
                      checked={slaEnabled}
                      onChange={(e) => setSlaEnabled(e.target.checked)}
                      className="accent-brand"
                    />
                    <span>启用 SLA 断言与自动熔断</span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 text-ink-2">
                    <input
                      type="checkbox"
                      checked={autoStopOnBreach}
                      disabled={!slaEnabled}
                      onChange={(e) => setAutoStopOnBreach(e.target.checked)}
                      className="accent-brand"
                    />
                    <span>越界后自动停止施压</span>
                  </label>
                </div>

                {slaEnabled && (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div>
                      <label className="mb-1 block text-ink-2">最低提交成功率 (%)</label>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={minSuccessRatePct}
                        onChange={(e) => setMinSuccessRatePct(Number(e.target.value))}
                        className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-ink-2">最大 P99 延迟 (ms)</label>
                      <input
                        type="number"
                        min={0}
                        value={maxP99LatencyMs}
                        onChange={(e) => setMaxP99LatencyMs(Number(e.target.value))}
                        className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-ink-2">最大连续失败次数</label>
                      <input
                        type="number"
                        min={0}
                        value={maxConsecutiveFailures}
                        onChange={(e) => setMaxConsecutiveFailures(Number(e.target.value))}
                        className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                      />
                    </div>
                  </div>
                )}

                <div>
                  <label className="mb-1 block text-ink-2">
                    压测完成 Webhook 通知地址（支持钉钉 / 企微 / 飞书 / 通用 JSON）
                  </label>
                  <input
                    value={webhookUrl}
                    onChange={(e) => setWebhookUrl(e.target.value)}
                    placeholder="https://oapi.dingtalk.com/robot/send?access_token=..."
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-xs text-ink"
                  />
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Step 3: Scenario Weight Matrix */}
        <section className="min-w-0 overflow-hidden rounded-[10px] border border-line bg-panel shadow-panel">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-3.5">
            <div className="flex items-center gap-2.5">
              <span className="flex h-5 w-5 items-center justify-center rounded-[4px] bg-ink font-mono text-[11px] font-semibold text-panel">
                3
              </span>
              <h2 className="text-sm font-semibold text-ink">场景混合权重矩阵</h2>
            </div>
            <div className="flex items-center gap-1.5 text-xs">
              <button
                type="button"
                onClick={() => {
                  const next: Record<string, number> = {};
                  for (const t of templates) next[t.id] = 1;
                  setWeights(next);
                }}
                className="rounded-[4px] border border-line bg-bench px-2 py-1 text-ink-2 hover:border-brand hover:text-brand"
              >
                全选
              </button>
              <button
                type="button"
                onClick={() => {
                  const next: Record<string, number> = {};
                  for (const t of templates) {
                    next[t.id] = ['long', 'emoji', 'rare_cjk', 'special'].includes(t.category)
                      ? 1
                      : 0;
                  }
                  setWeights(next);
                }}
                className="rounded-[4px] border border-line bg-bench px-2 py-1 text-ink-2 hover:border-brand hover:text-brand"
              >
                仅长短信与特殊字符
              </button>
              <button
                type="button"
                onClick={() => setWeights({})}
                className="rounded-[4px] border border-line bg-bench px-2 py-1 text-ink-2 hover:border-danger hover:text-danger"
              >
                清空
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2.5 p-4 md:grid-cols-2">
            {templates.map((tpl) => {
              const w = weights[tpl.id] ?? 0;
              return (
                <div
                  key={tpl.id}
                  className={`flex min-w-0 items-center justify-between gap-3 rounded-[6px] border px-3 py-2.5 transition-colors ${
                    w > 0
                      ? 'border-brand/40 bg-brand/8'
                      : 'border-line bg-bench/60 opacity-75'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={w > 0}
                        onChange={(e) =>
                          setWeights((prev) => ({
                            ...prev,
                            [tpl.id]: e.target.checked ? 1 : 0,
                          }))
                        }
                        className="h-4 w-4 shrink-0 accent-brand"
                      />
                      <span className="truncate text-xs font-semibold text-ink">
                        {tpl.name}
                      </span>
                    </label>
                    <p className="mt-1 truncate pl-6 text-[11px] text-ink-3">
                      {tpl.content}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5 text-xs text-ink-2">
                    <span className="text-[11px]">权重</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={w}
                      onChange={(e) =>
                        setWeights((prev) => ({
                          ...prev,
                          [tpl.id]: Math.max(0, Number(e.target.value)),
                        }))
                      }
                      className="w-12 rounded-[4px] border border-line-strong bg-panel px-1.5 py-1 text-right font-mono text-xs text-ink tabular-nums"
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* Right Sticky Launch & Telemetry Estimator Bay */}
      <aside className="sticky top-20 rounded-[10px] border border-line bg-panel p-4 shadow-panel space-y-4">
        <div className="flex items-center justify-between border-b border-line pb-3">
          <h2 className="text-sm font-semibold text-ink">发压预估与启动舱</h2>
          <span className="rounded-[4px] bg-brand/10 px-2 py-0.5 text-xs font-medium text-brand">
            {loadMode === 'constant'
              ? '恒定施压'
              : loadMode === 'step'
                ? '阶梯增压'
                : loadMode === 'burst'
                  ? '脉冲突发'
                  : '固定总量'}
          </span>
        </div>

        <div className="space-y-1.5">
          <div className="text-xs text-ink-3">施压曲线示意图</div>
          <LoadProfilePreviewSvg
            loadMode={loadMode}
            targetQps={targetQps}
            stepStartQps={stepStartQps}
            stepIncrementQps={stepIncrementQps}
            stepIntervalSec={stepIntervalSec}
            stepMaxQps={stepMaxQps}
            burstBaseQps={burstBaseQps}
            burstPeakQps={burstPeakQps}
            burstCycleSec={burstCycleSec}
            burstPeakSec={burstPeakSec}
            durationSec={durationSec}
          />
        </div>

        <dl className="divide-y divide-line/70 border-y border-line/70 text-xs">
          <div className="flex items-center justify-between py-2">
            <dt className="text-ink-2">选中协议通道</dt>
            <dd className="font-semibold text-ink tabular-nums">
              {selectedChannels.length} 个
            </dd>
          </div>
          <div className="flex items-center justify-between py-2">
            <dt className="text-ink-2">TCP 长连接总计</dt>
            <dd className="font-semibold text-ink tabular-nums">
              {totalConnections} 条
            </dd>
          </div>
          <div className="flex items-center justify-between py-2">
            <dt className="text-ink-2">总并发滑动窗口槽位</dt>
            <dd className="font-semibold text-brand tabular-nums">
              {totalWindowSlots}
            </dd>
          </div>
          <div className="flex items-center justify-between py-2">
            <dt className="text-ink-2">限速控制口径</dt>
            <dd className="font-semibold text-ink tabular-nums">
              {rateLimitUnit === 'pdu' ? '底层 PDU/s' : '逻辑短信/s'}
            </dd>
          </div>
          <div className="flex items-center justify-between py-2">
            <dt className="text-ink-2">客户端抓包 / 引擎</dt>
            <dd className="font-semibold text-ink tabular-nums">
              {packetCaptureMode === 'off'
                ? '关闭(高速)'
                : packetCaptureMode === 'sample'
                  ? `1/${packetSampleRate} 抽样`
                  : '全量'}{' '}
              · {loadWorkers === 0 ? '自动核' : `${loadWorkers} 核`}
            </dd>
          </div>
          <div className="flex items-center justify-between py-2">
            <dt className="text-ink-2">参与混压场景</dt>
            <dd className="font-semibold text-ink tabular-nums">
              {activeScenariosCount} 套
            </dd>
          </div>
        </dl>

        <div className="space-y-2.5 pt-1">
          <button
            type="button"
            onClick={selectAllScenariosMix}
            className="flex h-9 w-full items-center justify-center gap-1.5 rounded-[6px] border border-line-strong bg-bench px-3 text-xs font-medium text-ink hover:bg-well"
          >
            <Sparkles className="h-3.5 w-3.5 text-brand" />
            <span>一键选中全协议全场景混压</span>
          </button>

          <button
            type="button"
            onClick={handleStart}
            disabled={
              submitting ||
              isRunning ||
              selectedChannels.length === 0 ||
              activeScenariosCount === 0
            }
            className="flex h-10 w-full items-center justify-center gap-2 rounded-[6px] bg-brand px-4 text-sm font-semibold text-white hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Play className="h-4 w-4 fill-current" />
            <span>
              {isRunning
                ? '压测正在运行'
                : submitting
                  ? '正在握手建立连接...'
                  : '启动压测'}
            </span>
          </button>

          {!isRunning && (selectedChannels.length === 0 || activeScenariosCount === 0) && (
            <p className="text-center text-xs text-warn">
              {selectedChannels.length === 0
                ? '请先在步骤 1 勾选至少 1 个目标通道'
                : '请先在步骤 3 勾选至少 1 套短信场景'}
            </p>
          )}
        </div>
      </aside>
    </div>
  );
}
