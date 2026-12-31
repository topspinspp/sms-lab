import { dispatchTarget, isLocalMock, splitSmsContent, type MockGatewayConfig } from '@sms-lab/shared';
import { isPhoneNumber } from '@sms-lab/shared';
import { useConfirmAction } from '../components/ConfirmAction.tsx';
import { useDraftState } from '../components/WorkspaceDrafts.tsx';
import { useEffect, useRef, useState } from 'react';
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
import { CloseEditDialog, EditDialog } from '../components/EditDialog.tsx';
import { ProtocolBadge } from '../components/StatusBadge.tsx';
import { useToast } from '../components/Toast.tsx';

const EMPTY_TEMPLATE: Partial<SmsTemplate> = {
  name: '', category: 'normal', content: '', encodingMode: 'auto', udhMode: '6byte', description: '',
};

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

function expandTemplate(tpl: SmsTemplate, phone: string) {
  return tpl.content.replaceAll('{seq}', '10001').replaceAll('{rand6}', '682914')
    .replaceAll('{phone}', phone || '13800138000').replaceAll('{time}', '14:30:00');
}

function deliveryState(result: SingleSendResult) {
  const rows = result.segmentResults;
  const delivered = rows.filter(r => r.resultCode === 0 && r.reportStatus === 'DELIVRD').length;
  if (!result.success || rows.some(r => r.resultCode !== 0 || (r.reportStatus && r.reportStatus !== 'DELIVRD'))) {
    return { tone: 'error', label: delivered ? '部分送达' : result.success ? '回执未送达' : '发送失败' } as const;
  }
  if (!rows.length || delivered < rows.length) return { tone: 'info', label: '已提交，待回执' } as const;
  if (result.exactMatch === false) return { tone: 'error', label: '已送达，重组内容存在差异' } as const;
  return { tone: 'success', label: '实发与回执核验完成' } as const;
}

export function ScenarioLabPage({
  channels,lookup,
  mocks,
  templates,
  onTemplatesChange,
}: {
  channels: ChannelConfig[];lookup:(tab:'packets'|'receipts',channel:string,message:string)=>void;
  mocks: MockGatewayConfig[];
  templates: SmsTemplate[];
  onTemplatesChange?: () => void;
}) {
  const { pushToast } = useToast();
  const confirm = useConfirmAction();
  const [category, setCategory] = useState<'all' | TemplateCategory>('all');
  const [presetsExpanded, setPresetsExpanded] = useState(false);
  const [activePresetId, setActivePresetId] = useDraftState<string | null>('lab.preset', null);
  const [draftContent, setContent] = useDraftState<string | null>('lab.content', null);
  const content = draftContent ?? '';
  const [encodingMode, setEncodingMode] = useDraftState<EncodingMode>('lab.encoding', 'auto');
  const [udhMode, setUdhMode] = useDraftState<UdhMode>('lab.udh', '6byte');
  const [normalizeCrlf, setNormalizeCrlf] = useDraftState('lab.normalize', false);
  const [channelId, setChannelId] = useDraftState('lab.destination', '');
  const channel = channels.find((c) => c.id === channelId && c.enabled !== false);
  const [phone, setPhone] = useDraftState('lab.phone', '13800138000');
  const editor = useRef<HTMLTextAreaElement>(null);
  const [undo, setUndo] = useState<{
    content: string; encodingMode: EncodingMode; udhMode: UdhMode;
    activePresetId: string | null; start: number; end: number;
  } | null>(null);
  const currentTemplate = templates.find(t => t.id === activePresetId);
  const signature = JSON.stringify([channelId, channel?.updatedAt, phone.trim(), content, encodingMode, udhMode, normalizeCrlf]);
  const [lastSend, setLastSend] = useState<{ signature: string; description: string }>();

  const [preview, setPreview] = useState<EncodingPreviewResult | null>(null);
  const [sending, setSending] = useState(false);
  const [sendResult, setSendResult] = useState<SingleSendResult | null>(null);
  const delivery = sendResult && deliveryState(sendResult);
  const outdated = lastSend?.signature !== signature;
  const [showHex, setShowHex] = useState(true);

  const [savingTemplate, setSavingTemplate] = useState(false);
  const [tplDrawerOpen, setTplDrawerOpen] = useState(false);
  const [initialTemplate, setInitialTemplate] = useState(EMPTY_TEMPLATE);
  const [tplForm, setTplForm] = useState(EMPTY_TEMPLATE);
  const editingTplId = initialTemplate.id;
  const templateDirty = (Object.keys(tplForm) as Array<keyof SmsTemplate>)
    .some((key) => tplForm[key] !== initialTemplate[key]);

  const selectTemplate = (next = EMPTY_TEMPLATE) => {
    if (next.id && next.id === editingTplId) return;
    if (templateDirty && !window.confirm('当前模板有未保存的修改，确定放弃这些修改吗？')) return;
    setInitialTemplate(next);
    setTplForm(next);
  };

  const [conformanceRunning, setConformanceRunning] = useState(false);
  const [conformanceResult, setConformanceResult] = useState<ConformanceSuiteResult | null>(null);

  useEffect(() => {
    if (!conformanceResult) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && !e.defaultPrevented) setConformanceResult(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [conformanceResult]);

  useEffect(() => {
    const validCurrent = channels.some((c) => c.id === channelId && c.enabled !== false);
    if (!validCurrent) {
      const firstEnabled = channels.find((c) => isLocalMock(c, mocks));
      setChannelId(firstEnabled?.id ?? '');
    }
  }, [channels, channelId, mocks]);

  useEffect(() => {
    let cancelled = false;
    const t = setTimeout(() => {
      api
        .previewCodec({ content, encodingMode, udhMode, normalizeCrlf })
        .then((res) => {
          if (!cancelled) setPreview(res);
        })
        .catch(() => {
          if (!cancelled) {
            setPreview(null);
            pushToast('error', '编码预览失败，请检查正文或稍后重试');
          }
        });
    }, 100);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [content, encodingMode, udhMode, normalizeCrlf]);

  // Template loading may finish after the first keystroke. An intentionally blank draft is valid.
  useEffect(() => {
    const first = templates[0];
    if (draftContent !== null || !first) return;
    setContent(expandTemplate(first, phone));
    setActivePresetId(first.id);
    setEncodingMode(first.encodingMode);
    setUdhMode(first.udhMode);
  }, [draftContent, templates, phone]);

  const applyPreset = (tpl: SmsTemplate, literal = false) => {
    setUndo({ content, encodingMode, udhMode, activePresetId,
      start: editor.current?.selectionStart ?? 0, end: editor.current?.selectionEnd ?? 0 });
    setActivePresetId(tpl.id);
    setContent(literal ? tpl.content : expandTemplate(tpl, phone));
    setEncodingMode(tpl.encodingMode);
    setUdhMode(tpl.udhMode);
  };

  function restoreEditor() {
    if (!undo) return;
    setContent(undo.content);
    setActivePresetId(undo.activePresetId);
    setEncodingMode(undo.encodingMode);
    setUdhMode(undo.udhMode);
    setUndo(null);
    requestAnimationFrame(() => {
      editor.current?.focus();
      editor.current?.setSelectionRange(undo.start, undo.end);
    });
  }

  const validateDestination = () => {
    if (!channels.some((c) => c.id === channelId && c.enabled !== false)) {
      pushToast('error', '请先选择已启用的通道');
      return false;
    }
    if (!isPhoneNumber(phone.trim())) {
      pushToast('error', '目标手机号只能包含数字和开头可选的 +，长度为 3 到 20 位');
      return false;
    }
    return true;
  };

  const reviewSend = (suite: boolean) => {
    if (!validateDestination() || !channel || sending || conformanceRunning) return;
    if (!suite && (!content.trim() || content.length > 16000)) {
      pushToast('error', '请填写短信正文，最多 16000 个字符');
      return;
    }
    const target = dispatchTarget(channel, mocks);
    const run = suite ? handleRunConformance : handleSend;
    if (target.local) {
      void run();
      return;
    }
    const count = suite ? templates.reduce((total, t) => total + splitSmsContent(t.content, t).preview.totalSegments, 0)
      : splitSmsContent(content, { encodingMode, udhMode, normalizeCrlf }).preview.totalSegments;
    confirm({
      title: suite ? '确认外部通道全场景验收' : '确认外部通道发送',
      detail: channel.name + '（' + channel.host + ':' + channel.port + '）\n接收号码 ' + phone.trim() +
        (phone.trim() === '13800138000' ? '（示例号码，请核实）' : '') + '\n' +
        (suite ? '将逐条发送全部 ' + templates.length + ' 套模板原文' : '正文预览：' + content.slice(0, 100)) +
        '，预计 ' + count + ' 个分片。可能产生实际费用。',
      accept: suite ? '确认验收' : '确认发送',
      run,
    });
  };

  const handleSend = async () => {
    if (!channel) return;
    setLastSend({ signature, description: [new Date().toLocaleTimeString(), channel.name,
      '尾号 ' + phone.trim().slice(-4), content.length + ' 字符', encodingMode, udhMode].join(' · ') });
    setSending(true);
    setSendResult(null);
    try {
      const res = await api.sendSingle({
        expectedTargets: [dispatchTarget(channel, mocks)],
        channelId,
        phone: phone.trim(),
        content,
        encodingMode,
        udhMode,
        normalizeCrlf,
        waitReportMs: 1800,
      });
      setSendResult(res);
      const state = deliveryState(res);
      pushToast(state.tone, res.error || state.label + ' · ' + res.segmentResults.length + ' 片');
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
    if (!channel) return;
    setConformanceRunning(true);
    try {
      const res = await api.runConformance({ channelId, phone: phone.trim(), expectedTargets: [dispatchTarget(channel, mocks)] });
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
    if (tplForm.content.length > 16000) {
      pushToast('error', '模板正文不能超过 16000 个字符');
      return;
    }
    if (savingTemplate) return;
    setSavingTemplate(true);
    try {
      if (editingTplId) {
        await api.updateTemplate(editingTplId, tplForm);
        pushToast('success', `已更新模板「${tplForm.name}」`);
      } else {
        await api.createTemplate(tplForm);
        pushToast('success', `已新建模板「${tplForm.name}」`);
      }
      setInitialTemplate(EMPTY_TEMPLATE);
      setTplForm(EMPTY_TEMPLATE);
      onTemplatesChange?.();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingTemplate(false);
    }
  };

  const handleDeleteTemplate = async (id: string, tplName: string) => {
    try {
      await api.deleteTemplate(id);
      if (editingTplId === id) {
        // Preserve unsaved edits as a new template, without reusing a deleted ID.
        setInitialTemplate(EMPTY_TEMPLATE);
        setTplForm(templateDirty ? { ...tplForm, id: undefined } : EMPTY_TEMPLATE);
      }
      pushToast('info', `已删除模板「${tplName}」`);
      onTemplatesChange?.();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const [templateSearch, setTemplateSearch] = useState('');
  const filteredTemplates = templates.filter(t =>
    (category === 'all' || t.category === category) &&
    [t.name, t.description].join(' ').toLowerCase().includes(templateSearch.trim().toLowerCase())
  );

  const quickTemplates = QUICK_PRESET_IDS.map((id) =>
    templates.find((t) => t.id === id)
  ).filter((t): t is SmsTemplate => Boolean(t));
  const compactList =
    quickTemplates.length > 0 ? quickTemplates : templates.slice(0, 4);

  return (
    <div className="lab-grid">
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

          <div className="flex min-w-0 flex-wrap items-center gap-2">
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
              aria-expanded={presetsExpanded}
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
            <div className="flex flex-wrap items-center justify-between gap-2">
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
            <input type="search" aria-label="搜索场景模板" className="work-input w-full sm:w-64" placeholder="搜索场景名称或说明"
              value={templateSearch} onChange={e => setTemplateSearch(e.target.value)} />
            </div>
            <div className="flex max-h-52 flex-wrap gap-1.5 overflow-y-auto">
              {!filteredTemplates.length && <p className="py-2 text-xs text-ink-2">没有匹配的场景
                <button className="ml-2 text-brand" onClick={() => { setCategory('all'); setTemplateSearch(''); }}>显示全部场景</button>
              </p>}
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
<div className="lab-editor">
        {/* Left Bench */}
        <div className="space-y-4">
          <section className="rounded-[12px] border border-line bg-panel p-5 shadow-panel space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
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

            {(undo || currentTemplate) && (
              <div className="flex flex-wrap gap-x-4 text-xs text-brand">
                {undo && <button className="py-1" onClick={restoreEditor}>撤销替换</button>}
                {currentTemplate && currentTemplate.content !== content && (
                  <button className="py-1" onClick={() => applyPreset(currentTemplate, true)}>使用模板原文（保留变量）</button>
                )}
              </div>
            )}
            <textarea
              aria-label="短信正文"
              ref={editor}
              rows={4}
              value={content}
              onChange={(e) => {
                setActivePresetId(null);
                setUndo(null);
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
                      aria-pressed={encodingMode === enc.id} onClick={() => setEncodingMode(enc.id)}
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
                        aria-pressed={udhMode === u.id} onClick={() => setUdhMode(u.id)}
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
                  <label htmlFor="lab-channelId" className="mb-1 block text-xs text-ink-2">发送通道</label>
                  <select
                    id="lab-channelId"
                    value={channelId}
                    onChange={(e) => setChannelId(e.target.value)}
                    className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 text-[13px] text-ink"
                  >
                    <option value="" disabled>请选择发送通道</option>
                    {channels.map((ch) => (
                      <option
                        key={ch.id}
                        value={ch.id}
                        disabled={ch.enabled === false}
                      >
                        [{ch.protocol.toUpperCase()}] {ch.name}
                        {ch.enabled === false ? ' (已停用)' : !isLocalMock(ch, mocks) ? ' (外部)' : ''}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="lab-phone" className="mb-1 block text-xs text-ink-2">目标手机号</label>
                  <input
                    id="lab-phone"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-[13px] text-ink tabular-nums"
                  />
                </div>
              </div>
              {channel && !isLocalMock(channel, mocks) && (
                <p className="break-all text-xs text-warn">外部目标 · {channel.host}:{channel.port}，发送前请核对收件号码。</p>
              )}
              <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => reviewSend(true)}
                disabled={conformanceRunning || sending || !channel || !templates.length}
                className="inline-flex h-10 grow items-center justify-center gap-1.5 rounded-md border border-brand/40 px-3 text-xs font-medium text-brand disabled:opacity-50"
              >
                <ClipboardCheck className="h-3.5 w-3.5" />
                <span>{conformanceRunning ? '验收巡检中...' : '一键全场景合规验收'}</span>
              </button>
              <button
                onClick={() => reviewSend(false)}
                disabled={sending || conformanceRunning || !channel}
                className="flex h-10 grow items-center justify-center gap-2 rounded-[6px] bg-brand px-4 text-sm font-semibold text-white transition-colors hover:bg-brand-hover disabled:opacity-50"
              >
                <Send className="h-4 w-4" />
                <span>{sending ? '正在发送并等待回执...' : '发送并核验'}</span>
              </button>
              </div>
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
          {sendResult && delivery && (
            <section className="rounded-[10px] border border-line bg-panel p-4 shadow-panel space-y-3">
              <div className="text-xs text-ink-2 break-all">
                {outdated && <strong className="block text-warn">上次发送结果 · 当前内容或目标已变更</strong>}
                {lastSend?.description}
              </div>
<h3 className="font-semibold text-sm">分片时间线 · 提交应答 → 状态报告</h3>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ProtocolBadge protocol={sendResult.protocol} />
                  <span
                    className={`text-sm font-semibold ${
                      outdated ? 'text-ink-3' : delivery.tone === 'success' ? 'text-ok' : delivery.tone === 'info' ? 'text-warn' : 'text-danger'
                    }`}
                  >
                    {outdated ? '历史状态 · ' + delivery.label : delivery.label}
                  </span>
                </div>
                {!outdated && sendResult.exactMatch !== undefined && (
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
                        ? `${seg.reportStatus} ${seg.reportLatencyMs==null?"":"("+seg.reportLatencyMs+"ms)"}`
                        : seg.resultCode===0?'待回执':'提交失败'}
                    </span>
                  {seg.msgId&&seg.msgId!=='0'&&<div className="flex gap-2">{(['packets','receipts'] as const).map(t=><button key={t} className="work-action" onClick={()=>lookup(t,sendResult.channelId,seg.msgId)}>{t==='packets'?'查报文':'查回执'}</button>)}</div>}</div>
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
        <EditDialog drawer label="短信场景模板管理" onClose={() => setTplDrawerOpen(false)} busy={savingTemplate}>
          <div className="flex h-full w-full max-w-xl flex-col border-l border-line bg-panel shadow-2xl">
            <div className="flex items-center justify-between border-b border-line px-5 py-4">
              <h2 className="text-base font-semibold text-ink">短信场景模板管理</h2>
              <CloseEditDialog
                aria-label="关闭模板管理"
                disabled={savingTemplate}
                className="rounded-[5px] p-1 text-ink-3 hover:bg-well hover:text-ink"
              >
                <X className="h-5 w-5" />
              </CloseEditDialog>
            </div>

            <fieldset disabled={savingTemplate} className="min-w-0 flex-1 space-y-4 overflow-y-auto p-5 text-xs">
              <div className="space-y-3 rounded-[8px] border border-line bg-bench p-4">
                <div className="font-semibold text-ink">
                  {editingTplId ? '编辑场景模板' : '新建自定义模板'}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="lab-name" className="mb-1 block text-ink-2">模板名称</label>
                    <input
                      id="lab-name"
                      value={tplForm.name ?? ''}
                      onChange={(e) => setTplForm((p) => ({ ...p, name: e.target.value }))}
                      placeholder="例如：生产验证码双签名"
                      className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 text-ink"
                    />
                  </div>
                  <div>
                    <label htmlFor="lab-category" className="mb-1 block text-ink-2">分类</label>
                    <select
                      id="lab-category"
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
                    <label htmlFor="lab-encodingMode" className="mb-1 block text-ink-2">编码策略</label>
                    <select
                      id="lab-encodingMode"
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
                    <label htmlFor="lab-udhMode" className="mb-1 block text-ink-2">UDH 头模式</label>
                    <select
                      id="lab-udhMode"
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
                  <label htmlFor="lab-content" className="mb-1 block text-ink-2">
                    短信正文（支持变量 {'{seq}'} / {'{rand6}'} / {'{phone}'} / {'{time}'}）
                  </label>
                  <textarea
                    id="lab-content"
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
                      onClick={() => selectTemplate()}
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
                        onClick={() => selectTemplate(t)}
                        title="编辑模板"
                        className="rounded-[4px] p-1.5 text-ink-2 hover:bg-well hover:text-ink"
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                      </button>
                      {!t.isBuiltin && (
                        <button
                          type="button"
                          onClick={() => confirm({
                            title: '删除模板',
                            detail: `将永久删除模板「${t.name}」。引用它的压测方案需要重新选择模板。`,
                            accept: '确认删除',
                            run: () => handleDeleteTemplate(t.id, t.name),
                          })}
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
            </fieldset>
          </div>
        </EditDialog>
      )}
    </div>
  );
}
