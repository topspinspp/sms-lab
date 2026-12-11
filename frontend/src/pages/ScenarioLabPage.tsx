import { useEffect, useState } from 'react';
import type {
  ChannelConfig,
  ConformanceSuiteResult,
  EncodingMode,
  EncodingPreviewResult,
  SingleSendResult,
  SmsTemplate,
  TemplateCategory,
  UdhMode,
} from '@sms-lab/shared';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCheck,
  Code2,
  Edit3,
  Plus,
  Send,
  Settings2,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api/client.ts';
import { ProtocolBadge } from '../components/StatusBadge.tsx';
import { useToast } from '../components/Toast.tsx';

const QUICK_PRESET_IDS = [
  'tpl-long-marketing',
  'tpl-emoji-zwj-boundary',
  'tpl-rare-cjk',
  'tpl-boundary-71',
];

function formatGroupedHex(hex: string, bytesPerGroup: 1 | 2): string {
  const clean = hex.replace(/\s+/g, '');
  const chunkChars = bytesPerGroup * 2;
  const groups: string[] = [];
  for (let i = 0; i < clean.length; i += chunkChars) {
    groups.push(clean.slice(i, i + chunkChars));
  }
  return groups.join(' ');
}

const CATEGORY_TABS: Array<{ id: 'all' | TemplateCategory; label: string }> = [
  { id: 'all', label: '全部场景' },
  { id: 'normal', label: '常规' },
  { id: 'long', label: '长短信' },
  { id: 'emoji', label: 'Emoji' },
  { id: 'rare_cjk', label: '生僻字' },
  { id: 'special', label: '特殊符号' },
  { id: 'boundary', label: '边界长度' },
  { id: 'mixed', label: '混合场景' },
];

export function ScenarioLabPage({
  channels,
  templates,
  onTemplatesChange,
}: {
  channels: ChannelConfig[];
  templates: SmsTemplate[];
  onTemplatesChange?: () => void;
}) {
  const { pushToast } = useToast();
  const [category, setCategory] = useState<'all' | TemplateCategory>('all');
  const [presetsExpanded, setPresetsExpanded] = useState(false);
  const [activePresetId, setActivePresetId] = useState<string | null>(
    templates[0]?.id ?? null
  );
  const [content, setContent] = useState(
    templates[0]?.content ??
      '【SMS-Lab】测试长短信与Emoji 🎉👨‍👩‍👧‍👦🇨🇳 生僻字𠮷𠀀 特殊符€™±≠ 边界校验！'
  );
  const [encodingMode, setEncodingMode] = useState<EncodingMode>('auto');
  const [udhMode, setUdhMode] = useState<UdhMode>('6byte');
  const [normalizeCrlf, setNormalizeCrlf] = useState(false);
  const [channelId, setChannelId] = useState('');
  const [phone, setPhone] = useState('13800138000');

  const [preview, setPreview] = useState<EncodingPreviewResult | null>(null);
  const [sending, setSending] = useState(false);
  const [sendResult, setSendResult] = useState<SingleSendResult | null>(null);
  const [showHex, setShowHex] = useState(true);

  const [tplDrawerOpen, setTplDrawerOpen] = useState(false);
  const [editingTplId, setEditingTplId] = useState<string | null>(null);
  const [tplForm, setTplForm] = useState<Partial<SmsTemplate>>({
    name: '',
    category: 'normal',
    content: '',
    encodingMode: 'auto',
    udhMode: '6byte',
    description: '',
  });
  const [conformanceRunning, setConformanceRunning] = useState(false);
  const [conformanceResult, setConformanceResult] = useState<ConformanceSuiteResult | null>(null);

  useEffect(() => {
    if (!tplDrawerOpen && !conformanceResult) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (conformanceResult) setConformanceResult(null);
      else if (tplDrawerOpen) setTplDrawerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tplDrawerOpen, conformanceResult]);

  useEffect(() => {
    const validCurrent = channels.some((c) => c.id === channelId && c.enabled !== false);
    if (!validCurrent) {
      const firstEnabled = channels.find((c) => c.enabled !== false);
      setChannelId(firstEnabled?.id ?? '');
    }
  }, [channels, channelId]);

  useEffect(() => {
    let cancelled = false;
    const t = setTimeout(() => {
      api
        .previewCodec({ content, encodingMode, udhMode, normalizeCrlf })
        .then((res) => {
          if (!cancelled) setPreview(res);
        })
        .catch(() => {});
    }, 100);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [content, encodingMode, udhMode, normalizeCrlf]);

  const applyPreset = (tpl: SmsTemplate) => {
    const expanded = tpl.content
      .replace(/\{seq\}/g, '10001')
      .replace(/\{rand6\}/g, '682914')
      .replace(/\{phone\}/g, phone || '13800138000')
      .replace(/\{time\}/g, '14:30:00');
    setActivePresetId(tpl.id);
    setContent(expanded);
    setEncodingMode(tpl.encodingMode);
    setUdhMode(tpl.udhMode);
    setSendResult(null);
  };

  const handleSend = async () => {
    if (!channelId) return;
    if (!content.trim()) {
      pushToast('error', '请输入短信正文内容后再发送');
      return;
    }
    setSending(true);
    setSendResult(null);
    try {
      const res = await api.sendSingle({
        channelId,
        phone,
        content,
        encodingMode,
        udhMode,
        normalizeCrlf,
        waitReportMs: 1800,
      });
      setSendResult(res);
      if (res.success) {
        pushToast(
          'success',
          res.exactMatch
            ? `已发送 ${res.segmentResults.length} 片，网关重组 100% 无损一致`
            : `已发送 ${res.segmentResults.length} 片`
        );
      } else {
        pushToast('error', res.error || '部分或全部分片发送失败');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (preview) {
        const selectedCh = channels.find((c) => c.id === channelId);
        setSendResult({
          success: false,
          protocol: selectedCh?.protocol ?? 'cmpp2',
          channelId,
          phone,
          preview,
          segmentResults: [],
          error: msg,
        });
      }
      pushToast('error', msg);
    } finally {
      setSending(false);
    }
  };

  const handleRunConformance = async () => {
    if (!channelId) return;
    setConformanceRunning(true);
    try {
      const res = await api.runConformance({ channelId, phone });
      setConformanceResult(res);
      pushToast(
        res.passedCases === res.totalCases ? 'success' : 'info',
        `全场景验收完成：通过 ${res.passedCases}/${res.totalCases} 项`
      );
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setConformanceRunning(false);
    }
  };

  const handleSaveTemplate = async () => {
    if (!tplForm.name?.trim() || !tplForm.content?.trim()) {
      pushToast('error', '请填写模板名称与短信正文');
      return;
    }
    try {
      if (editingTplId) {
        await api.updateTemplate(editingTplId, tplForm);
        pushToast('success', `已更新模板「${tplForm.name}」`);
      } else {
        await api.createTemplate(tplForm);
        pushToast('success', `已新建模板「${tplForm.name}」`);
      }
      setEditingTplId(null);
      setTplForm({
        name: '',
        category: 'normal',
        content: '',
        encodingMode: 'auto',
        udhMode: '6byte',
        description: '',
      });
      onTemplatesChange?.();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteTemplate = async (id: string, tplName: string) => {
    try {
      await api.deleteTemplate(id);
      if (editingTplId === id) {
        setEditingTplId(null);
      }
      pushToast('info', `已删除模板「${tplName}」`);
      onTemplatesChange?.();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const filteredTemplates =
    category === 'all' ? templates : templates.filter((t) => t.category === category);

  const quickTemplates = QUICK_PRESET_IDS.map((id) =>
    templates.find((t) => t.id === id)
  ).filter((t): t is SmsTemplate => Boolean(t));
  const compactList =
    quickTemplates.length > 0 ? quickTemplates : templates.slice(0, 4);

  return (
    <div className="space-y-5">
      {/* Compact Scenario Preset Strip (expands on demand to show all templates) */}
      <section className="rounded-[12px] border border-line bg-panel px-5 py-3.5 shadow-panel">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <span className="shrink-0 text-xs font-semibold text-ink">常用场景</span>
            <div className="inline-flex flex-wrap divide-x divide-line overflow-hidden rounded-[6px] border border-line bg-bench">
              {compactList.map((tpl) => {
                const isSelected = activePresetId === tpl.id;
                return (
                  <button
                    key={tpl.id}
                    onClick={() => applyPreset(tpl)}
                    title={tpl.description}
                    className={`h-8 px-3 text-xs transition-colors ${
                      isSelected
                        ? 'bg-brand/12 font-semibold text-brand'
                        : 'text-ink-2 hover:bg-panel hover:text-ink'
                    }`}
                  >
                    {tpl.name}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleRunConformance}
              disabled={conformanceRunning || !channelId}
              className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-brand/40 bg-brand/10 px-3 text-xs font-medium text-brand transition-colors hover:bg-brand/15 disabled:opacity-50"
            >
              <ClipboardCheck className="h-3.5 w-3.5" />
              <span>{conformanceRunning ? '验收巡检中...' : '一键全场景合规验收'}</span>
            </button>
            <button
              type="button"
              onClick={() => setTplDrawerOpen(true)}
              className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-line-strong bg-panel px-3 text-xs font-medium text-ink-2 transition-colors hover:bg-bench hover:text-ink"
            >
              <Settings2 className="h-3.5 w-3.5" />
              <span>模板管理</span>
            </button>
            <button
              type="button"
              onClick={() => setPresetsExpanded((v) => !v)}
              className="inline-flex h-8 items-center gap-1 rounded-[6px] border border-line-strong bg-panel px-3 text-xs font-medium text-ink-2 transition-colors hover:bg-bench hover:text-ink"
            >
              <span>
                {presetsExpanded ? '收起场景库' : `展开全部 ${templates.length} 套场景`}
              </span>
              {presetsExpanded ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>

        {presetsExpanded && (
          <div className="mt-3 space-y-2.5 border-t border-line pt-3">
            <div className="flex flex-wrap gap-1 rounded-[6px] border border-line bg-well p-0.5 text-xs w-fit">
              {CATEGORY_TABS.map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setCategory(tab.id)}
                  className={`rounded-[4px] px-2.5 py-1 font-medium transition-colors ${
                    category === tab.id
                      ? 'bg-ink text-panel'
                      : 'text-ink-2 hover:text-ink'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {filteredTemplates.map((tpl) => {
                const isSelected = activePresetId === tpl.id;
                return (
                  <button
                    key={tpl.id}
                    onClick={() => applyPreset(tpl)}
                    title={tpl.description}
                    className={`h-8 rounded-[5px] border px-2.5 text-xs transition-colors ${
                      isSelected
                        ? 'border-brand bg-brand/10 font-medium text-brand'
                        : 'border-line bg-bench text-ink hover:border-brand hover:bg-panel hover:text-brand'
                    }`}
                  >
                    {tpl.name}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* Dual Workbench */}
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[480px_minmax(0,1fr)]">
        {/* Left Bench */}
        <div className="space-y-4">
          <section className="rounded-[12px] border border-line bg-panel p-5 shadow-panel space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-ink">短信正文与编码策略</h2>
              {preview && (
                <div className="flex items-center gap-3 text-xs text-ink-2 tabular-nums">
                  <span>{preview.totalGraphemes} 字素</span>
                  <span>{preview.totalCodePoints} 码点</span>
                  <span className="font-semibold text-ink">{preview.totalBytes} B</span>
                  <span className="rounded-[5px] bg-brand/10 px-2 py-0.5 font-semibold text-brand">
                    计费 {preview.billingUnits} 条
                  </span>
                </div>
              )}
            </div>

            <textarea
              rows={4}
              value={content}
              onChange={(e) => {
                setActivePresetId(null);
                setContent(e.target.value);
              }}
              placeholder="输入长短信、复合 Emoji、生僻字或特殊符号进行拆分与协议实发校验..."
              className="w-full rounded-[8px] border border-line-strong bg-bench p-3 text-sm leading-relaxed text-ink focus:border-brand focus:bg-panel focus:outline-none"
            />

            {/* Segmented Encoding Control */}
            <div className="space-y-3">
              <div>
                <div className="mb-1.5 text-xs font-medium text-ink-2">
                  字符编码 (Msg_Fmt)
                </div>
                <div className="grid grid-cols-5 rounded-[6px] border border-line bg-well p-0.5 text-xs">
                  {(
                    [
                      { id: 'auto', label: 'Auto' },
                      { id: 'ucs2', label: 'UCS-2' },
                      { id: 'gb18030', label: 'GB18030' },
                      { id: 'gbk', label: 'GBK' },
                      { id: 'ascii', label: 'ASCII' },
                    ] as const
                  ).map((enc) => (
                    <button
                      key={enc.id}
                      type="button"
                      onClick={() => setEncodingMode(enc.id)}
                      className={`rounded-[4px] py-1.5 font-medium transition-colors ${
                        encodingMode === enc.id
                          ? 'bg-panel text-ink shadow-xs'
                          : 'text-ink-2 hover:text-ink'
                      }`}
                    >
                      {enc.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <div className="mb-1.5 text-xs font-medium text-ink-2">
                    长短信 UDH 头
                  </div>
                  <div className="grid grid-cols-2 rounded-[6px] border border-line bg-well p-0.5 text-xs">
                    {(
                      [
                        { id: '6byte', label: '6字节 (134B)' },
                        { id: '7byte', label: '7字节 (132B)' },
                      ] as const
                    ).map((u) => (
                      <button
                        key={u.id}
                        type="button"
                        onClick={() => setUdhMode(u.id)}
                        className={`rounded-[4px] py-1.5 font-medium transition-colors ${
                          udhMode === u.id
                            ? 'bg-panel text-ink shadow-xs'
                            : 'text-ink-2 hover:text-ink'
                        }`}
                      >
                        {u.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 text-xs font-medium text-ink-2">
                    换行符处理
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 rounded-[6px] border border-line bg-bench px-3 py-2 text-xs text-ink-2 hover:border-line-strong">
                    <input
                      type="checkbox"
                      checked={normalizeCrlf}
                      onChange={(e) => setNormalizeCrlf(e.target.checked)}
                      className="accent-brand"
                    />
                    <span>将 \r\n 标准化为 \n</span>
                  </label>
                </div>
              </div>
            </div>

            {preview && preview.warnings.length > 0 && (
              <div className="space-y-1.5">
                {preview.warnings.map((w, idx) => (
                  <div
                    key={idx}
                    className="flex items-start gap-2 rounded-[6px] border border-warn/35 bg-warn/10 px-3 py-2 text-xs text-warn"
                  >
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            )}

            <div className="space-y-3 border-t border-line pt-4">
              <h3 className="text-xs font-semibold text-ink">链路实发与重组核验</h3>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1.4fr_1fr]">
                <div>
                  <label className="mb-1 block text-xs text-ink-2">发送通道</label>
                  <select
                    value={channelId}
                    onChange={(e) => setChannelId(e.target.value)}
                    className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 text-[13px] text-ink"
                  >
                    {channels.map((ch) => (
                      <option
                        key={ch.id}
                        value={ch.id}
                        disabled={ch.enabled === false}
                      >
                        [{ch.protocol.toUpperCase()}] {ch.name}
                        {ch.enabled === false ? ' (已停用)' : ''}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs text-ink-2">目标手机号</label>
                  <input
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-[13px] text-ink tabular-nums"
                  />
                </div>
              </div>
              <button
                onClick={handleSend}
                disabled={sending || !channelId}
                className="flex h-10 w-full items-center justify-center gap-2 rounded-[6px] bg-brand px-4 text-sm font-semibold text-white transition-colors hover:bg-brand-hover disabled:opacity-50"
              >
                <Send className="h-4 w-4" />
                <span>{sending ? '正在发送并等待回执...' : '发送并核验'}</span>
              </button>
            </div>
          </section>
        </div>

        {/* Right Bench: 140-Byte Scale PDU Segment Ruler & Reassembly Result */}
        <div className="min-w-0 space-y-4">
          <section className="overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold text-ink">
                  140 字节 PDU 分片刻度尺
                </h2>
                <p className="text-xs text-ink-3">
                  琥珀色为 UDH 长短信头，钴蓝色为正文编码载荷，确保字素簇与代理对不被拆裂
                </p>
              </div>
              <div className="flex items-center gap-2">
                {preview && (
                  <span className="rounded-[5px] bg-bench px-2.5 py-1 text-xs font-medium text-ink tabular-nums">
                    MsgFmt={preview.msgFmt} · {preview.totalSegments} 片
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setShowHex((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded-[5px] border px-2.5 py-1 text-xs font-medium transition-colors ${
                    showHex
                      ? 'border-brand/40 bg-brand/10 text-brand'
                      : 'border-line-strong bg-panel text-ink-2 hover:bg-bench'
                  }`}
                >
                  <Code2 className="h-3.5 w-3.5" />
                  <span>Hex 监视</span>
                </button>
              </div>
            </div>

            {preview && (
              <div className="grid grid-cols-2 gap-px border-b border-line bg-line text-xs sm:grid-cols-4">
                <div className="bg-bench/70 px-3.5 py-2.5">
                  <div className="text-xs text-ink-3">实际编码</div>
                  <div className="mt-0.5 font-semibold text-ink tabular-nums">
                    {preview.resolvedEncoding.toUpperCase()} (Fmt={preview.msgFmt})
                  </div>
                </div>
                <div className="bg-bench/70 px-3.5 py-2.5">
                  <div className="text-xs text-ink-3">拆分判定</div>
                  <div className="mt-0.5 font-semibold text-ink tabular-nums">
                    {preview.isLongSms ? `长短信 (${preview.totalSegments} 片)` : '单条直发'}
                  </div>
                </div>
                <div className="bg-bench/70 px-3.5 py-2.5">
                  <div className="text-xs text-ink-3">单片正文上限</div>
                  <div className="mt-0.5 font-semibold text-ink tabular-nums">
                    {preview.isLongSms
                      ? preview.udhMode === '7byte'
                        ? preview.resolvedEncoding === 'ucs2'
                          ? '132 B (偶数对齐)'
                          : '133 B'
                        : '134 B'
                      : '140 B'}
                  </div>
                </div>
                <div className="bg-bench/70 px-3.5 py-2.5">
                  <div className="text-xs text-ink-3">编解码往返校验</div>
                  <div
                    className={`mt-0.5 font-semibold ${
                      preview.losslessMatch ? 'text-ok' : 'text-warn'
                    }`}
                  >
                    {preview.losslessMatch
                      ? `100% 无损匹配 (计费 ${preview.billingUnits} 条)`
                      : `丢字 ${preview.unmappableChars.length} 处`}
                  </div>
                </div>
              </div>
            )}

            <div className="space-y-3 p-4">
              {(preview?.segments ?? []).map((seg) => {
                const udhPct = (seg.udhBytes / 140) * 100;
                const bodyPct = (seg.payloadBytes / 140) * 100;
                return (
                  <div
                    key={seg.index}
                    className="rounded-[6px] border-l-2 border-l-brand bg-bench/70 p-3.5 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-brand tabular-nums">
                          分片 {seg.index}/{seg.total}
                        </span>
                        <span className="text-ink-2 tabular-nums">
                          {seg.graphemeCount} 字素
                        </span>
                        {seg.hasEmoji && (
                          <span className="rounded-[4px] bg-warn/12 px-1.5 py-0.5 text-xs font-medium text-warn">
                            含 Emoji
                          </span>
                        )}
                        {seg.hasSurrogate && (
                          <span className="rounded-[4px] bg-brand/12 px-1.5 py-0.5 text-xs font-medium text-brand">
                            4B 代理对
                          </span>
                        )}
                      </div>

                      <div className="text-ink-2 tabular-nums">
                        {seg.udhBytes > 0 && (
                          <span className="text-warn">UDH {seg.udhBytes}B + </span>
                        )}
                        <span>正文 {seg.payloadBytes}B = </span>
                        <strong className="text-ink">{seg.totalBytes} / 140 B</strong>
                      </div>
                    </div>

                    {/* Proportional 0..140B Segmented Ruler */}
                    <div>
                      <div className="flex h-2 w-full overflow-hidden rounded-full bg-well">
                        {seg.udhBytes > 0 && (
                          <div
                            className="h-full bg-warn"
                            style={{ width: `${udhPct}%` }}
                            title={`UDH ${seg.udhBytes}B`}
                          />
                        )}
                        <div
                          className="h-full bg-brand"
                          style={{ width: `${bodyPct}%` }}
                          title={`正文载荷 ${seg.payloadBytes}B`}
                        />
                      </div>
                      <div className="mt-1 flex justify-between text-[11px] text-ink-3 tabular-nums">
                        <span>0B</span>
                        <span>70B</span>
                        <span>140B 上限</span>
                      </div>
                    </div>

                    <div className="rounded-[5px] bg-panel px-3 py-2 text-sm whitespace-pre-wrap break-all text-ink">
                      {seg.text}
                    </div>

                    {showHex && (
                      <div className="scope-surface rounded-[5px] border border-scope-line bg-scope-canvas p-2.5 font-mono text-xs leading-relaxed">
                        {seg.udhHex && (
                          <div className="text-scope-warn">
                            <span className="text-scope-ink-3">UDH  </span>
                            {formatGroupedHex(seg.udhHex, 1)}
                          </div>
                        )}
                        <div className="break-all text-scope-ok">
                          <span className="text-scope-ink-3">BODY </span>
                          {formatGroupedHex(
                            seg.bodyHex,
                            preview?.resolvedEncoding === 'ucs2' ? 2 : 1
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {/* Send & Reassembly Result (right column output stream to keep columns balanced) */}
          {sendResult && (
            <section className="rounded-[10px] border border-line bg-panel p-4 shadow-panel space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ProtocolBadge protocol={sendResult.protocol} />
                  <span
                    className={`text-sm font-semibold ${
                      sendResult.success ? 'text-ok' : 'text-danger'
                    }`}
                  >
                    {sendResult.success ? '实发与回执核验完成' : '发送失败'}
                  </span>
                </div>
                {sendResult.exactMatch !== undefined && (
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-[5px] px-2.5 py-1 text-xs font-medium ${
                      sendResult.exactMatch
                        ? 'bg-ok/12 text-ok'
                        : 'bg-danger/12 text-danger'
                    }`}
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>
                      {sendResult.exactMatch ? '网关重组 100% 无损一致' : '重组内容存在差异'}
                    </span>
                  </span>
                )}
              </div>

              {sendResult.error && (
                <div className="rounded-[5px] border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
                  {sendResult.error}
                </div>
              )}

              <div className="divide-y divide-line/70 border-y border-line/70">
                {sendResult.segmentResults.map((seg) => (
                  <div
                    key={seg.index}
                    className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs tabular-nums"
                  >
                    <span className="font-semibold text-brand">
                      分片 {seg.index}/{seg.total}
                    </span>
                    <span className="max-w-[180px] truncate font-mono text-ink-2" title={seg.msgId}>
                      {seg.msgId}
                    </span>
                    <span className={seg.resultCode === 0 ? 'font-medium text-ok' : 'font-medium text-danger'}>
                      Resp={seg.resultCode} ({seg.latencyMs}ms)
                    </span>
                    <span className="text-ink-2">
                      {seg.reportStatus
                        ? `${seg.reportStatus} (${seg.reportLatencyMs}ms)`
                        : '待回执'}
                    </span>
                  </div>
                ))}
              </div>

              {sendResult.mockInboxItem && (
                <div className="rounded-[6px] bg-bench/75 p-3 text-xs">
                  <div className="mb-1 text-ink-3">运营商挡板重组后正文</div>
                  <div className="whitespace-pre-wrap break-all text-ink">
                    {sendResult.mockInboxItem.text}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      </div>

      {/* Conformance Result Modal */}
      {conformanceResult && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          onClick={(e) => {
            if (e.target === e.currentTarget) setConformanceResult(null);
          }}
        >
          <div className="flex max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-[12px] border border-line bg-panel shadow-2xl">
            <div className="flex items-center justify-between border-b border-line px-5 py-4">
              <div className="flex items-center gap-3">
                <ProtocolBadge protocol={conformanceResult.protocol} />
                <div>
                  <h2 className="text-base font-semibold text-ink">
                    全场景协议合规性自动化验收报告
                  </h2>
                  <p className="text-xs text-ink-3">
                    通道：{conformanceResult.channelName} · 被叫 {conformanceResult.phone} · 耗时{' '}
                    {conformanceResult.durationMs}ms · 通过 {conformanceResult.passedCases}/
                    {conformanceResult.totalCases} 项
                  </p>
                </div>
              </div>
              <button
                onClick={() => setConformanceResult(null)}
                className="rounded-[5px] p-1 text-ink-3 hover:bg-well hover:text-ink"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 border-b border-line bg-bench text-ink-2">
                  <tr>
                    <th className="py-2.5 pl-4 pr-2 font-medium">场景模板</th>
                    <th className="px-2 py-2.5 font-medium">编码 / UDH</th>
                    <th className="px-2 py-2.5 font-medium">分片 / 计费</th>
                    <th className="px-2 py-2.5 font-medium">响应延迟</th>
                    <th className="px-2 py-2.5 font-medium">回执</th>
                    <th className="px-2 py-2.5 font-medium">重组一致</th>
                    <th className="py-2.5 pl-2 pr-4 text-right font-medium">结论</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {conformanceResult.cases.map((c) => (
                    <tr key={c.templateId} className="hover:bg-hover">
                      <td className="py-2.5 pl-4 pr-2">
                        <div className="font-medium text-ink">{c.templateName}</div>
                        {c.error && <div className="text-[11px] text-danger">{c.error}</div>}
                      </td>
                      <td className="px-2 py-2.5 font-mono text-ink-2">
                        {c.encodingMode.toUpperCase()} / {c.udhMode}
                      </td>
                      <td className="px-2 py-2.5 font-mono tabular-nums text-ink-2">
                        {c.totalSegments} 片 / {c.billingUnits} 条
                      </td>
                      <td className="px-2 py-2.5 font-mono tabular-nums text-ink-2">
                        {c.submitLatencyMs}ms
                      </td>
                      <td className="px-2 py-2.5 font-mono text-ink-2">
                        {c.reportStatus ?? '-'}
                      </td>
                      <td className="px-2 py-2.5">
                        {c.exactMatch === undefined ? (
                          <span className="text-ink-3">未比对</span>
                        ) : c.exactMatch ? (
                          <span className="text-ok">100% 一致</span>
                        ) : (
                          <span className="text-danger">存在差异</span>
                        )}
                      </td>
                      <td className="py-2.5 pl-2 pr-4 text-right">
                        <span
                          className={`rounded-[4px] px-2 py-0.5 font-mono text-[11px] font-semibold ${
                            c.passed
                              ? 'bg-ok/12 text-ok'
                              : 'bg-danger/12 text-danger'
                          }`}
                        >
                          {c.passed ? 'PASS' : 'FAIL'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Template CRUD Drawer */}
      {tplDrawerOpen && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/45 backdrop-blur-[1px]"
          onClick={(e) => {
            if (e.target === e.currentTarget) setTplDrawerOpen(false);
          }}
        >
          <div className="flex h-full w-full max-w-xl flex-col border-l border-line bg-panel shadow-2xl">
            <div className="flex items-center justify-between border-b border-line px-5 py-4">
              <h2 className="text-base font-semibold text-ink">短信场景模板管理</h2>
              <button
                onClick={() => setTplDrawerOpen(false)}
                className="rounded-[5px] p-1 text-ink-3 hover:bg-well hover:text-ink"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
              <div className="space-y-3 rounded-[8px] border border-line bg-bench p-4">
                <div className="font-semibold text-ink">
                  {editingTplId ? '编辑场景模板' : '新建自定义模板'}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-ink-2">模板名称</label>
                    <input
                      value={tplForm.name ?? ''}
                      onChange={(e) => setTplForm((p) => ({ ...p, name: e.target.value }))}
                      placeholder="例如：生产验证码双签名"
                      className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 text-ink"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-ink-2">分类</label>
                    <select
                      value={tplForm.category ?? 'normal'}
                      onChange={(e) =>
                        setTplForm((p) => ({
                          ...p,
                          category: e.target.value as TemplateCategory,
                        }))
                      }
                      className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2 text-ink"
                    >
                      <option value="normal">常规</option>
                      <option value="long">长短信</option>
                      <option value="emoji">Emoji</option>
                      <option value="rare_cjk">生僻字</option>
                      <option value="special">特殊符号</option>
                      <option value="boundary">边界长度</option>
                      <option value="mixed">综合混合</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-ink-2">编码策略</label>
                    <select
                      value={tplForm.encodingMode ?? 'auto'}
                      onChange={(e) =>
                        setTplForm((p) => ({
                          ...p,
                          encodingMode: e.target.value as EncodingMode,
                        }))
                      }
                      className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2 text-ink"
                    >
                      <option value="auto">Auto</option>
                      <option value="ucs2">UCS-2</option>
                      <option value="gb18030">GB18030</option>
                      <option value="gbk">GBK</option>
                      <option value="ascii">ASCII</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-ink-2">UDH 头模式</label>
                    <select
                      value={tplForm.udhMode ?? '6byte'}
                      onChange={(e) =>
                        setTplForm((p) => ({
                          ...p,
                          udhMode: e.target.value as UdhMode,
                        }))
                      }
                      className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2 text-ink"
                    >
                      <option value="6byte">6 字节</option>
                      <option value="7byte">7 字节</option>
                    </select>
                  </div>
                </div>
                <div>
                  <label className="mb-1 block text-ink-2">
                    短信正文（支持变量 {'{seq}'} / {'{rand6}'} / {'{phone}'} / {'{time}'}）
                  </label>
                  <textarea
                    rows={3}
                    value={tplForm.content ?? ''}
                    onChange={(e) => setTplForm((p) => ({ ...p, content: e.target.value }))}
                    className="w-full rounded-[5px] border border-line-strong bg-panel p-2.5 text-ink"
                  />
                </div>
                <div className="flex justify-end gap-2">
                  {editingTplId && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingTplId(null);
                        setTplForm({
                          name: '',
                          category: 'normal',
                          content: '',
                          encodingMode: 'auto',
                          udhMode: '6byte',
                          description: '',
                        });
                      }}
                      className="rounded-[5px] border border-line-strong bg-panel px-3 py-1.5 text-ink-2"
                    >
                      取消编辑
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleSaveTemplate}
                    className="inline-flex items-center gap-1 rounded-[5px] bg-brand px-3.5 py-1.5 font-semibold text-white hover:bg-brand-hover"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{editingTplId ? '保存修改' : '新增模板'}</span>
                  </button>
                </div>
              </div>

              <div className="divide-y divide-line rounded-[8px] border border-line">
                {templates.map((t) => (
                  <div
                    key={t.id}
                    className="flex items-start justify-between gap-3 px-3.5 py-2.5 hover:bg-hover"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-ink">{t.name}</span>
                        <span className="rounded bg-well px-1.5 py-0.5 font-mono text-[10px] text-ink-2">
                          {t.category} · {t.encodingMode}
                        </span>
                        {t.isBuiltin && (
                          <span className="rounded border border-line px-1.5 py-0.5 text-[10px] text-ink-3">
                            内置
                          </span>
                        )}
                      </div>
                      <p className="mt-1 line-clamp-2 text-[11px] text-ink-3">{t.content}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingTplId(t.id);
                          setTplForm({ ...t });
                        }}
                        title="编辑模板"
                        className="rounded-[4px] p-1.5 text-ink-2 hover:bg-well hover:text-ink"
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                      </button>
                      {!t.isBuiltin && (
                        <button
                          type="button"
                          onClick={() => handleDeleteTemplate(t.id, t.name)}
                          title="删除模板"
                          className="rounded-[4px] p-1.5 text-ink-2 hover:bg-danger/10 hover:text-danger"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
