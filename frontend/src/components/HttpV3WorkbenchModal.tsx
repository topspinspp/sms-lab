import { integerInRange, isHost, isPhoneNumber } from '@sms-lab/shared';
import { SecretInput, SecretText } from './SecretField.tsx';
import { useConfirmAction } from './ConfirmAction.tsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ChannelConfig,
  HttpV3CallbackReceiverStatus,
  HttpV3DiagnosticResult,
  HttpV3IdempotencyTestResult,
} from '@sms-lab/shared';
import {
  Activity,
  CheckCircle2,
  Clipboard,
  Copy,
  FileText,
  Play,
  Radio,
  RefreshCw,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../api/client';
import { CloseEditDialog, EditDialog } from './EditDialog.tsx';

type WorkbenchTab = 'diagnose' | 'templates' | 'contract' | 'callback';

interface Props {
  channel: ChannelConfig;
  initialTab?: WorkbenchTab;
  onClose: () => void;
  onChannelUpdated?: (updated: ChannelConfig) => void;
}

interface RemoteTemplateItem {
  templateCode: string;
  templateName: string;
  templateType?: string;
  templateContent: string;
  createTime?: string;
}

export function HttpV3WorkbenchModal({
  channel,
  initialTab = 'diagnose',
  onClose,
  onChannelUpdated,
}: Props) {
  const confirm = useConfirmAction();
  const [tab, setTab] = useState<WorkbenchTab>(initialTab);
  const [notice, setNotice] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');

  // Tab 1: Diagnose
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagResult, setDiagResult] = useState<HttpV3DiagnosticResult | null>(null);
  const [applyingPatch, setApplyingPatch] = useState(false);

  // Tab 2: Remote templates
  const [tplLoading, setTplLoading] = useState(false);
  const [tplList, setTplList] = useState<RemoteTemplateItem[]>([]);
  const [tplCodeQuery, setTplCodeQuery] = useState(channel.httpV3TemplateCode || 'SMS_test');
  const [tplDetail, setTplDetail] = useState<Record<string, unknown> | null>(null);

  // Tab 3: Idempotency / bizProperties / timer
  const [idemPhone, setIdemPhone] = useState('13800138000');
  const [idemContent, setIdemContent] = useState('【SMS-Lab】HTTP V3 幂等与透传联调短信');
  const [idemReqId, setIdemReqId] = useState('');
  const [idemBizProps, setIdemBizProps] = useState(channel.httpV3BizProperties || 'trace_v3_001');
  const [idemTimer, setIdemTimer] = useState('');
  const [idemLoading, setIdemLoading] = useState(false);
  const [idemResult, setIdemResult] = useState<HttpV3IdempotencyTestResult | null>(null);

  // Tab 4: Persistent callback receiver
  const [cbStatus, setCbStatus] = useState<HttpV3CallbackReceiverStatus | null>(null);
  const [receiver, setReceiver] = useState({
    cbHost: '0.0.0.0', cbPort: 9090, cbPublicHost: '', cbVerifySign: true,
    cbAppKey: channel.account || '', cbAppSecret: channel.password || '', cbStrictTs: true,
    dirty: false,
  });
  const { cbHost, cbPort, cbPublicHost, cbVerifySign, cbAppKey, cbAppSecret, cbStrictTs } = receiver;
  const editReceiver = (patch: Partial<typeof receiver>) => {
    setReceiver((prev) => ({ ...prev, ...patch, dirty: true }));
  };
  const [otherEdits, setOtherEdits] = useState(false);
  const lastPoll = useRef(0);
  const [cbBusy, setCbBusy] = useState(false);

  const flashNotice = (msg: string) => {
    setNotice(msg);
    setErrorMsg('');
    setTimeout(() => setNotice((prev) => (prev === msg ? '' : prev)), 3000);
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      flashNotice(`已复制 ${label}`);
    } catch {
      setErrorMsg('剪贴板复制失败，请手动选中复制');
    }
  };

  const loadCallbackStatus = useCallback(async () => {
    const poll = ++lastPoll.current;
    try {
      const st = await api.getHttpV3CallbackReceiver();
      if (poll !== lastPoll.current) return;
      setCbStatus(st);
      // Refresh telemetry continuously, without replacing an in-progress edit.
      if (st.running) {
        setReceiver((prev) => prev.dirty ? prev : {
          cbHost: st.config.listenHost, cbPort: st.config.listenPort,
          cbPublicHost: st.config.publicHost || '', cbVerifySign: st.config.verifySign,
          cbAppKey: st.config.appKey || prev.cbAppKey,
          cbAppSecret: st.config.appSecret || prev.cbAppSecret,
          cbStrictTs: st.config.strictTimestamp !== false, dirty: false,
        });
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadCallbackStatus();
  }, [loadCallbackStatus]);

  useEffect(() => {
    if (tab !== 'callback' || cbBusy) return;
    const t = setInterval(() => void loadCallbackStatus(), 2000);
    return () => clearInterval(t);
  }, [tab, loadCallbackStatus, cbBusy]);

  const runDiagnose = async () => {
    setDiagLoading(true);
    setErrorMsg('');
    try {
      const res = await api.diagnoseHttpV3({ channelId: channel.id });
      setDiagResult(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setDiagLoading(false);
    }
  };

  const applyDiagnosticPatch = async () => {
    if (!diagResult?.suggestedPatch) return;
    setApplyingPatch(true);
    try {
      const updated = await api.updateChannel(channel.id, { ...channel, ...diagResult.suggestedPatch });
      flashNotice('已将探测到的签名与时间戳格式回填到通道');
      onChannelUpdated?.(updated);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setApplyingPatch(false);
    }
  };

  const fetchTemplates = async () => {
    setTplLoading(true);
    setErrorMsg('');
    try {
      const res = await api.queryHttpV3Templates(channel.id, 1, 50);
      const resultObj =
        res.result && typeof res.result === 'object'
          ? (res.result as Record<string, unknown>)
          : {};
      const list = Array.isArray(resultObj.dataList)
        ? (resultObj.dataList as RemoteTemplateItem[])
        : [];
      setTplList(list);
      if (list.length === 0) {
        flashNotice(`远端响应 code=${String(res.code ?? '')}，模板列表为空`);
      } else {
        flashNotice(`成功拉取 ${list.length} 个短信模板`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setTplLoading(false);
    }
  };

  const fetchTemplateDetail = async (code: string) => {
    const trimmed = code.trim();
    if (!trimmed) {
      setErrorMsg('请先填写要查询的模板编码');
      return;
    }
    setTplLoading(true);
    setErrorMsg('');
    try {
      const res = await api.queryHttpV3TemplateByCode(channel.id, trimmed);
      setTplDetail(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setTplLoading(false);
    }
  };

  const applyTemplateToChannel = async (tpl: RemoteTemplateItem) => {
    const varMatch = tpl.templateContent.match(/\{\{([^}]+)\}\}|\$\{([^}]+)\}/);
    const paramKey = (varMatch?.[1] || varMatch?.[2] || channel.httpV3TemplateParamKey || 'custmized').trim();
    try {
      const updated = await api.updateChannel(channel.id, {
        ...channel,
        httpV3SendMode: 'template',
        httpV3TemplateCode: tpl.templateCode,
        httpV3TemplateParamKey: paramKey,
      });
      flashNotice(`已应用模板 ${tpl.templateCode}（默认变量键=${paramKey}）到当前通道`);
      onChannelUpdated?.(updated);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const runIdempotency = async () => {
    if (!isPhoneNumber(idemPhone.trim()) || idemPhone.trim().length < 6) {
      setErrorMsg('请输入 6 到 20 位有效手机号');
      return;
    }
    if (!idemContent.trim() || idemContent.length > 1000) {
      setErrorMsg('联调正文应为 1 到 1000 个字符');
      return;
    }
    setIdemLoading(true);
    setErrorMsg('');
    try {
      const res = await api.testHttpV3Idempotency(channel.id, {
        phone: idemPhone.trim(),
        content: idemContent,
        requestId: idemReqId.trim() || undefined,
        bizProperties: idemBizProps.trim() || undefined,
        timer: idemTimer.trim() || undefined,
      });
      setIdemResult(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setIdemLoading(false);
    }
  };

  const handleStartReceiver = async () => {
    if (!isHost(cbHost.trim()) || !integerInRange(cbPort, 0, 65535)) {
      setErrorMsg('请填写有效监听主机和 0 到 65535 之间的整数端口');
      return;
    }
    if (cbVerifySign && !cbAppSecret.trim()) {
      setErrorMsg('启用验签时必须填写 appSecret');
      return;
    }
    lastPoll.current++;
    setCbBusy(true);
    setErrorMsg('');
    try {
      const st = await api.startHttpV3CallbackReceiver({
        listenHost: cbHost.trim(),
        listenPort: Number(cbPort),
        publicHost: cbPublicHost.trim() || undefined,
        verifySign: cbVerifySign,
        appKey: cbAppKey.trim() || undefined,
        appSecret: cbAppSecret,
        strictTimestamp: cbStrictTs,
      });
      setCbStatus(st);
      setReceiver((prev) => ({ ...prev, dirty: false }));
      flashNotice(`常驻回调接收器已监听在 :${st.actualPort}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCbBusy(false);
    }
  };

  const handleStopReceiver = async () => {
    lastPoll.current++;
    setCbBusy(true);
    try {
      const st = await api.stopHttpV3CallbackReceiver();
      setCbStatus(st);
      flashNotice('常驻回调接收器已停止');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCbBusy(false);
    }
  };

  const handleResetReceiver = async () => {
    try {
      const st = await api.resetHttpV3CallbackReceiver();
      setCbStatus(st);
      flashNotice('已清空回调接收器计数与明细');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const applyReceiverUrlToChannel = async () => {
    if (!cbStatus?.running) return;
    try {
      const updated = await api.updateChannel(channel.id, {
        ...channel,
        httpCallbackUrl: cbStatus.reportUrl,
        httpMoCallbackUrl: cbStatus.moUrl,
      });
      flashNotice('已将常驻回调 URL 写入当前通道配置');
      onChannelUpdated?.(updated);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <EditDialog
      label="HTTP V3 客户联调工作台"
      onClose={onClose}
      dirty={receiver.dirty || otherEdits}
      busy={cbBusy || applyingPatch}
    >
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-[12px] border border-line bg-panel shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-line bg-bench px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Wrench className="h-4 w-4 shrink-0 text-brand" />
            <div className="min-w-0 truncate">
              <div className="truncate text-sm font-semibold text-ink">
                HTTP V3 客户联调工作台 · {channel.name}
              </div>
              <div className="truncate font-mono text-xs text-ink-3">
                {channel.host}:{channel.port}
                {channel.httpBasePath ? channel.httpBasePath : ''} · appKey={channel.account} ·{' '}
                {channel.httpV3SignFormat ?? 'hex'} / {channel.httpV3TimestampFormat ?? 'ms13'}
              </div>
            </div>
          </div>
          <CloseEditDialog
            disabled={cbBusy || applyingPatch}
            aria-label="关闭联调工作台"
            className="rounded-[6px] p-1.5 text-ink-3 transition-colors hover:bg-well hover:text-ink"
          >
            <X className="h-4 w-4" />
          </CloseEditDialog>
        </div>

        {/* Tabs */}
        <div className="flex items-center gap-1 flex-wrap border-b border-line bg-bench/50 px-5 pt-2">
          {(
            [
              { id: 'diagnose', label: '一键诊断 & curl', icon: Terminal },
              { id: 'templates', label: '远端模板拉取', icon: FileText },
              { id: 'contract', label: '幂等 & 透传校验', icon: ShieldCheck },
              { id: 'callback', label: '常驻回调接收器', icon: Radio },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setTab(item.id)}
                className={`flex items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition-colors ${
                  active
                    ? 'border-brand text-brand'
                    : 'border-transparent text-ink-2 hover:text-ink'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {item.label}
                {item.id === 'callback' && cbStatus?.running && (
                  <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-ok" />
                )}
              </button>
            );
          })}
        </div>

        {/* Notice / Error bar */}
        {(notice || errorMsg) && (
          <div
            className={`flex items-center justify-between border-b border-line px-5 py-2 text-xs font-medium ${
              errorMsg
                ? 'bg-danger/10 text-danger'
                : 'bg-ok/10 text-ok'
            }`}
          >
            <span>{errorMsg || notice}</span>
            <button
              onClick={() => {
                setNotice('');
                setErrorMsg('');
              }}
              className="opacity-70 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Content */}
        <div onChangeCapture={() => { if (tab === 'contract' || tab === 'templates') setOtherEdits(true); }} className="flex-1 overflow-y-auto p-5 space-y-4">
          {tab === 'diagnose' && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-ink-2">
                  自动探测客户服务端支持的 HMAC-SHA1 编码（hex / HEX / base64）、时间戳格式（13位毫秒 / 14位日期）、时钟偏差，并生成带实时签名的可复制 curl。
                </p>
                <button
                  onClick={runDiagnose}
                  disabled={diagLoading}
                  className="rounded-[6px] bg-brand text-white hover:bg-brand-hover font-medium transition-colors disabled:opacity-50 text-xs px-3 py-1.5 inline-flex items-center gap-1.5"
                >
                  <Activity className="w-3.5 h-3.5" />
                  {diagLoading ? '探测中...' : '立即探测'}
                </button>
              </div>

              {diagResult && (
                <div className="space-y-3">
                  <div
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-[8px] border p-3.5 text-xs ${
                      diagResult.ok
                        ? 'border-ok/35 bg-ok/10 text-ok'
                        : 'border-danger/35 bg-danger/10 text-danger'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      {diagResult.ok ? (
                        <CheckCircle2 className="h-4 w-4 shrink-0" />
                      ) : (
                        <XCircle className="h-4 w-4 shrink-0" />
                      )}
                      <div>
                        <div className="font-semibold">
                          {diagResult.ok
                            ? `握手通过：推荐签名=${diagResult.matchedSignFormat}，时间戳=${diagResult.matchedTimestampFormat}`
                            : diagResult.error || '探测未通过'}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-ink-2">
                          探测地址: {diagResult.endpointUrl}
                          {diagResult.clockSkewMs !== undefined
                            ? ` · 时钟偏差 ${diagResult.clockSkewMs}ms`
                            : ''}
                        </div>
                      </div>
                    </div>
                    {diagResult.ok && diagResult.suggestedPatch && (
                      <button
                        onClick={applyDiagnosticPatch}
                        disabled={applyingPatch}
                        className="rounded-[6px] bg-ok px-3 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                      >
                        {applyingPatch ? '回填中...' : '一键应用到通道'}
                      </button>
                    )}
                  </div>

                  {diagResult.clockWarning && (
                    <div className="rounded-[8px] border border-warn/35 bg-warn/10 p-3 text-xs font-medium text-warn">
                      {diagResult.clockWarning}
                    </div>
                  )}

                  <div className="overflow-hidden rounded-[8px] border border-line">
                    <table className="w-full text-xs">
                      <thead className="border-b border-line bg-bench text-ink-2">
                        <tr>
                          <th className="px-3 py-2 text-left font-medium">签名格式</th>
                          <th className="px-3 py-2 text-left font-medium">时间戳</th>
                          <th className="px-3 py-2 text-left font-medium">HTTP</th>
                          <th className="px-3 py-2 text-left font-medium">业务码</th>
                          <th className="px-3 py-2 text-right font-medium">耗时</th>
                          <th className="px-3 py-2 text-left font-medium">结果</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line tabular-nums">
                        {diagResult.attempts.map((a, idx) => (
                          <tr key={idx} className="hover:bg-hover">
                            <td className="px-3 py-2 font-mono text-ink">{a.signFormat}</td>
                            <td className="px-3 py-2 font-mono text-ink-2">{a.timestampFormat}</td>
                            <td className="px-3 py-2 font-mono text-ink-2">{a.httpStatus || '-'}</td>
                            <td className="px-3 py-2 font-mono text-ink-2">{a.code}</td>
                            <td className="px-3 py-2 text-right font-mono text-ink-2">{a.latencyMs}ms</td>
                            <td className="px-3 py-2 font-medium">
                              {a.ok ? (
                                <span className="text-ok">PASS</span>
                              ) : (
                                <span className="text-danger">{a.message || 'FAIL'}</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="rounded-lg border border-line bg-bench/70 p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-ink">
                        实时联调 curl（30 秒内可直接执行）
                      </span>
                      <button
                        onClick={() => copyText(diagResult.curlCommand, 'curl 命令')}
                        className="inline-flex items-center gap-1 text-xs text-brand hover:underline"
                      >
                        <Copy className="w-3.5 h-3.5" />
                        复制含签名的 curl
                      </button>
                    </div>
                    <pre className="text-[11px] font-mono text-ink-2 overflow-x-auto whitespace-pre-wrap break-all bg-well p-2.5 rounded border border-line">
                      <SecretText label="联调命令" value={diagResult.curlCommand} />
                    </pre>
                  </div>
                </div>
              )}
            </>
          )}

          {tab === 'templates' && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    onClick={fetchTemplates}
                    disabled={tplLoading}
                    className="rounded-[6px] bg-brand text-white hover:bg-brand-hover font-medium transition-colors disabled:opacity-50 text-xs px-3 py-1.5 inline-flex items-center gap-1.5"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${tplLoading ? 'animate-spin' : ''}`} />
                    拉取模板列表 (/querySmsTemplate)
                  </button>
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    value={tplCodeQuery}
                    onChange={(e) => setTplCodeQuery(e.target.value)}
                    placeholder="输入 templateCode 查详情"
                    className="rounded-[6px] border border-line-strong bg-panel px-2.5 py-1.5 text-ink text-xs py-1 px-2.5 w-44 font-mono"
                  />
                  <button
                    onClick={() => fetchTemplateDetail(tplCodeQuery)}
                    disabled={tplLoading}
                    className="rounded-[6px] border border-line-strong bg-panel text-ink hover:bg-well font-medium transition-colors disabled:opacity-50 text-xs px-2.5 py-1"
                  >
                    查详情
                  </button>
                </div>
              </div>

              {tplList.length > 0 && (
                <div className="rounded-lg border border-line overflow-hidden">
                  <table className="w-full text-xs">
                    <thead className="bg-bench text-ink-3">
                      <tr>
                        <th className="px-3 py-2 text-left">templateCode</th>
                        <th className="px-3 py-2 text-left">名称 / 类型</th>
                        <th className="px-3 py-2 text-left">模板内容</th>
                        <th className="px-3 py-2 text-right">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {tplList.map((tpl) => (
                        <tr key={tpl.templateCode} className="hover:bg-well/50">
                          <td className="px-3 py-2 font-mono text-brand font-medium">
                            {tpl.templateCode}
                          </td>
                          <td className="px-3 py-2">
                            <div className="text-ink">{tpl.templateName}</div>
                            {tpl.templateType && (
                              <div className="text-[11px] text-ink-3">{tpl.templateType}</div>
                            )}
                          </td>
                          <td className="px-3 py-2 text-ink-2 max-w-xs break-all">
                            {tpl.templateContent}
                          </td>
                          <td className="px-3 py-2 text-right whitespace-nowrap space-x-1.5">
                            <button
                              onClick={() => fetchTemplateDetail(tpl.templateCode)}
                              className="text-xs text-ink-2 hover:text-ink underline"
                            >
                              详情
                            </button>
                            <button
                              onClick={() => applyTemplateToChannel(tpl)}
                              className="px-2 py-0.5 rounded bg-brand/15 text-brand hover:bg-brand/25 text-xs font-medium"
                            >
                              设为通道模板
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {tplDetail && (
                <div className="rounded-lg border border-line bg-bench/70 p-3">
                  <div className="text-xs font-medium text-ink mb-1.5">
                    模板详情响应 (/querySmsTemplateByCode)
                  </div>
                  <pre className="text-[11px] font-mono text-ink-2 overflow-x-auto bg-well p-2.5 rounded border border-line">
                    {JSON.stringify(tplDetail, null, 2)}
                  </pre>
                </div>
              )}
            </>
          )}

          {tab === 'contract' && (
            <>
              <div className="text-xs text-ink-2">
                使用完全相同的 <code className="font-mono">requestId</code> 连续发起两次请求，验证服务端幂等防重行为；同时支持附带{' '}
                <code className="font-mono">bizProperties</code>（验证回调原样透传）与 <code className="font-mono">timer</code>（验证定时格式）。
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-ink-3 mb-1">测试手机号</label>
                  <input
                    value={idemPhone}
                    onChange={(e) => setIdemPhone(e.target.value)}
                    className="rounded-[6px] border border-line-strong bg-panel px-2.5 py-1.5 text-ink text-xs w-full font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-ink-3 mb-1">
                    自定义 requestId（留空自动生成）
                  </label>
                  <input
                    value={idemReqId}
                    onChange={(e) => setIdemReqId(e.target.value)}
                    placeholder="idem_..."
                    className="rounded-[6px] border border-line-strong bg-panel px-2.5 py-1.5 text-ink text-xs w-full font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-ink-3 mb-1">
                    bizProperties 透传值（个性化模式）
                  </label>
                  <input
                    value={idemBizProps}
                    onChange={(e) => setIdemBizProps(e.target.value)}
                    placeholder="trace_id_001"
                    className="rounded-[6px] border border-line-strong bg-panel px-2.5 py-1.5 text-ink text-xs w-full font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-ink-3 mb-1">
                    timer 定时时间（可选，yyyy-MM-dd HH:mm:ss）
                  </label>
                  <input
                    value={idemTimer}
                    onChange={(e) => setIdemTimer(e.target.value)}
                    placeholder="留空即时发送"
                    className="rounded-[6px] border border-line-strong bg-panel px-2.5 py-1.5 text-ink text-xs w-full font-mono"
                  />
                </div>
                <div className="md:col-span-2">
                  <label className="block text-xs text-ink-3 mb-1">短信内容 / 模板参数</label>
                  <input
                    value={idemContent}
                    onChange={(e) => setIdemContent(e.target.value)}
                    className="rounded-[6px] border border-line-strong bg-panel px-2.5 py-1.5 text-ink text-xs w-full"
                  />
                </div>
              </div>
              <div>
                <button
                  onClick={runIdempotency}
                  disabled={idemLoading}
                  className="rounded-[6px] bg-brand text-white hover:bg-brand-hover font-medium transition-colors disabled:opacity-50 text-xs px-3.5 py-1.5 inline-flex items-center gap-1.5"
                >
                  <Play className="w-3.5 h-3.5" />
                  {idemLoading ? '正在连发 2 次校验...' : '执行 requestId 幂等重放测试'}
                </button>
              </div>

              {idemResult && (
                <div className="space-y-3">
                  <div
                    className={`rounded-[8px] border p-3.5 text-xs ${
                      idemResult.idempotencyVerdict === 'accepted_both'
                        ? 'border-warn/35 bg-warn/10 text-warn'
                        : 'border-ok/35 bg-ok/10 text-ok'
                    }`}
                  >
                    <div className="mb-0.5 font-semibold">
                      requestId = <span className="font-mono">{idemResult.requestId}</span> · 结论：
                      {idemResult.idempotencyVerdict === 'deduplicated'
                        ? '幂等返回同一回执'
                        : idemResult.idempotencyVerdict === 'rejected_duplicate'
                          ? '重复请求已拦截'
                          : '两次均受理（未去重）'}
                    </div>
                    <div className="text-ink-2">{idemResult.verdictDetail}</div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {[
                      { title: '第 1 次提交', data: idemResult.firstCall },
                      { title: '第 2 次重放（同 requestId）', data: idemResult.secondCall },
                    ].map((col) => (
                      <div key={col.title} className="rounded-lg border border-line p-3 bg-bench/70">
                        <div className="flex items-center justify-between text-xs font-medium mb-1.5">
                          <span>{col.title}</span>
                          <span className="font-mono text-ink-3">
                            HTTP {col.data.httpStatus} · {col.data.latencyMs}ms · {col.data.code}
                          </span>
                        </div>
                        <pre className="text-[11px] font-mono text-ink-2 overflow-x-auto bg-well p-2 rounded border border-line">
                          {JSON.stringify(col.data.rawBody, null, 2)}
                        </pre>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {tab === 'callback' && (
            <>
              <div className="text-xs text-ink-2">
                启动常驻固定端口 HTTP V3 回调接收器，提前将下方 URL 报备给客户后台；压测结束后仍持续接收尾包状态报告与上行短信，并可校验客户推送签名是否符合 HMAC-SHA1 规范。
              </div>

              <fieldset disabled={cbBusy} className="grid min-w-0 grid-cols-1 md:grid-cols-3 gap-3 p-3.5 rounded-lg border border-line bg-bench/70">
                <div>
                  <label className="block text-xs text-ink-3 mb-1">监听网卡 Host</label>
                  <input
                    value={cbHost}
                    onChange={(e) => editReceiver({ cbHost: e.target.value })}
                    className="rounded-[6px] border border-line-strong bg-panel px-2.5 py-1.5 text-ink text-xs w-full font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-ink-3 mb-1">固定监听端口</label>
                  <input
                    type="number"
                    value={cbPort}
                    onChange={(e) => editReceiver({ cbPort: Number(e.target.value) })}
                    className="rounded-[6px] border border-line-strong bg-panel px-2.5 py-1.5 text-ink text-xs w-full font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-ink-3 mb-1">
                    对外暴露 IP/域名（用于生成报备 URL）
                  </label>
                  <input
                    value={cbPublicHost}
                    onChange={(e) => editReceiver({ cbPublicHost: e.target.value })}
                    placeholder="如 10.10.1.20 或公网域名"
                    className="rounded-[6px] border border-line-strong bg-panel px-2.5 py-1.5 text-ink text-xs w-full font-mono"
                  />
                </div>
                <div className="flex items-center gap-2 pt-1">
                  <input
                    id="cb-verify-sign"
                    type="checkbox"
                    checked={cbVerifySign}
                    onChange={(e) => editReceiver({ cbVerifySign: e.target.checked })}
                    className="rounded border-line"
                  />
                  <label htmlFor="cb-verify-sign" className="text-xs text-ink">
                    校验客户推送签名 (appKey/timestamp/sign)
                  </label>
                </div>
                <div>
                  <label className="block text-xs text-ink-3 mb-1">验签 appKey（留空不限）</label>
                  <input
                    value={cbAppKey}
                    onChange={(e) => editReceiver({ cbAppKey: e.target.value })}
                    className="rounded-[6px] border border-line-strong bg-panel px-2.5 py-1.5 text-ink text-xs w-full font-mono"
                    disabled={!cbVerifySign}
                  />
                </div>
                <div>
                  <label className="block text-xs text-ink-3 mb-1">验签 appSecret</label>
                  <SecretInput
                    label="回调验签密钥"
                    value={cbAppSecret}
                    onChange={(e) => editReceiver({ cbAppSecret: e.target.value })}
                    className="rounded-[6px] border border-line-strong bg-panel px-2.5 py-1.5 text-ink text-xs w-full font-mono"
                    disabled={!cbVerifySign}
                  />
                </div>
                <div className="md:col-span-3 flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-line/60">
                  <div className="flex items-center gap-2">
                    <button
                      onClick={handleStartReceiver}
                      disabled={cbBusy}
                      className="rounded-[6px] bg-brand text-white hover:bg-brand-hover font-medium transition-colors disabled:opacity-50 text-xs px-3 py-1.5 inline-flex items-center gap-1.5"
                    >
                      <Play className="w-3.5 h-3.5" />
                      {cbStatus?.running ? '更新/重启接收器' : '启动常驻接收器'}
                    </button>
                    {cbStatus?.running && (
                      <>
                        <button
                          onClick={handleStopReceiver}
                          disabled={cbBusy}
                          className="inline-flex items-center gap-1.5 rounded-[6px] border border-danger/35 bg-danger/10 px-3 py-1.5 text-xs font-medium text-danger transition-colors hover:bg-danger/15 disabled:opacity-50"
                        >
                          <Square className="h-3.5 w-3.5" />
                          停止
                        </button>
                        <button
                          onClick={applyReceiverUrlToChannel}
                          className="rounded-[6px] border border-line-strong bg-panel text-ink hover:bg-well font-medium transition-colors disabled:opacity-50 text-xs px-3 py-1.5 inline-flex items-center gap-1.5"
                        >
                          <Clipboard className="w-3.5 h-3.5" />
                          写入当前通道回调 URL
                        </button>
                      </>
                    )}
                  </div>
                  <button
                    onClick={() => confirm({
                      title: '清空回调统计',
                      detail: `将清空回调接收器的计数与明细，此操作无法撤销。`,
                      accept: '确认清空',
                      run: handleResetReceiver,
                    })}
                    className="text-xs text-ink-3 hover:text-ink inline-flex items-center gap-1"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    清空统计
                  </button>
                </div>
              </fieldset>

              {cbStatus && (
                <div className="space-y-3">
                  <div className="p-3 rounded-lg border border-line bg-well/70 space-y-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-ink-3">状态报告回调 URL：</span>
                      <div className="flex items-center gap-2 font-mono text-brand">
                        <span>{cbStatus.reportUrl}</span>
                        <button
                          onClick={() => copyText(cbStatus.reportUrl, '状态报告回调 URL')}
                          className="text-ink-3 hover:text-ink"
                        >
                          <Copy className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-ink-3">上行短信回调 URL：</span>
                      <div className="flex items-center gap-2 font-mono text-brand">
                        <span>{cbStatus.moUrl}</span>
                        <button
                          onClick={() => copyText(cbStatus.moUrl, '上行回调 URL')}
                          className="text-ink-3 hover:text-ink"
                        >
                          <Copy className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 text-center">
                    {[
                      { label: '状态', val: cbStatus.running ? `监听 :${cbStatus.actualPort}` : '未启动' },
                      { label: '总回调请求', val: cbStatus.totalRequests },
                      { label: '回执条数', val: cbStatus.totalReportItems },
                      { label: '上行条数', val: cbStatus.totalMoItems },
                      { label: '验签通过/失败', val: `${cbStatus.signPassed}/${cbStatus.signFailed}` },
                      { label: '重复 smsId / 透传', val: `${cbStatus.duplicateSmsIds}/${cbStatus.bizPropertiesCount}` },
                    ].map((s) => (
                      <div key={s.label} className="p-2 rounded-lg border border-line bg-bench/70">
                        <div className="text-[11px] text-ink-3">{s.label}</div>
                        <div className="text-xs font-mono font-semibold text-ink mt-0.5">
                          {s.val}
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="rounded-lg border border-line overflow-hidden">
                    <div className="px-3 py-2 text-xs font-medium bg-bench border-b border-line flex items-center justify-between">
                      <span>最近收到的外部回调明细（最新 50 条）</span>
                      <button
                        onClick={() => void loadCallbackStatus()}
                        className="text-brand hover:underline text-[11px]"
                      >
                        刷新
                      </button>
                    </div>
                    {cbStatus.recentEvents.length === 0 ? (
                      <div className="p-4 text-center text-xs text-ink-3">
                        暂无入站回调记录
                      </div>
                    ) : (
                      <div className="max-h-56 overflow-y-auto divide-y divide-line">
                        {cbStatus.recentEvents.map((ev) => (
                          <div key={ev.id} className="p-2.5 text-xs space-y-1">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span
                                  className={`rounded-[4px] px-1.5 py-0.5 text-[11px] font-semibold ${
                                    ev.kind === 'mo'
                                      ? 'bg-brand/12 text-brand'
                                      : 'bg-ok/12 text-ok'
                                  }`}
                                >
                                  {ev.kind === 'mo' ? 'MO上行' : '状态报告'} ×{ev.itemCount}
                                </span>
                                <span className="font-mono text-ink-3">{ev.remoteIp}</span>
                                <span className="font-mono text-[11px] text-ink-3">{ev.path}</span>
                                {ev.signVerified === true && (
                                  <span className="text-[11px] font-medium text-ok">
                                    验签PASS({ev.signFormatMatched})
                                  </span>
                                )}
                                {ev.signVerified === false && (
                                  <span className="text-[11px] font-medium text-danger">
                                    验签FAIL: {ev.signError}
                                  </span>
                                )}
                                {ev.duplicateSmsIds > 0 && (
                                  <span className="text-[11px] font-medium text-warn">
                                    重复smsId×{ev.duplicateSmsIds}
                                  </span>
                                )}
                                {ev.bizPropertiesSamples.length > 0 && (
                                  <span className="font-mono text-[11px] font-medium text-brand">
                                    bizProperties={ev.bizPropertiesSamples[0]}
                                  </span>
                                )}
                              </div>
                              <span className="text-[11px] text-ink-3 font-mono">
                                {new Date(ev.receivedAt).toLocaleTimeString('zh-CN')}
                              </span>
                            </div>
                            <pre className="text-[10px] font-mono text-ink-2 bg-well/70 p-1.5 rounded overflow-x-auto">
                              {JSON.stringify(ev.items, null, 0).slice(0, 420)}
                            </pre>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </EditDialog>
  );
}
