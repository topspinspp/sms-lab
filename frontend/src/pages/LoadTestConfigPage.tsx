import { SectionLinks } from '../components/SectionLinks.tsx';
import { dispatchTarget, isLocalMock, type MockGatewayConfig } from '@sms-lab/shared';
import { SecretInput } from '../components/SecretField.tsx';
import { useConfirmAction } from '../components/ConfirmAction.tsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import { inRange, integerInRange, isPhoneNumber, isHttpUrl, parseCsvDataPool, serializeCsvDataPool } from '@sms-lab/shared';
import type {
  ChannelConfig,
  ChannelDispatchMode,
  EncodingMode,
  LoadMode,
  LoadStage,
  LoadTestConfig,
  LoadTestPlan,
  PacketCaptureMode,
  PhoneMode,
  RateLimitUnit,
  ScenarioWeight,
  SmsTemplate,
  UdhMode,
} from '@sms-lab/shared';
import {
  BookmarkPlus,
  ChevronDown,
  ChevronUp,
  Play,
  Plus,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { api } from '../api/client.ts';
import { PROTOCOL_META, ProtocolBadge } from '../components/StatusBadge.tsx';
import { useToast } from '../components/Toast.tsx';

const DEFAULT_STAGES: LoadStage[] = [
  { label: '预热爬坡', durationSec: 5, startQps: 20, endQps: 100 },
  { label: '稳态巡航', durationSec: 10, startQps: 100, endQps: 100 },
  { label: '峰值冲刺', durationSec: 5, startQps: 100, endQps: 250 },
  { label: '平滑降载', durationSec: 5, startQps: 250, endQps: 20 },
];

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
  stages,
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
  stages?: LoadStage[];
  durationSec: number;
}) {
  const w = 280;
  const h = 92;
  const padX = 8;
  const padY = 12;
  const innerW = w - padX * 2;
  const innerH = h - padY * 2;
  const stagesTotal =
    loadMode === 'stages' && stages && stages.length > 0
      ? stages.reduce((acc, st) => acc + Math.max(1, st.durationSec || 1), 0)
      : 0;
  const totalSec = Math.max(4, stagesTotal > 0 ? stagesTotal : durationSec || 20);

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
      case 'stages': {
        if (!stages || stages.length === 0) return Math.max(1, targetQps);
        let acc = 0;
        for (const st of stages) {
          const d = Math.max(1, st.durationSec || 1);
          if (sec <= acc + d) {
            const ratio = Math.min(1, Math.max(0, (sec - acc) / d));
            return Math.max(1, st.startQps + (st.endQps - st.startQps) * ratio);
          }
          acc += d;
        }
        return Math.max(1, stages[stages.length - 1].endQps);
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
  csvText?: string;
  stages?: LoadStage[];
  probeEnabled?: boolean;
  probeIntervalSec?: number;
  probeContent?: string;
  executionMode?:LoadTestConfig['executionMode'];
  fastTracking?:boolean;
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
  planNameInput: string;
  customMixedScenarios: ScenarioWeight[] | null;
  autoThrottleOnBreach: boolean;
  maxPendingReports: number;
  schemeUse5Stage: boolean;
  weights: Record<string, number>;
  weightsInitialized: boolean;
}

export function LoadTestConfigPage({
  channels,
  mocks,
  templates,
  isRunning,
  occupiedChannelIds = [],
  draft,
  onDraftChange,
  onBeforeReplace,
  onRestore,
  prefillConfig,
  onConsumePrefill,
  onSelectedChannelsChange,
  onStarted,
}: {
  channels: ChannelConfig[];
  mocks: MockGatewayConfig[];
  templates: SmsTemplate[];
  isRunning: boolean;
  occupiedChannelIds?: string[];
  draft?: LoadTestDraftState | null;
  onBeforeReplace: () => void;
  onRestore?: () => void;
  onDraftChange?: (draft: LoadTestDraftState) => void;
  prefillConfig?: LoadTestConfig | null;
  onConsumePrefill?: () => void;
  onSelectedChannelsChange?: (ids: string[]) => void;
  onStarted: () => void;
}) {
  const { pushToast } = useToast();
  const confirm = useConfirmAction();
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
  const [csvText, setCsvText] = useState(
    draft?.csvText ?? 'phone,user,code\n13800138001,张三,849201\n13800138002,李四,739104'
  );
  const [stages, setStages] = useState<LoadStage[]>(draft?.stages ?? DEFAULT_STAGES);
  const [probeEnabled, setProbeEnabled] = useState(draft?.probeEnabled ?? false);
  const [probeIntervalSec, setProbeIntervalSec] = useState(draft?.probeIntervalSec ?? 5);
  const [probeContent, setProbeContent] = useState(draft?.probeContent ?? '');
  const [executionMode,setMode]=useState<NonNullable<LoadTestConfig['executionMode']>>(draft?.executionMode ?? 'standard');
  const [standardTracking, setEnableReportTracking] = useState(
    draft?.enableReportTracking ?? true
  );
  const [drainTimeoutSec, setDrainTimeoutSec] = useState(draft?.drainTimeoutSec ?? 3);
  const [normalizeCrlf, setNormalizeCrlf] = useState(draft?.normalizeCrlf ?? false);
  const [standardCapture, setPacketCaptureMode] = useState<PacketCaptureMode>(
    draft?.packetCaptureMode ?? 'all'
  );
  const [fastTracking, setFastTracking] = useState(draft?.fastTracking ?? true);
  const packetCaptureMode =
    executionMode === 'verification' ? 'all' : executionMode === 'performance' ? 'off' : standardCapture;
  const enableReportTracking =
    executionMode === 'verification' || (executionMode === 'performance' ? fastTracking : standardTracking);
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
  const [autoThrottleOnBreach, setAutoThrottleOnBreach] = useState(draft?.autoThrottleOnBreach ?? false);
  const [maxPendingReports, setMaxPendingReports] = useState(draft?.maxPendingReports ?? 50000);
  const [customMixedScenarios, setCustomMixedScenarios] = useState<ScenarioWeight[] | null>(draft?.customMixedScenarios ?? null);
  const [showSchemes, setShowSchemes] = useState(() => window.innerWidth >= 1024);
  const [schemeUse5Stage, setSchemeUse5Stage] = useState(draft?.schemeUse5Stage ?? false);
  const [webhookUrl, setWebhookUrl] = useState(draft?.webhookUrl ?? '');

  const [plans, setPlans] = useState<LoadTestPlan[]>([]);
  const [selectedPlanId, setSelectedPlanId] = useState(draft?.selectedPlanId ?? '');
  const [planNameInput, setPlanNameInput] = useState(draft?.planNameInput ?? '');
  const [savingPlan, setSavingPlan] = useState(false);

  const [weights, setWeights] = useState<Record<string, number>>(draft?.weights ?? {});
  const weightsInitializedRef = useRef(Boolean(draft?.weightsInitialized));
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorField, setErrorField] = useState<string>();
  const validationProps = (name: string) => error && errorField === name
    ? { 'aria-invalid': true, 'aria-describedby': 'config-error' }
    : {};
  const [attempt, setAttempt] = useState(0);
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!error) return;
    const field = document.querySelector<HTMLElement>('[aria-describedby="config-error"]') ?? errorRef.current;
    field?.focus({ preventScroll: true });
    field?.scrollIntoView({ block: 'center' });
  }, [error, attempt, errorField]);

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
      csvText,
      stages,
      probeEnabled,
      probeIntervalSec,
      probeContent,
      executionMode,
      fastTracking, enableReportTracking:standardTracking,
      drainTimeoutSec,
      normalizeCrlf,
      packetCaptureMode:standardCapture,
      packetSampleRate,
      loadWorkers,
      advancedOpen,
      slaEnabled,
      minSuccessRatePct,
      maxP99LatencyMs,
      maxConsecutiveFailures,
      autoStopOnBreach,
      webhookUrl,
      selectedPlanId, planNameInput, customMixedScenarios, autoThrottleOnBreach, maxPendingReports, schemeUse5Stage,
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
    csvText,
    stages,
    probeEnabled,
    probeIntervalSec,
    probeContent,
    executionMode,
    fastTracking, standardTracking,
    drainTimeoutSec,
    normalizeCrlf,
    standardCapture,
    packetSampleRate,
    loadWorkers,
    advancedOpen,
    slaEnabled,
    minSuccessRatePct,
    maxP99LatencyMs,
    maxConsecutiveFailures,
    autoStopOnBreach,
    webhookUrl,
    selectedPlanId, planNameInput, customMixedScenarios, autoThrottleOnBreach, maxPendingReports, schemeUse5Stage,
    weights,
  ]);

  const applyConfig = (cfg: LoadTestConfig) => {
    setErrorField(undefined);
    setError(null);
    setName(cfg.name);
    const validIds =
      channels.length > 0
        ? cfg.channelIds.filter((id) =>
            channels.some((c) => c.id === id && c.enabled !== false)
          )
        : cfg.channelIds;
    setSelectedChannels(Array.from(new Set(validIds)));
    if (validIds.length !== cfg.channelIds.length) {
      setError('部分通道已停用或被删除，已从选择中移除。请核对目标通道后再启动。');
    }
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
    if (cfg.stages && cfg.stages.length > 0) setStages(cfg.stages);
    setCsvText(serializeCsvDataPool(cfg.csvDataPool ?? []));
    if (cfg.probeConfig) {
      setProbeEnabled(cfg.probeConfig.enabled);
      setProbeIntervalSec(cfg.probeConfig.intervalSec);
      setProbeContent(cfg.probeConfig.content ?? '');
      if (cfg.probeConfig.enabled) setAdvancedOpen(true);
    } else {
      setProbeEnabled(false);
    }
    setMode(cfg.executionMode ?? 'standard');
    if (cfg.executionMode === 'performance') setFastTracking(cfg.enableReportTracking);
    else if (cfg.executionMode !== 'verification') setEnableReportTracking(cfg.enableReportTracking);
    setDrainTimeoutSec(cfg.drainTimeoutSec);
    setNormalizeCrlf(cfg.normalizeCrlf);
    if (!cfg.executionMode || cfg.executionMode === 'standard')
      setPacketCaptureMode(cfg.packetCaptureMode ?? 'all');
    setPacketSampleRate(cfg.packetSampleRate ?? 100);
    setLoadWorkers(cfg.loadWorkers ?? 0);
    if (cfg.sla) {
      setSlaEnabled(cfg.sla.enabled);
      setMinSuccessRatePct(cfg.sla.minSuccessRatePct);
      setMaxP99LatencyMs(cfg.sla.maxP99LatencyMs);
      setMaxConsecutiveFailures(cfg.sla.maxConsecutiveFailures);
      setAutoStopOnBreach(cfg.sla.autoStopOnBreach);
      setAutoThrottleOnBreach(Boolean(cfg.sla.autoThrottleOnBreach));
      setMaxPendingReports(cfg.sla.maxPendingReports ?? 50000);
      if (cfg.sla.enabled) setAdvancedOpen(true);
    } else {
      setSlaEnabled(false);
    }
    setWebhookUrl(cfg.webhookUrl ?? '');
    if (cfg.webhookUrl) setAdvancedOpen(true);
    const mixed = cfg.scenarios.some((s) => s.customContent || s.batchSize || s.category);
    setCustomMixedScenarios(mixed ? cfg.scenarios : null);
    const nextW: Record<string, number> = {};
    for (const s of cfg.scenarios) {
      if (!mixed) nextW[s.templateId] = s.weight;
    }
    weightsInitializedRef.current = true;
    setWeights(nextW);
  };

  useEffect(() => {
    api.listPlans().then(setPlans).catch(() => pushToast('error', '压测方案加载失败，请稍后重试'));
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
      setSelectedPlanId('');
      setPlanNameInput('');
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
      .filter(Boolean);

  const toggleChannel = (id: string) => {
    setSelectedChannels((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const localIds = channels.filter((ch) => isLocalMock(ch, mocks)).map((ch) => ch.id);
  const selectAllScenariosMix = () => {
    const next: Record<string, number> = {};
    for (const t of templates) {
      next[t.id] = 1;
    }
    setError(null);
    setWeights(next);
    setCustomMixedScenarios(null);
    // The quick preset must never silently add external gateways.
    if (!selectedChannels.length) setSelectedChannels(localIds);
    pushToast('info', selectedChannels.length ? '已选全部模板，保留原目标通道' :
      localIds.length ? '已选全部模板与本机模拟通道' : '已选全部模板，请手动选择目标通道');
  };

  const activeScenariosCount = customMixedScenarios?.length ?? Object.values(weights).filter((w) => w > 0).length;
  const peakRate =
    loadMode === 'step'
      ? stepMaxQps
      : loadMode === 'burst'
        ? burstPeakQps
        : loadMode === 'stages'
          ? Math.max(0, ...stages.flatMap((s) => [s.startQps, s.endQps]))
          : targetQps;
  const plannedSeconds =
    loadMode === 'stages' ? stages.reduce((a, s) => a + Number(s.durationSec), 0) : durationSec;
  const rateLabel = rateLimitUnit === 'sms' ? '下发条' : rateLimitUnit === 'pdu' ? 'PDU' : '逻辑短信';
  const isPureHttpV3Selected =
    selectedChannels.length > 0 &&
    selectedChannels.every((id) => channels.find((c) => c.id === id)?.protocol === 'http_v3');
  const supportsLargeBatch = selectedChannels.every(id => {
    const proto = channels.find(c => c.id === id)?.protocol;
    return proto === 'http_v3' || proto === 'http_plain' || proto === 'http_techown';
  });
  const maxConnectionsLimit = isPureHttpV3Selected ? 2000 : 200;

  useEffect(() => {
    if (connectionsPerChannel > maxConnectionsLimit) {
      setConnectionsPerChannel(maxConnectionsLimit);
    }
  }, [maxConnectionsLimit, connectionsPerChannel]);

  const totalConnections = useChannelConnections
    ? selectedChannels.reduce((sum, id) => {
        const ch = channels.find((c) => c.id === id);
        const cap = ch?.protocol === 'http_v3' ? 2000 : 200;
        return sum + Math.max(1, Math.min(cap, ch?.connections ?? 2));
      }, 0)
    : selectedChannels.length * Math.max(1, connectionsPerChannel);
  const totalWindowSlots = totalConnections * Math.max(1, windowSize);
  const parsedPool = parsePhonePool();
  const parsedCsv = useMemo(() => parseCsvDataPool(csvText), [csvText]);
  const overlappingSelected = selectedChannels.filter((id) => occupiedChannelIds.includes(id));

  const applyHttpV3MixedPreset = (scene: 1 | 2 | 3 | 4) => {
    if (!isPureHttpV3Selected) {
      pushToast('error', '请先在步骤 1 只勾选要测试的 HTTP V3 通道，未更改当前配置');
      return;
    }
    onBeforeReplace();
    setError(null);
    setSelectedPlanId('');
    setPlanNameInput('');

    const batchItem: ScenarioWeight = {
      templateId: 'v3-batch',
      label: '批量营销 (500号/req)',
      category: 'batch',
      batchSize: 500,
      weight: scene === 1 ? 100 : scene === 2 ? 50 : scene === 3 ? 50 : 40,
      customContent: '【SMS-Lab】尊敬的会员，年中大促全场满减限时开启，详情点击活动页，退订回T',
    };
    const notifyItem: ScenarioWeight = {
      templateId: 'v3-notify',
      label: '动参通知 (10号/req)',
      category: 'notify',
      batchSize: 10,
      weight: scene === 1 ? 0 : scene === 2 ? 50 : scene === 3 ? 30 : 55,
      customContent:
        '【SMS-Lab】尾号{{phone}}客户您好，您的订单ORD{{seq}}已于{{timestamp}}发货，取件码{{rand6}}。',
    };
    const otpItem: ScenarioWeight = {
      templateId: 'v3-otp',
      label: '验证码 (1号/req)',
      category: 'otp',
      batchSize: 1,
      weight: scene === 1 ? 0 : scene === 2 ? 0 : scene === 3 ? 20 : 5,
      customContent: '【SMS-Lab】您的登录验证码为{{rand6}}，5分钟内有效，请勿向他人泄露。',
    };
    const activeScenarios = [batchItem, notifyItem, otpItem].filter((s) => s.weight > 0);
    setCustomMixedScenarios(activeScenarios);
    setRateLimitUnit('sms');
    setBatchPhonesPerSubmit(1);
    setConnectionsPerChannel(scene === 3 ? 128 : 64);
    setWindowSize(64);
    setEnableReportTracking(true);
    setDrainTimeoutSec(5);
    setPacketCaptureMode('off');
    setSlaEnabled(true);
    setMinSuccessRatePct(95);
    setMaxP99LatencyMs(800);
    setMaxPendingReports(50000);
    setAutoThrottleOnBreach(true);
    setAutoStopOnBreach(false);
    setAdvancedOpen(true);

    const names: Record<1 | 2 | 3 | 4, string> = {
      1: 'HTTP V3 场景一：纯批量群发 (100%批量·500号/req)',
      2: 'HTTP V3 场景二：批量+动参通知 (50%/50%)',
      3: 'HTTP V3 场景三：三类全量混合 (50%批/30%通/20%验)',
      4: 'HTTP V3 场景四：通知为主混合 (40%批/55%通/5%验)',
    };
    setName(names[scene]);

    if (schemeUse5Stage) {
      setLoadMode('stages');
      setStages([
        { label: '预热 10% (2000条/s)', durationSec: 300, startQps: 2000, endQps: 2000 },
        { label: '第1档 25% (5000条/s)', durationSec: 300, startQps: 5000, endQps: 5000 },
        { label: '第2档 50% (10000条/s)', durationSec: 600, startQps: 10000, endQps: 10000 },
        { label: '第3档 75% (15000条/s)', durationSec: 600, startQps: 15000, endQps: 15000 },
        { label: '第4档 100% (20000条/s)', durationSec: 1800, startQps: 20000, endQps: 20000 },
      ]);
    } else {
      setLoadMode('constant');
      setTargetQps(20000);
      setDurationSec(60);
    }
    pushToast('success', `已载入 ${names[scene]}（按条/秒限速）`);
  };

  const buildConfig = (): LoadTestConfig | null => {
    setErrorField(undefined);
    const scenarios: ScenarioWeight[] =
      customMixedScenarios && customMixedScenarios.length > 0
        ? customMixedScenarios.filter((s) => s.weight > 0)
        : Object.entries(weights)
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
    if (
      channels.some((ch) => selectedChannels.includes(ch.id) && ch.protocol === 'smpp34') &&
      scenarios.some((s) => (s.batchSize ?? batchPhonesPerSubmit) > 1)
    ) {
      setError('SMPP 通道每次只能提交一个号码，请将单包群发人数和各场景批量设为 1');
      return null;
    }
    const invalid = (reason: string, field?: string, advanced = false) => {
      if (advanced) setAdvancedOpen(true);
      setErrorField(field);
      setError(reason);
      return null;
    };
    if (selectedChannels.some((id) => !channels.some((c) => c.id === id && c.enabled !== false))) {
      return invalid('选择的通道已停用或不存在，请重新选择');
    }
    if (scenarios.some((s) => s.customContent ? !s.customContent.trim() : !templates.some((t) => t.id === s.templateId))) {
      return invalid('方案中的短信模板已失效，请在步骤 3 清空并重新选择场景模板');
    }
    if (!integerInRange(batchPhonesPerSubmit, 1, 1000) ||
        scenarios.some((s) => !integerInRange(s.batchSize ?? batchPhonesPerSubmit, 1, 1000))) {
      return invalid('单包群发人数需为 1 到 1000 之间的整数', 'batchPhonesPerSubmit');
    }
    if (!supportsLargeBatch && scenarios.some((s) => (s.batchSize ?? batchPhonesPerSubmit) > 100)) {
      return invalid('所选通道中有协议单包最多支持 100 个号码，请调整批量或重新选择通道', 'batchPhonesPerSubmit');
    }
    if (channelDispatchMode === 'weighted' && selectedChannels.some((id) => !integerInRange(channelWeights[id] ?? 1, 1, 100))) {
      return invalid('通道权重需为 1 到 100 之间的整数');
    }
    if (packetCaptureMode === 'sample' && !integerInRange(packetSampleRate, 1, 10000)) {
      return invalid('抓包采样间隔须为 1 到 10000 之间的整数', 'packetSampleRate');
    }
    if (!integerInRange(loadWorkers, 0, 16)) return invalid('工作线程数须为 0 到 16 之间的整数', 'loadWorkers');
    const useTargetQps = loadMode === 'constant' || loadMode === 'fixed_count';
    if (useTargetQps && !inRange(targetQps, 1, 100000)) return invalid('目标速率需在 1 到 100000 之间', 'targetQps');
    if (loadMode === 'fixed_count' && !integerInRange(totalMessages, 1, Number.MAX_SAFE_INTEGER)) {
      return invalid('固定总量必须是正整数', 'totalMessages');
    }
    if (loadMode === 'step' && (!inRange(stepStartQps, 1, stepMaxQps) ||
        !inRange(stepMaxQps, 1, 100000) || stepIncrementQps < 1 || stepIntervalSec < 1)) {
      return invalid('阶梯起始速率不能超过上限，步长和间隔必须大于 0', 'stepStartQps');
    }
    if (loadMode === 'burst' && (!inRange(burstBaseQps, 1, burstPeakQps) ||
        !inRange(burstPeakQps, 1, 100000) || !inRange(burstPeakSec, 1, burstCycleSec) || burstCycleSec < 2)) {
      return invalid('脉冲峰值不能低于基准速率，峰值时长不能超过周期，周期至少 2 秒', 'burstPeakQps');
    }
    if (loadMode === 'stages' && (stages.length > 50 || stages.some((s) =>
        !integerInRange(s.durationSec, 1, 86400) || !inRange(s.startQps, 1, 100000) || !inRange(s.endQps, 1, 100000)))) {
      return invalid('最多设置 50 个阶段，每阶段时长需为正整数，速率需在 1 到 100000 之间');
    }
    const duration = loadMode === 'stages' ? stages.reduce((sum, s) => sum + s.durationSec, 0) : durationSec;
    if (loadMode !== 'fixed_count' && !integerInRange(duration, 1, 86400)) {
      return invalid('压测总时长需为 1 到 86400 之间的整数秒', 'durationSec');
    }
    if ((!useChannelConnections && !integerInRange(connectionsPerChannel, 1, maxConnectionsLimit)) ||
        !integerInRange(windowSize, 1, 2048)) return invalid('请检查连接数及滑动窗口范围',
      !useChannelConnections && !integerInRange(connectionsPerChannel, 1, maxConnectionsLimit) ? 'connectionsPerChannel' : 'windowSize');
    if (!inRange(drainTimeoutSec, 0, 30)) return invalid('回执排空时间需在 0 到 30 秒之间', 'drainTimeoutSec');
    if (webhookUrl.trim() && !isHttpUrl(webhookUrl.trim())) return invalid('Webhook 需为有效的 http:// 或 https:// 地址', 'webhookUrl', true);
    if (probeEnabled && (!inRange(probeIntervalSec, 2, 600) || probeContent.length > 1000)) {
      return invalid('探针间隔需在 2 到 600 秒之间，正文最多 1000 个字符',
        !inRange(probeIntervalSec, 2, 600) ? 'probeIntervalSec' : 'probeContent', true);
    }
    if (slaEnabled && (!inRange(minSuccessRatePct, 0, 100) || maxP99LatencyMs < 0 ||
        !integerInRange(maxConsecutiveFailures, 0, Number.MAX_SAFE_INTEGER) ||
        !integerInRange(maxPendingReports, 0, Number.MAX_SAFE_INTEGER))) return invalid('请检查 SLA 成功率和阈值范围',
        !inRange(minSuccessRatePct, 0, 100) ? 'minSuccessRatePct' :
          maxP99LatencyMs < 0 ? 'maxP99LatencyMs' :
            !integerInRange(maxConsecutiveFailures, 0, Number.MAX_SAFE_INTEGER) ? 'maxConsecutiveFailures' : 'maxPendingReports', true);
    if ((phoneMode === 'sequence' || phoneMode === 'random') && !/^\d{7}$/.test(phonePrefix.trim())) {
      return invalid('号段前缀须为 7 位数字', 'phonePrefix');
    }
    if (phoneMode === 'pool' && parsedPool.some((s) => !isPhoneNumber(s))) {
      return invalid('号码池中含无效号码，请检查数字、长度和分隔符', 'phonePoolText');
    }
    if (phoneMode === 'pool' && parsedPool.length === 0) {
      return invalid('自定义号码池模式下请导入或粘贴至少一个有效手机号', 'phonePoolText');
    }
    if (phoneMode === 'csv' && parsedCsv.rows.length === 0) {
      return invalid(parsedCsv.error ?? '请提供 CSV 表头与至少 1 行数据', 'csvText');
    }
    if (loadMode === 'stages' && stages.length === 0) {
      setError('多阶段曲线模式下请至少添加 1 个压测阶段');
      return null;
    }

    return {
      name: name.trim() || '短信协议压测任务',
      channelIds: selectedChannels,
      loadMode,
      rateLimitUnit,
      batchPhonesPerSubmit,
      targetQps: inRange(targetQps, 1, 100000) ? targetQps : 100,
      stepStartQps: stepStartQps >= 1 ? stepStartQps : 20,
      stepIncrementQps: stepIncrementQps >= 1 ? stepIncrementQps : 30,
      stepIntervalSec: stepIntervalSec >= 1 ? stepIntervalSec : 5,
      stepMaxQps: stepMaxQps >= 1 ? stepMaxQps : 200,
      burstBaseQps: burstBaseQps >= 1 ? burstBaseQps : 30,
      burstPeakQps: burstPeakQps >= 1 ? burstPeakQps : 300,
      burstCycleSec: burstCycleSec >= 2 ? burstCycleSec : 12,
      burstPeakSec: burstPeakSec >= 1 ? burstPeakSec : 4,
      stages: loadMode === 'stages' ? stages : undefined,
      totalMessages: integerInRange(totalMessages, 1, Number.MAX_SAFE_INTEGER) ? totalMessages : 1000,
      durationSec: integerInRange(duration, 1, 86400) ? duration : 20,
      connectionsPerChannel: integerInRange(connectionsPerChannel, 1, maxConnectionsLimit) ? connectionsPerChannel : 2,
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
      phonePrefix: phonePrefix.trim(),
      phonePool: phoneMode === 'pool' ? parsedPool : [],
      csvDataPool: phoneMode === 'csv' ? parsedCsv.rows : undefined,
      probeConfig: probeEnabled
        ? {
            enabled: true,
            intervalSec: Math.max(2, Number(probeIntervalSec) || 5),
            content: probeContent.trim() || undefined,
          }
        : undefined,
      scenarios,
      acceptReducedRetention:executionMode==='performance',
      executionMode,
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
            maxPendingReports: maxPendingReports > 0 ? maxPendingReports : undefined,
            autoStopOnBreach,
            autoThrottleOnBreach,
          }
        : undefined,
      webhookUrl: webhookUrl.trim() || undefined,
    };
  };

  const handleSavePlan = async () => {
    setAttempt(i => i + 1);
    setError(null);
    const cfg = buildConfig();
    if (!cfg) return;
    if (savingPlan) return;
    setSavingPlan(true);
    const planTitle = planNameInput.trim() || name.trim() || '未命名方案';
    try {
      const saved = await api.createPlan({
        id: selectedPlanId || undefined,
        name: planTitle,
        config: cfg,
      });
      setPlans((prev) => [saved, ...prev.filter((p) => p.id !== saved.id)]);
      setSelectedPlanId(saved.id);
      setPlanNameInput(saved.name);
      pushToast('success', `压测方案「${saved.name}」已保存`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPlan(false);
    }
  };

  const handleDeletePlan = async () => {
    if (!selectedPlanId) return;
    try {
      await api.deletePlan(selectedPlanId);
      setPlans((prev) => prev.filter((p) => p.id !== selectedPlanId));
      setSelectedPlanId('');
      setPlanNameInput('');
      pushToast('info', '已删除所选压测方案');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportPhoneFile = async (file: File) => {
    try {
      const text = await file.text();
      if (phoneMode === 'csv') {
        const res = parseCsvDataPool(text);
        if (res.rows.length === 0) {
          pushToast('error', res.error ?? '未在 CSV 文件中识别到有效表头和数据行');
          return;
        }
        setCsvText(text.trim());
        pushToast('success', `已导入 ${file.name}：${res.rows.length} 行，字段 ${res.columns.join(', ')}`);
        return;
      }
      const cleaned = text
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (cleaned.some((s) => !isPhoneNumber(s))) {
        pushToast('error', '号码文件包含无效号码，未覆盖当前号码池');
        return;
      }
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
    setAttempt(i => i + 1);
    if (submitting) return;
    setError(null);
    const cfg = buildConfig();
    if (!cfg) return;

    const targets = cfg.channelIds.map((id) => channels.find((ch) => ch.id === id)!);
    const expected = targets.map((ch) => dispatchTarget(ch, mocks));
    const start = () => submitRun(cfg, expected);
    const external = expected.some((target) => !target.local);
    if (external || cfg.executionMode==='performance') {
      const unit = cfg.rateLimitUnit === 'sms' ? '条' : cfg.rateLimitUnit === 'pdu' ? 'PDU' : '条逻辑短信';
      const peak = cfg.loadMode === 'stages' ? Math.max(...(cfg.stages ?? []).flatMap((s) => [s.startQps, s.endQps])) :
        cfg.loadMode === 'step' ? cfg.stepMaxQps : cfg.loadMode === 'burst' ? cfg.burstPeakQps : cfg.targetQps;
      const volume = cfg.loadMode === 'fixed_count' ? cfg.totalMessages.toLocaleString() + ' 条逻辑短信' :
        cfg.durationSec + ' 秒，按峰值估算 ' + Math.ceil(peak * cfg.durationSec).toLocaleString() + ' ' + unit;
      const list = targets.map((ch, i) => (expected[i].local ? '本机' : '外部') +
        ' · ' + ch.name + '（' + ch.host + ':' + ch.port + '）').join('\n');
      confirm({
        title: external ? '确认外部通道压测' : '确认极限性能模式',
        detail: (cfg.executionMode==='performance' ? '不保留逐条提交关联，无法保证跨重启去重、补记与精确计费。波形每 5 秒采样。\n' : '') + list + '\n总峰值 ' + peak.toLocaleString() + ' ' + unit + '/秒，' + volume +
          '。批量和分片可能影响实际发送量，请核对目标与号码范围。',
        accept: '确认启动压测',
        run: start,
      });
      return;
    }
    await start();
  };

  const submitRun = async (cfg: LoadTestConfig, expected: ReturnType<typeof dispatchTarget>[]) => {
    setSubmitting(true);
    try {
      await api.startLoadTest(cfg, expected);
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
    <div onChangeCapture={() => setError(null)} className="grid grid-cols-1 items-start gap-4 xl:gap-6 lg:grid-cols-[minmax(0,1fr)_300px] xl:grid-cols-[minmax(0,1fr)_328px]">
      {/* Left Main 3-Step Configuration */}
      <div className="min-w-0 space-y-5">
        <SectionLinks label="编排分区" items={[
          ['load-plans', '压测方案'], ['load-targets', '目标通道'], ['load-params', '施压参数'],
          ['load-engine', '抓包与引擎'], ['load-matrix', '场景权重'], ['load-launch', '预估与启动'],
        ]} />
        {onRestore && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-panel px-4 py-2 text-xs">
            载入前的压测编排已暂存
            <button type="button" className="font-medium text-brand" onClick={onRestore}>恢复之前的草稿</button>
          </div>
        )}
        {error && (
          <div id="config-error" ref={errorRef} role="alert" tabIndex={-1} className="rounded-[10px] border border-danger/40 bg-danger/10 px-4 py-3 text-sm text-danger">
            {error}
          </div>
        )}

<section className="work-card space-y-2 text-xs">
              <label className="flex flex-wrap items-center gap-3 font-medium text-ink">
                运行模式
                <select aria-label="运行模式" className="work-input h-9 min-w-0" value={executionMode}
                  onChange={e=>{
                    const mode=e.target.value as typeof executionMode;
                    setMode(mode);
}}>
                  <option value="standard">标准压测</option>
                  <option value="performance">极限性能</option>
                  <option value="verification">完整业务验证</option>
                </select>
              </label>
              <p className={executionMode==='performance'?'text-warn':'text-ink-2'}>
                {executionMode==='performance'?'关闭抓包，波形每 5 秒采样。仅统计运行期报告，不保留逐条提交关联，无法保证补记和精确计费。':
                  executionMode==='verification'?'强制开启抓包和回执追踪。可靠推送须在对应挡板实例单独启用。':'保留当前追踪和抓包设置，启用回执追踪后登记逐条提交。'}</p>
</section>
        <section id="load-plans" tabIndex={-1} className="overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel">
          {/* Row 1: Saved Plans Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3">
            <div className="flex w-full min-w-0 flex-wrap items-center gap-2.5 text-xs sm:w-auto">
              <span className="font-semibold text-ink">压测方案模板</span>
              <select
                aria-label="选择已存方案"
                value={selectedPlanId}
                disabled={savingPlan}
                onChange={(e) => {
                  const pid = e.target.value;
                  if (pid) onBeforeReplace();
                  setSelectedPlanId(pid);
                  const found = plans.find((p) => p.id === pid);
                  if (found) {
                    applyConfig(found.config);
                    setPlanNameInput(found.name);
                    pushToast('info', `已加载方案「${found.name}」`);
                  }
                }}
                className="h-8 min-w-0 max-w-full sm:w-64 rounded-[6px] border border-line-strong bg-bench px-2.5 text-xs text-ink focus:border-brand focus:bg-panel focus:outline-none"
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
                  disabled={savingPlan}
                  onClick={() => confirm({
                    title: '删除压测方案',
                    detail: `确定删除「${plans.find((p) => p.id === selectedPlanId)?.name ?? selectedPlanId}」吗？已保存的方案将无法恢复。`,
                    accept: '确认删除',
                    run: handleDeletePlan,
                  })}
                  title="删除所选方案"
                  className="inline-flex h-8 items-center gap-1 rounded-[6px] border border-line-strong bg-bench px-2.5 text-xs text-ink-2 transition-colors hover:border-danger hover:text-danger"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>删除</span>
                </button>
              )}
            </div>

            <div className="flex w-full items-center gap-2 sm:w-auto">
              <input
                disabled={savingPlan}
                aria-label="方案名称" value={planNameInput}
                onChange={(e) => setPlanNameInput(e.target.value)}
                placeholder="方案名称（默认同任务名）"
                className="h-8 min-w-0 flex-1 rounded-[6px] border border-line-strong bg-bench px-2.5 text-xs text-ink focus:border-brand focus:bg-panel focus:outline-none sm:w-44 sm:flex-none"
              />
              <button
                type="button"
                disabled={savingPlan}
                onClick={handleSavePlan}
                className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-brand/40 bg-brand/10 px-3 text-xs font-medium text-brand transition-colors hover:bg-brand/15"
              >
                <BookmarkPlus className="h-3.5 w-3.5" />
                <span>{savingPlan ? '正在保存…' : selectedPlanId ? '更新方案' : '保存当前方案'}</span>
              </button>
            </div>
          </div>

          {/* Row 2: HTTP V3 Mixed Load Test Scheme Presets (Balanced 4-Col Grid) */}
          <div className="space-y-3 bg-bench/45 px-5 py-3.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button type="button" aria-expanded={showSchemes} aria-controls="scheme-presets"
                onClick={() => setShowSchemes(open => !open)}
                className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-left font-semibold text-ink">
                <span className="inline-flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5 text-[#0891B2]" />
                  <span>HTTP V3 混合压测一键预设</span>
                </span>
                <span className="whitespace-nowrap font-normal text-ink-3">
                  20,000 条/s · 批500 / 通10 / 验1
                </span>
                <span className="font-medium text-brand">{showSchemes ? '收起预设' : '展开预设'}</span>
              </button>
              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-ink-2 hover:text-ink">
                  <input
                    type="checkbox"
                    checked={schemeUse5Stage}
                    onChange={(e) => setSchemeUse5Stage(e.target.checked)}
                    className="accent-brand"
                  />
                  <span>5 档阶梯加压 (60 分钟)</span>
                </label>
                {customMixedScenarios && (
                  <button
                    type="button"
                    onClick={() => setCustomMixedScenarios(null)}
                    className="font-medium text-danger hover:underline"
                  >
                    退出异构混合模式
                  </button>
                )}
              </div>
            </div>

            <div id="scheme-presets" className={showSchemes ? 'grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4' : 'hidden'}>
              {(
                [
                  { id: 1, title: '场景一 · 纯批量', meta: '100% 批量 · 40 req/s' },
                  { id: 2, title: '场景二 · 批+通', meta: '50% 批 + 50% 通 · 1,020 req/s' },
                  { id: 3, title: '场景三 · 主容量全混', meta: '50% 批 + 30% 通 + 20% 验 · 4,620 req/s' },
                  { id: 4, title: '场景四 · 通知为主', meta: '40% 批 + 55% 通 + 5% 验 · 2,116 req/s' },
                ] as const
              ).map((sc) => (
                <button
                  key={sc.id}
                  type="button"
                  onClick={() => applyHttpV3MixedPreset(sc.id)}
                  className="flex flex-col items-start rounded-[8px] border border-line bg-panel px-3 py-2 text-left transition-colors hover:border-[#0891B2] hover:bg-[#0891B2]/6"
                >
                  <span className="font-semibold text-ink">{sc.title}</span>
                  <span className="mt-0.5 text-[11px] text-ink-3 tabular-nums">{sc.meta}</span>
                </button>
              ))}
            </div>

            {customMixedScenarios && (
              <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-3">
                {customMixedScenarios.map((sc, idx) => (
                  <div
                    key={sc.templateId + idx}
                    className="flex items-center justify-between gap-2 rounded-[8px] border border-line bg-panel px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium text-ink">{sc.label || sc.category}</div>
                      <div className="text-[11px] text-ink-3 tabular-nums">
                        权重 {sc.weight} · {sc.batchSize ?? batchPhonesPerSubmit} 号/req
                      </div>
                    </div>
                    <input
                      type="number"
                      min={1}
                      max={1000}
                      aria-label={'场景 ' + (idx + 1) + ' 单请求号码数'} value={sc.batchSize ?? batchPhonesPerSubmit}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        setCustomMixedScenarios((prev) =>
                          prev ? prev.map((it, i) => (i === idx ? { ...it, batchSize: v } : it)) : prev
                        );
                      }}
                      title="单请求号码数"
                      className="h-7 w-16 rounded-[5px] border border-line-strong bg-bench px-2 text-right font-mono text-xs text-ink tabular-nums"
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* Step 1: Channels (Structured Hairline List — Zero Orphan Cards for Any Channel Count) */}
        <section id="load-targets" tabIndex={-1} className="min-w-0 overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-3.5">
            <div className="flex items-center gap-2.5">
              <span className="flex h-5 w-5 items-center justify-center rounded-[5px] bg-ink text-[11px] font-semibold text-panel tabular-nums">
                1
              </span>
              <h2 className="text-sm font-semibold text-ink">选择压测目标通道</h2>
              <span className="text-xs text-ink-3 tabular-nums">
                已选 {selectedChannels.length}/{channels.filter((c) => c.enabled !== false).length}
              </span>
            </div>
            <div className="inline-flex items-center divide-x divide-line overflow-hidden rounded-[6px] border border-line bg-bench text-xs">
              <button
                type="button"
                disabled={!channels.length}
                onClick={() =>
                  setSelectedChannels(channels.filter((c) => c.enabled !== false).map((c) => c.id))
                }
                className="h-7 px-3 text-ink-2 transition-colors hover:bg-panel hover:text-brand disabled:opacity-50"
              >
                全选
              </button>
              <button
                type="button"
                disabled={!channels.length}
                onClick={() => {
                  setSelectedChannels(localIds);
                  if (!localIds.length) pushToast('info', '没有匹配运行中本机挡板的内置通道');
                }}
                className="h-7 px-3 text-ink-2 transition-colors hover:bg-panel hover:text-brand disabled:opacity-50"
              >
                仅内置 Mock
              </button>
              <button
                type="button"
                onClick={() => setSelectedChannels([])}
                className="h-7 px-3 text-ink-2 transition-colors hover:bg-panel hover:text-danger"
              >
                清空
              </button>
            </div>
          </div>

          <div className="max-h-[min(45dvh,26rem)] divide-y divide-line overflow-y-auto">
            {channels.map((ch) => {
              const isEnabled = ch.enabled !== false;
              const checked = isEnabled && selectedChannels.includes(ch.id);
              const meta = PROTOCOL_META[ch.protocol];
              return (
                <div
                  key={ch.id}
                  className={`flex items-center justify-between gap-3 px-5 py-3 transition-colors ${
                    !isEnabled
                      ? 'bg-bench/40 opacity-55'
                      : checked
                        ? 'bg-brand/7'
                        : 'hover:bg-hover'
                  }`}
                  style={{ borderLeft: `3px solid ${checked ? meta.color : 'transparent'}` }}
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
                    <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-4 gap-y-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="break-all text-[13px] font-medium text-ink">
                          {ch.name}
                        </span>
                        {isEnabled && !isLocalMock(ch, mocks) && (
                          <span className="shrink-0 text-xs font-medium text-warn">外部目标</span>
                        )}
                        {!isEnabled && (
                          <span className="shrink-0 rounded bg-well px-1.5 py-0.5 text-[11px] font-medium text-ink-3">
                            已停用
                          </span>
                        )}
                        {isEnabled && occupiedChannelIds.includes(ch.id) && (
                          <span className="shrink-0 rounded bg-warn/15 px-1.5 py-0.5 text-[11px] font-medium text-warn">
                            压测占用中
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 text-xs text-ink-3 tabular-nums">
                        <span className="font-mono text-ink-2">
                          {ch.host}:{ch.port}
                        </span>
                        <span>账号 {ch.account}</span>
                        <span>默认 {ch.connections ?? 2} 连接</span>
                      </div>
                    </div>
                  </label>
                  <div className="flex shrink-0 items-center gap-2.5">
                    {checked && channelDispatchMode === 'weighted' && (
                      <div className="flex items-center gap-1.5 text-xs text-ink-2">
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
                          className="h-7 w-14 rounded-[5px] border border-line-strong bg-panel px-1.5 text-right font-mono text-xs text-ink tabular-nums"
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
        <section id="load-params" tabIndex={-1} className="min-w-0 overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel">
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
                <label htmlFor="load-name" className="mb-1.5 block text-xs font-medium text-ink-2">
                  任务名称
                </label>
                <input
                  id="load-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-3 text-[13px] text-ink focus:border-brand focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink-2">
                  施压模式
                </label>
                <div className="grid h-9 grid-cols-5 rounded-[6px] border border-line bg-well p-0.5 text-xs">
                  {(
                    [
                      { id: 'constant', label: '恒定' },
                      { id: 'step', label: '阶梯' },
                      { id: 'burst', label: '脉冲' },
                      { id: 'stages', label: '多阶段' },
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

            {loadMode === 'stages' && (
              <div className="space-y-2.5 rounded-[8px] border border-line bg-bench/80 p-3.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-ink">
                    自定义多阶段爬坡/稳态/降载曲线（总时长{' '}
                    {stages.reduce((a, s) => a + Math.max(1, s.durationSec || 1), 0)}s）
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setStages(DEFAULT_STAGES)}
                      className="rounded border border-line bg-panel px-2 py-0.5 text-[11px] text-ink-2 hover:border-brand hover:text-brand"
                    >
                      经典四段预设
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setStages((prev) => [
                          ...prev,
                          {
                            label: `阶段 ${prev.length + 1}`,
                            durationSec: 10,
                            startQps: prev[prev.length - 1]?.endQps ?? 100,
                            endQps: prev[prev.length - 1]?.endQps ?? 100,
                          },
                        ])
                      }
                      className="inline-flex items-center gap-1 rounded border border-brand/40 bg-brand/10 px-2 py-0.5 text-[11px] font-medium text-brand hover:bg-brand/15"
                    >
                      <Plus className="h-3 w-3" />
                      <span>加阶段</span>
                    </button>
                  </div>
                </div>
                <div className="space-y-1.5">
                  {stages.map((st, idx) => (
                    <div
                      key={idx}
                      className="grid grid-cols-1 items-center gap-2 rounded-[5px] border border-line bg-panel p-2 sm:grid-cols-[1fr_95px_95px_95px_auto]"
                    >
                      <input
                        aria-label={'阶段 ' + (idx + 1) + ' 名称'} value={st.label ?? ''}
                        onChange={(e) =>
                          setStages((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, label: e.target.value } : item
                            )
                          )
                        }
                        placeholder={`阶段 ${idx + 1}`}
                        className="h-7 rounded border border-line-strong bg-bench px-2 text-xs text-ink"
                      />
                      <div className="flex items-center gap-1">
                        <span className="text-[11px] text-ink-3">秒</span>
                        <input
                          type="number"
                          min={1}
                          aria-label={'阶段 ' + (idx + 1) + ' 持续秒数'} value={st.durationSec}
                          onChange={(e) =>
                            setStages((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, durationSec: Math.max(1, Number(e.target.value) || 1) } : item
                              )
                            )
                          }
                          className="h-7 w-full rounded border border-line-strong bg-bench px-1.5 font-mono tabular-nums"
                        />
                      </div>
                      <div className="flex items-center gap-1">
                        <span className="text-[11px] text-ink-3">起</span>
                        <input
                          type="number"
                          min={1}
                          aria-label={'阶段 ' + (idx + 1) + ' 起始速率'} value={st.startQps}
                          onChange={(e) =>
                            setStages((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, startQps: Math.max(1, Number(e.target.value) || 1) } : item
                              )
                            )
                          }
                          className="h-7 w-full rounded border border-line-strong bg-bench px-1.5 font-mono tabular-nums"
                        />
                      </div>
                      <div className="flex items-center gap-1">
                        <span className="text-[11px] text-ink-3">止</span>
                        <input
                          type="number"
                          min={1}
                          aria-label={'阶段 ' + (idx + 1) + ' 结束速率'} value={st.endQps}
                          onChange={(e) =>
                            setStages((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, endQps: Math.max(1, Number(e.target.value) || 1) } : item
                              )
                            )
                          }
                          className="h-7 w-full rounded border border-line-strong bg-bench px-1.5 font-mono tabular-nums"
                        />
                      </div>
                      <button
                        type="button"
                        disabled={stages.length <= 1}
                        onClick={() => setStages((prev) => prev.filter((_, i) => i !== idx))}
                        className="rounded p-1 text-ink-3 hover:bg-danger/10 hover:text-danger disabled:opacity-30"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 rounded-[8px] bg-bench/80 p-3.5 sm:grid-cols-4">
              {loadMode === 'fixed_count' ? (
                <div>
                  <label htmlFor="load-totalMessages" className="mb-1 block text-xs text-ink-2">总条数 (逻辑短信)</label>
                  <input
                    id="load-totalMessages"
                    type="number"
                    min={1}
                    {...validationProps('totalMessages')}
                    value={totalMessages}
                    onChange={(e) => setTotalMessages(Number(e.target.value))}
                    className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums focus:border-brand focus:outline-none"
                  />
                </div>
              ) : (
                <div>
                  <label htmlFor="load-durationSec" className="mb-1 block text-xs text-ink-2">持续时长 (秒)</label>
                  <input
                    id="load-durationSec"
                    type="number"
                    min={1}
                    {...validationProps('durationSec')}
                    value={durationSec}
                    onChange={(e) => setDurationSec(Number(e.target.value))}
                    className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums focus:border-brand focus:outline-none"
                  />
                </div>
              )}

              {(loadMode === 'constant' || loadMode === 'fixed_count') && (
                <div>
                  <label htmlFor="load-targetQps" className="mb-1 block text-xs text-ink-2">
                    目标速率 ({rateLimitUnit === 'pdu' ? 'PDU/s' : '条/s'})
                  </label>
                  <input
                    id="load-targetQps"
                    type="number"
                    min={1}
                    {...validationProps('targetQps')}
                    value={targetQps}
                    onChange={(e) => setTargetQps(Number(e.target.value))}
                    className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm text-brand tabular-nums focus:border-brand focus:outline-none"
                  />
                  {error && errorField === 'targetQps' && <span className="text-xs text-danger">请填写 1 到 100000 之间的速率</span>}
                </div>
              )}

              {loadMode === 'step' && (
                <>
                  <div>
                    <label htmlFor="load-stepStartQps" className="mb-1 block text-xs text-ink-2">起始 QPS</label>
                    <input
                      id="load-stepStartQps"
                      type="number"
                      {...validationProps('stepStartQps')}
                      value={stepStartQps}
                      onChange={(e) => setStepStartQps(Number(e.target.value))}
                      className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="load-stepIncrementQps" className="mb-1 block text-xs text-ink-2">阶梯步长</label>
                    <input
                      id="load-stepIncrementQps"
                      type="number"
                      value={stepIncrementQps}
                      onChange={(e) => setStepIncrementQps(Number(e.target.value))}
                      className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="load-stepIntervalSec" className="mb-1 block text-xs text-ink-2">每阶时长 (秒)</label>
                    <input
                      id="load-stepIntervalSec"
                      type="number"
                      value={stepIntervalSec}
                      onChange={(e) => setStepIntervalSec(Number(e.target.value))}
                      className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="load-stepMaxQps" className="mb-1 block text-xs text-ink-2">峰值上限 QPS</label>
                    <input
                      id="load-stepMaxQps"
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
                    <label htmlFor="load-burstBaseQps" className="mb-1 block text-xs text-ink-2">基线 QPS</label>
                    <input
                      id="load-burstBaseQps"
                      type="number"
                      value={burstBaseQps}
                      onChange={(e) => setBurstBaseQps(Number(e.target.value))}
                      className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="load-burstPeakQps" className="mb-1 block text-xs text-ink-2">峰值 QPS</label>
                    <input
                      id="load-burstPeakQps"
                      type="number"
                      {...validationProps('burstPeakQps')}
                      value={burstPeakQps}
                      onChange={(e) => setBurstPeakQps(Number(e.target.value))}
                      className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="load-burstCycleSec" className="mb-1 block text-xs text-ink-2">周期总长 (秒)</label>
                    <input
                      id="load-burstCycleSec"
                      type="number"
                      value={burstCycleSec}
                      onChange={(e) => setBurstCycleSec(Number(e.target.value))}
                      className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="load-burstPeakSec" className="mb-1 block text-xs text-ink-2">峰值持续 (秒)</label>
                    <input
                      id="load-burstPeakSec"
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
                  <label htmlFor="load-connectionsPerChannel" className="text-xs text-ink-2">
                    {isPureHttpV3Selected ? '每通道并发 Socket (1-2000)' : '每通道连接数 (1-200)'}
                  </label>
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
                  max={maxConnectionsLimit}
                  disabled={useChannelConnections}
                  {...validationProps('connectionsPerChannel')}
                  id="load-connectionsPerChannel" value={connectionsPerChannel}
                  onChange={(e) =>
                    setConnectionsPerChannel(
                      Math.max(1, Math.min(maxConnectionsLimit, Number(e.target.value) || 1))
                    )
                  }
                  title={
                    useChannelConnections
                      ? '已启用按各通道自身配置的连接数建连'
                      : isPureHttpV3Selected
                        ? 'HTTP V3 并发 Socket 池容量（单通道最高 2000）'
                        : '统一覆盖所有选中通道的连接数'
                  }
                  className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums disabled:bg-well disabled:text-ink-3"
                />
                {isPureHttpV3Selected && !useChannelConnections && (
                  <div className="mt-1.5 space-y-1">
                    <div className="flex flex-wrap gap-1">
                      {[64, 256, 500, 1000, 1500, 2000].map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => setConnectionsPerChannel(preset)}
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums transition-colors ${
                            connectionsPerChannel === preset
                              ? 'border-brand bg-brand/12 font-semibold text-brand'
                              : 'border-line bg-panel text-ink-2 hover:border-brand/50 hover:text-ink'
                          }`}
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                    <p className="text-[10.5px] leading-snug text-ink-3 tabular-nums">
                      {(() => {
                        const rawPeak =
                          loadMode === 'step'
                            ? Math.max(stepStartQps, stepMaxQps)
                            : loadMode === 'burst'
                              ? Math.max(burstBaseQps, burstPeakQps)
                              : loadMode === 'stages'
                                ? Math.max(1, ...stages.map((s) => Math.max(s.startQps, s.endQps)))
                                : targetQps;
                        let avgBatch = Math.max(1, batchPhonesPerSubmit);
                        if (customMixedScenarios && customMixedScenarios.length > 0) {
                          const totalW = customMixedScenarios.reduce((s, x) => s + Math.max(0, x.weight), 0);
                          if (totalW > 0) {
                            const effReqPerSms = customMixedScenarios.reduce(
                              (s, x) => s + (Math.max(0, x.weight) / totalW) / Math.max(1, x.batchSize ?? 1),
                              0
                            );
                            avgBatch = effReqPerSms > 0 ? 1 / effReqPerSms : 1;
                          }
                        }
                        const estHttpQps =
                          rateLimitUnit === 'sms' ? Math.max(1, Math.round(rawPeak / avgBatch)) : rawPeak;
                        const rec20 = Math.min(2000, Math.max(16, Math.ceil((estHttpQps * 0.02) / Math.max(1, selectedChannels.length))));
                        const rec30 = Math.min(2000, Math.max(16, Math.ceil((estHttpQps * 0.03) / Math.max(1, selectedChannels.length))));
                        return `约 ${estHttpQps.toLocaleString()} HTTP req/s：公网 20ms RTT 建议 >= ${rec20} · 30ms RTT 建议 >= ${rec30}`;
                      })()}
                    </p>
                  </div>
                )}
              </div>
              <div>
                <label htmlFor="load-windowSize" className="mb-1 block text-xs text-ink-2">滑动窗口大小</label>
                <input
                  id="load-windowSize"
                  type="number"
                  min={1}
                  max={2048}
                  {...validationProps('windowSize')}
                  value={windowSize}
                  onChange={(e) => setWindowSize(Number(e.target.value))}
                  className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="load-encodingMode" className="mb-1.5 block text-xs font-medium text-ink-2">字符编码策略</label>
                <select
                  id="load-encodingMode"
                  value={encodingMode}
                  onChange={(e) => setEncodingMode(e.target.value as EncodingMode)}
                  className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 text-[13px] text-ink focus:border-brand focus:outline-none"
                >
                  <option value="auto">Auto (纯ASCII用0 / 其余UCS-2)</option>
                  <option value="ucs2">强制 UCS-2 / UTF-16BE</option>
                  <option value="gb18030">GB18030 (MsgFmt=15)</option>
                  <option value="gbk">GBK (MsgFmt=15)</option>
                  <option value="ascii">ASCII (MsgFmt=0)</option>
                </select>
              </div>
              <div>
                <label htmlFor="load-udhMode" className="mb-1.5 block text-xs font-medium text-ink-2">长短信 UDH 模式</label>
                <select
                  id="load-udhMode"
                  value={udhMode}
                  onChange={(e) => setUdhMode(e.target.value as UdhMode)}
                  className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 text-[13px] text-ink focus:border-brand focus:outline-none"
                >
                  <option value="6byte">6 字节 UDH (134B/片)</option>
                  <option value="7byte">7 字节 UDH (132B/片)</option>
                </select>
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink-2">限速控制口径</label>
                <div className="grid h-9 grid-cols-3 rounded-[6px] border border-line bg-well p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setRateLimitUnit('logical')}
                    className={`rounded-[4px] font-medium transition-colors ${
                      rateLimitUnit === 'logical' ? 'bg-panel text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                    }`}
                  >
                    逻辑短信/s
                  </button>
                  <button
                    type="button"
                    onClick={() => setRateLimitUnit('pdu')}
                    className={`rounded-[4px] font-medium transition-colors ${
                      rateLimitUnit === 'pdu' ? 'bg-panel text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                    }`}
                  >
                    底层 PDU/s
                  </button>
                  <button
                    type="button"
                    onClick={() => setRateLimitUnit('sms')}
                    className={`rounded-[4px] font-medium transition-colors ${
                      rateLimitUnit === 'sms' ? 'bg-panel text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                    }`}
                  >
                    下发条/s
                  </button>
                </div>
              </div>
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label htmlFor="load-batchPhonesPerSubmit" className="text-xs font-medium text-ink-2">单包群发人数 (1-1000)</label>
                  <span className="truncate text-[11px] text-ink-3" title="HTTP V3 支持批量动态变量 {{phone}}/{{rand6}}">
                    HTTP V3 支持 &#123;&#123;phone&#125;&#125;/&#123;&#123;rand6&#125;&#125;
                  </span>
                </div>
                <input
                  type="number"
                  min={1}
                  max={1000}
                  {...validationProps('batchPhonesPerSubmit')}
                  id="load-batchPhonesPerSubmit" value={batchPhonesPerSubmit}
                  onChange={(e) =>
                    setBatchPhonesPerSubmit(Math.max(1, Math.min(1000, Number(e.target.value))))
                  }
                  className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-[13px] tabular-nums focus:border-brand focus:outline-none"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="load-phoneMode" className="mb-1 block text-xs text-ink-2">被叫号码生成</label>
                <select
                  id="load-phoneMode"
                  value={phoneMode}
                  onChange={(e) => setPhoneMode(e.target.value as PhoneMode)}
                  className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 text-[13px] text-ink"
                >
                  <option value="sequence">顺序递增号段</option>
                  <option value="random">随机号段</option>
                  <option value="pool">自定义号码池 (粘贴或导入文件)</option>
                  <option value="csv">多列 CSV 参数化数据池 (支持 &#123;变量&#125;)</option>
                </select>
              </div>
              {phoneMode !== 'pool' && phoneMode !== 'csv' ? (
                <div>
                  <label htmlFor="load-phonePrefix" className="mb-1 block text-xs text-ink-2">号段前缀 (7位)</label>
                  <input
                    id="load-phonePrefix"
                    {...validationProps('phonePrefix')}
                    value={phonePrefix}
                    onChange={(e) => setPhonePrefix(e.target.value)}
                    className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-[13px] tabular-nums"
                  />
                </div>
              ) : (
                <div className="flex items-end justify-between gap-2 pb-0.5">
                  <span className="font-mono text-xs text-ink-2 tabular-nums">
                    {phoneMode === 'csv' ? (
                      <>
                        已解析 <strong className="text-brand">{parsedCsv.rows.length}</strong> 行 · 变量{' '}
                        {parsedCsv.columns.map((c) => `{${c}}`).join(' ')}
                      </>
                    ) : (
                      <>
                        已识别有效号码：<strong className="text-brand">{parsedPool.length}</strong> 个
                      </>
                    )}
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
                {...validationProps('phonePoolText')}
                aria-label="号码池" value={phonePoolText}
                onChange={(e) => setPhonePoolText(e.target.value)}
                placeholder="每行或逗号分隔输入真实测试手机号，例如：&#10;13800138001&#10;13800138002"
                className="w-full rounded-[6px] border border-line-strong bg-bench p-2.5 font-mono text-xs text-ink focus:border-brand focus:bg-panel focus:outline-none"
              />
            )}

            {phoneMode === 'csv' && (
              <div className="space-y-1.5">
                <textarea
                  rows={4}
                  {...validationProps('csvText')}
                  aria-label="CSV 数据" value={csvText}
                  onChange={(e) => setCsvText(e.target.value)}
                  placeholder="首行必须包含一个号码列（如 phone 或 mobile），模板中可直接引用 {user}、{code} 等任意列变量"
                  className="w-full rounded-[6px] border border-line-strong bg-bench p-2.5 font-mono text-xs text-ink focus:border-brand focus:bg-panel focus:outline-none"
                />
                <p className="text-[11px] text-ink-3">
                  {csvText && parsedCsv.error && <span className="block text-danger">{parsedCsv.error}</span>}
                  每个号码使用同一行的变量，短信模板中可直接写{' '}
                  <code className="text-ink">{'{user}'}</code>、
                  <code className="text-ink">{'{code}'}</code> 等列名占位符（与{' '}
                  <code className="text-ink">{'{seq}/{rand6}/{time}/{phone}'}</code> 兼容）
                </p>
              </div>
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
            <div id="load-engine" tabIndex={-1} className="rounded-[8px] bg-bench/80 p-3.5 space-y-3 text-xs">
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
                      disabled={executionMode!=='standard'} onClick={() => setPacketCaptureMode('all')}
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
                      disabled={executionMode!=='standard'} onClick={() => setPacketCaptureMode('sample')}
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
                      disabled={executionMode!=='standard'} onClick={() => setPacketCaptureMode('off')}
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
                    <label htmlFor="load-loadWorkers" className="font-medium text-ink">发压多核并行引擎</label>
                    <span className="text-[11px] text-ink-3">
                      Worker Threads 并行编码发包
                    </span>
                  </div>
                  <select
                    {...validationProps('loadWorkers')}
                    id="load-loadWorkers" value={loadWorkers}
                    onChange={(e) => setLoadWorkers(Number(e.target.value))}
                    aria-label="发压多核并行引擎"
                    className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 text-xs text-ink"
                  >
                    <option value={0}>自动（高 QPS 自动启用多核 Worker）</option>
                    <option value={1}>单核主线程 (1)</option>
                    <option value={2}>2 核并行 Worker</option>
                    <option value={4}>4 核并行 Worker（推荐万级 PDU）</option>
                    <option value={8}>8 核并行 Worker（30,000+ 冲刺）</option>
                    <option value={12}>12 核并行 Worker（公网高并发）</option>
                    <option value={16}>16 核并行 Worker（公网极限并发）</option>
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
                      {...validationProps('packetSampleRate')}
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
                    disabled={executionMode==='verification'} checked={enableReportTracking}
                    onChange={(e) => (executionMode==='performance'?setFastTracking:setEnableReportTracking)(e.target.checked)}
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
                    {...validationProps('drainTimeoutSec')}
                    aria-label="结束排空等待（秒）" value={drainTimeoutSec}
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
                <span>SLA 熔断、探针与 Webhook</span>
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
                  <div className="flex flex-wrap items-center gap-4">
                    <label className="flex cursor-pointer items-center gap-2 text-ink-2">
                      <input
                        type="checkbox"
                        checked={autoStopOnBreach}
                        disabled={!slaEnabled}
                        onChange={(e) => {
                          setAutoStopOnBreach(e.target.checked);
                          if (e.target.checked) setAutoThrottleOnBreach(false);
                        }}
                        className="accent-brand"
                      />
                      <span>越界后自动停止施压</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-ink-2">
                      <input
                        type="checkbox"
                        checked={autoThrottleOnBreach}
                        disabled={!slaEnabled}
                        onChange={(e) => {
                          setAutoThrottleOnBreach(e.target.checked);
                          if (e.target.checked) setAutoStopOnBreach(false);
                        }}
                        className="accent-brand"
                      />
                      <span>越界后自动降速 50% 保护客户环境</span>
                    </label>
                  </div>
                </div>

                {slaEnabled && (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                    <div>
                      <label htmlFor="load-minSuccessRatePct" className="mb-1 block text-ink-2">最低提交成功率 (%)</label>
                      <input
                        id="load-minSuccessRatePct"
                        type="number"
                        min={0}
                        max={100}
                        {...validationProps('minSuccessRatePct')}
                        value={minSuccessRatePct}
                        onChange={(e) => setMinSuccessRatePct(Number(e.target.value))}
                        className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                      />
                    </div>
                    <div>
                      <label htmlFor="load-maxP99LatencyMs" className="mb-1 block text-ink-2">最大 P99 延迟 (ms)</label>
                      <input
                        id="load-maxP99LatencyMs"
                        type="number"
                        min={0}
                        {...validationProps('maxP99LatencyMs')}
                        value={maxP99LatencyMs}
                        onChange={(e) => setMaxP99LatencyMs(Number(e.target.value))}
                        className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                      />
                    </div>
                    <div>
                      <label htmlFor="load-maxConsecutiveFailures" className="mb-1 block text-ink-2">最大连续失败次数</label>
                      <input
                        id="load-maxConsecutiveFailures"
                        type="number"
                        min={0}
                        {...validationProps('maxConsecutiveFailures')}
                        value={maxConsecutiveFailures}
                        onChange={(e) => setMaxConsecutiveFailures(Number(e.target.value))}
                        className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                      />
                    </div>
                    <div>
                      <label htmlFor="load-maxPendingReports" className="mb-1 block text-ink-2">最大回执积压数 (0=不限)</label>
                      <input
                        id="load-maxPendingReports"
                        type="number"
                        min={0}
                        {...validationProps('maxPendingReports')}
                        value={maxPendingReports}
                        onChange={(e) => setMaxPendingReports(Math.max(0, Number(e.target.value) || 0))}
                        className="w-full rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 font-mono text-sm tabular-nums"
                      />
                    </div>
                  </div>
                )}

                <div className="border-t border-line pt-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex cursor-pointer items-center gap-2 font-medium text-ink">
                      <input
                        type="checkbox"
                        checked={probeEnabled}
                        onChange={(e) => setProbeEnabled(e.target.checked)}
                        className="accent-brand"
                      />
                      <span>开启高并发伴随正确性探针（端到端抽检无损还原与回执）</span>
                    </label>
                    {probeEnabled && (
                      <div className="flex items-center gap-1.5">
                        <span className="text-ink-2">间隔</span>
                        <input
                          type="number"
                          min={2}
                          max={300}
                          {...validationProps('probeIntervalSec')}
                          aria-label="探针间隔（秒）" value={probeIntervalSec}
                          onChange={(e) =>
                            setProbeIntervalSec(Math.max(2, Number(e.target.value) || 5))
                          }
                          className="h-7 w-16 rounded border border-line-strong bg-panel px-2 font-mono tabular-nums"
                        />
                        <span className="text-ink-2">秒</span>
                      </div>
                    )}
                  </div>
                  {probeEnabled && (
                    <input
                      {...validationProps('probeContent')}
                      aria-label="探针内容" value={probeContent}
                      onChange={(e) => setProbeContent(e.target.value)}
                      placeholder="可选自定义探针短信内容（留空自动携带时间戳与 Emoji 校验）"
                      className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 text-xs text-ink"
                    />
                  )}
                </div>

                <div>
                  <label htmlFor="load-webhookUrl" className="mb-1 block text-ink-2">
                    压测完成 Webhook 通知地址（支持钉钉 / 企微 / 飞书 / 通用 JSON）
                  </label>
                  <SecretInput
                    id="load-webhookUrl"
                    label="压测完成 Webhook 地址"
                    {...validationProps('webhookUrl')}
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
        <section id="load-matrix" tabIndex={-1} className="min-w-0 overflow-hidden rounded-[10px] border border-line bg-panel shadow-panel">
          {customMixedScenarios && (
            <div className="flex flex-wrap items-center justify-between gap-2 bg-brand/5 px-5 py-3 text-xs">
              <span>已使用上方的混合场景配置，普通模板权重暂不生效。</span>
              <button type="button" className="text-brand underline" onClick={() => setCustomMixedScenarios(null)}>
                切换为普通模板
              </button>
            </div>
          )}
          <fieldset disabled={!!customMixedScenarios} className="min-w-0 disabled:opacity-50">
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
                      aria-label={tpl.name + ' 权重'} value={w}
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
          </fieldset>
        </section>
      </div>

      {/* Right Sticky Launch & Telemetry Estimator Bay */}
      <aside id="load-launch" tabIndex={-1} className="lg:sticky lg:top-20 lg:max-h-[calc(100dvh-88px)] lg:overflow-y-auto rounded-[12px] border border-line bg-panel p-5 shadow-panel space-y-4">
        <div className="flex items-center justify-between border-b border-line pb-3">
          <h2 className="text-sm font-semibold text-ink">发压预估与启动舱</h2>
          <span className="rounded-[5px] bg-brand/10 px-2 py-0.5 text-xs font-medium text-brand">
            {loadMode === 'constant'
              ? '恒定施压'
              : loadMode === 'step'
                ? '阶梯增压'
                : loadMode === 'burst'
                  ? '脉冲突发'
                  : loadMode === 'stages'
                    ? '多阶段曲线'
                    : '固定总量'}
          </span>
        </div>

        <section aria-label="启动前核查" className="rounded-lg bg-bench p-3 space-y-1 text-xs">
          <strong className={executionMode==='performance'?'text-warn':'text-brand'}>{{standard:'标准压测',verification:'完整业务验证',performance:'极限性能'}[executionMode]}</strong>
          <div>抓包 · {{all:'全量',sample:'抽样',off:'关闭'}[packetCaptureMode]}　回执追踪 · {enableReportTracking?'开启':'关闭'}</div>
          <div>{executionMode==='performance'?'仅估算计费，不能历史补记':enableReportTracking?'登记提交关联，可补记和核账':'未追踪，无法逐条核账'}</div>
          <div>{overlappingSelected.length?'通道被占用':selectedChannels.length?'已选 '+selectedChannels.length+' 条通道':'请选择通道'} · {activeScenariosCount} 个场景</div>
<div>峰值 {peakRate?.toLocaleString()} {rateLabel}/秒 · {loadMode==='fixed_count'?totalMessages.toLocaleString()+' 条逻辑短信':plannedSeconds+' 秒 · 按峰值估算 '+Math.ceil(peakRate*plannedSeconds).toLocaleString()+' '+rateLabel}</div>
<div>长短信拆分、批量号码及重试会影响实际计费条数</div>
          {channels.some(c=>selectedChannels.includes(c.id)&&!isLocalMock(c,mocks))&&<strong className="text-warn">包含外部目标，请核对地址和费用</strong>}
          {channels.filter(c=>selectedChannels.includes(c.id)&&c.httpCallbackPort).map(c=><p key={c.id} className="break-all">{c.name} · 回调端口 {c.httpCallbackPort}，启动时验证监听</p>)}
        </section>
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
            stages={stages}
            durationSec={durationSec}
          />
        </div>

        <dl className="divide-y divide-line/70 border-y border-line/70 text-xs">
          <div className="flex items-center justify-between py-2.5">
            <dt className="text-ink-2">选中协议通道</dt>
            <dd className="font-semibold text-ink tabular-nums">
              {selectedChannels.length} 个
            </dd>
          </div>
          <div className="flex items-center justify-between py-2.5">
            <dt className="text-ink-2">TCP 长连接总计</dt>
            <dd className="font-semibold text-ink tabular-nums">
              {totalConnections} 条
            </dd>
          </div>
          <div className="flex items-center justify-between py-2.5">
            <dt className="text-ink-2">总并发滑动窗口槽位</dt>
            <dd className="font-semibold text-brand tabular-nums">
              {totalWindowSlots}
            </dd>
          </div>
          <div className="flex items-center justify-between py-2.5">
            <dt className="text-ink-2">限速控制口径</dt>
            <dd className="font-semibold text-ink tabular-nums">
              {rateLimitUnit === 'pdu'
                ? '底层 PDU/s'
                : rateLimitUnit === 'sms'
                  ? '下发条/s'
                  : '逻辑短信/s'}
            </dd>
          </div>
          <div className="flex items-center justify-between py-2.5">
            <dt className="text-ink-2">客户端抓包 / 引擎</dt>
            <dd className="font-semibold text-ink tabular-nums">
              {packetCaptureMode === 'off'
                ? '关闭(高速)'
                : packetCaptureMode === 'sample'
                  ? `1/${packetSampleRate} 抽样`
                  : '全量'}{' '}
              · {loadWorkers === 0 ? '自动多核' : `${loadWorkers} 核`}
            </dd>
          </div>
          <div className="flex items-center justify-between py-2.5">
            <dt className="text-ink-2">参与混压场景</dt>
            <dd className="font-semibold text-ink tabular-nums">
              {customMixedScenarios ? `${customMixedScenarios.length} 类异构` : `${activeScenariosCount} 套`}
            </dd>
          </div>
        </dl>

        {selectedChannels.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-ink-3">目标通道清单</div>
            <div className="flex flex-wrap gap-1.5">
              {selectedChannels.map((cid) => {
                const ch = channels.find((c) => c.id === cid);
                if (!ch) return null;
                return (
                  <span
                    key={cid}
                    className="inline-flex max-w-full items-center gap-1.5 rounded-[5px] border border-line bg-bench px-2 py-0.5 text-[11px] text-ink-2"
                  >
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: PROTOCOL_META[ch.protocol].color }}
                    />
                    <span className="truncate">{ch.name}</span>
                  </span>
                );
              })}
            </div>
          </div>
        )}

        <div className="space-y-2.5 pt-1">
          <button
            type="button"
            disabled={!channels.length || !templates.length}
            title={!channels.length || !templates.length ? '需要加载通道和短信模板后才能选择' : undefined}
            onClick={selectAllScenariosMix}
            className="flex h-9 w-full items-center justify-center gap-1.5 rounded-[6px] border border-line-strong bg-bench px-3 text-xs font-medium text-ink hover:bg-well disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5 text-brand" />
            <span>一键选中全协议全场景混压</span>
          </button>

          <button
            type="button"
            onClick={handleStart}
            disabled={
              submitting ||
              overlappingSelected.length > 0 ||
              selectedChannels.length === 0 ||
              activeScenariosCount === 0
            }
            className="flex h-10 w-full items-center justify-center gap-2 rounded-[6px] bg-brand px-4 text-sm font-semibold text-white hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Play className="h-4 w-4 fill-current" />
            <span>
              {overlappingSelected.length > 0
                ? '所选通道正被压测占用'
                : submitting
                  ? '正在握手建立连接...'
                  : isRunning
                    ? '并行启动新压测任务'
                    : '启动压测'}
            </span>
          </button>

          {error && <button className="w-full text-xs text-danger" onClick={() => setAttempt(i => i + 1)}>有 1 项错误，点击定位</button>}
          {overlappingSelected.length === 0 &&
            (selectedChannels.length === 0 || activeScenariosCount === 0) && (
              <p className="text-center text-xs text-warn">
                {selectedChannels.length === 0
                  ? '请先在步骤 1 勾选至少 1 个目标通道'
                  : '请先在步骤 3 勾选至少 1 套短信场景'}
              </p>
            )}
          {overlappingSelected.length > 0 && (
            <p className="text-center text-xs text-warn">
              取消勾选已占用通道后，可在空闲通道上并行启动第二路压测任务
            </p>
          )}
        </div>
      </aside>
    </div>
  );
}
