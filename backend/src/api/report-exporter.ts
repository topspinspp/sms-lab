import { outcomes } from '@sms-lab/shared';
import type { LatencyBucket, MetricsSnapshot, TestRunRecord } from '@sms-lab/shared';

export interface RunDetailExport {
  run: TestRunRecord;
  snapshots: MetricsSnapshot[];
}

export function exportRunAsJson(detail: RunDetailExport): string {
  // Webhook paths and query parameters often include credentials.
  const { run } = detail;
  return JSON.stringify({ ...detail, run: { ...run, config: { ...run.config, webhookUrl: undefined } } }, null, 2);
}

function escapeCsv(val: unknown): string {
  let s = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function exportRunAsCsv(detail: RunDetailExport): string {
  const { run, snapshots } = detail;
  const lines: string[] = [];

  lines.push('=== 压测任务摘要 ===');
  lines.push('任务ID,任务名称,状态,开始时间,结束时间,通道数,压测模式,编码,UDH');
  lines.push(
    [
      run.id,
      run.name,
      run.status,
      run.startedAt,
      run.finishedAt ?? '',
      run.config.channelIds.length,
      run.config.loadMode,
      run.config.encodingMode,
      run.config.udhMode,
    ]
      .map(escapeCsv)
      .join(',')
  );

  if (run.summary) {
    const s = run.summary;
    const rates = outcomes(s, !!run.config.enableReportTracking);
    const elapsedSec = Math.max(0.001, (s.elapsedMs || 0) / 1000);
    const avgPduTps = s.avgPduTps ?? Number((s.totalPduSent / elapsedSec).toFixed(1));
    const peakPduTps =
      s.peakPduTps ??
      snapshots.reduce((max, item) => (item.pduTps > max ? item.pduTps : max), s.pduTps || 0);
    const totalSmsCount = s.totalSmsCount ?? s.totalPduSent;
    const avgSmsTps = s.avgSmsTps ?? Number((totalSmsCount / elapsedSec).toFixed(1));
    const peakSmsTps = s.peakSmsTps ?? peakPduTps;
    const failRate = Number((100 - s.submitSuccessRate).toFixed(2));
    lines.push('');
    lines.push(
      '总逻辑短信,总PDU/HTTP提交,折合短信总条数,提交成功,提交失败,提交超时,提交成功率(%),提交失败率(%),平均请求TPS,峰值请求TPS,平均折合短信TPS,峰值折合短信TPS,回执接收,回执送达,回执失败,回执送达率(%),Submit_Min(ms),Submit_Avg(ms),Submit_P50(ms),Submit_P75(ms),Submit_P90(ms),Submit_P95(ms),Submit_P99(ms),Submit_Max(ms),Submit_StdDev(ms),回执平均耗时(ms),回执P95(ms),回执P99(ms),唯一回执,重复推送,待回收,迟到补记,最后补记或重推时间,状态冲突,状态修正,计费条数,提交号码人次,返回标识数,回执回收率(%),端到端成功率(%)'
    );
    lines.push(
      [
        s.totalLogicalSent,
        s.totalPduSent,
        totalSmsCount,
        s.totalPduSuccess,
        s.totalPduFailed,
        s.totalSubmitTimeout,
        s.submitSuccessRate,
        failRate,
        avgPduTps,
        peakPduTps,
        avgSmsTps,
        peakSmsTps,
        s.totalReportsReceived,
        s.totalReportsDelivered,
        s.totalReportsFailed,
        rates.delivery?.toFixed(3) ?? '',
        s.submitLatency.min,
        s.submitLatency.avg,
        s.submitLatency.p50,
        s.submitLatency.p75 ?? '',
        s.submitLatency.p90,
        s.submitLatency.p95,
        s.submitLatency.p99,
        s.submitLatency.max,
        s.submitLatency.stdDev ?? '',
        s.reportLatency.avg,
        s.reportLatency.p95,
        s.reportLatency.p99,
        s.totalReportsUnique ?? s.totalReportsReceived,
        s.totalReportsDuplicate ?? 0,
        s.pendingReports,
        s.lateReports ?? 0,
        s.lastReceiptAt ?? '',
        s.totalReportConflicts ?? 0, s.totalReportCorrections ?? 0, s.totalBilledCost ?? 0,
        s.totalSubmittedPhones ?? '', s.totalReturnedSmsIds ?? '', rates.recovery?.toFixed(3) ?? '', rates.end?.toFixed(3) ?? '',
      ]
        .map(escapeCsv)
        .join(',')
    );

    lines.push('', '=== 分通道回执 ===', '通道,唯一回执,送达,失败');
    for (const ch of s.channelMetrics ?? []) {
      lines.push([ch.channelName,ch.reportsReceived,ch.reportsDelivered,ch.reportsFailed].map(escapeCsv).join(','));
    }
    lines.push('', '=== 当前错误码分布 ===', '错误码,次数');
    for (const [code,n] of Object.entries(s.errorCodes ?? {})) {
      lines.push([code,n].map(escapeCsv).join(','));
    }

    const appendBucketsCsv = (title: string, buckets?: LatencyBucket[]) => {
      if (!buckets || buckets.length === 0) return;
      lines.push('');
      lines.push(`=== ${title} ===`);
      lines.push('延迟区间,笔数,占比(%),累计占比(%)');
      let cum = 0;
      for (const b of buckets) {
        cum = Math.min(100, Number((cum + b.pct).toFixed(2)));
        lines.push([b.label, b.count, b.pct, cum].map(escapeCsv).join(','));
      }
    };
    appendBucketsCsv('Submit 响应延迟分布', s.submitLatency.buckets);
    appendBucketsCsv('状态回执延迟分布', s.reportLatency.buckets);

    if (s.categoryMetrics && s.categoryMetrics.length > 0) {
      lines.push('');
      lines.push('=== 分业务类型指标对比 ===');
      lines.push(
        '消息类型,提交请求数,成功请求数,接口成功率(%),提交号码数,返回smsId数,号码返回率(%),Submit均耗(ms),Submit_P95(ms),Submit_P99(ms),去重回执数,回执回收率(%),状态率DELIVRD(%),10s到达率(%),30s到达率(%),重复推送率(%),计费条数(cost),状态冲突,状态修正'
      );
      for (const cm of s.categoryMetrics) {
        lines.push(
          [
            cm.category,
            cm.requestsSent,
            cm.requestsSuccess,
            cm.submitSuccessRate,
            cm.submittedPhones,
            cm.returnedSmsIds,
            cm.phoneReturnRate,
            cm.submitAvgMs,
            cm.submitP95Ms,
            cm.submitP99Ms,
            cm.reportsUnique,
            cm.reportRecoveryRate,
            cm.deliveryRate,
            cm.within10sRate,
            cm.within30sRate,
            cm.duplicateRate,
            cm.billedCost, cm.reportConflicts ?? 0, cm.reportCorrections ?? 0,
          ]
            .map(escapeCsv)
            .join(',')
        );
      }
    }

    if (s.acceptanceChecks && s.acceptanceChecks.length > 0) {
      lines.push('');
      lines.push('=== 压测方案合格标准自动验收 ===');
      lines.push('验收项,标准阈值,实测值,结论');
      for (const ck of s.acceptanceChecks) {
        lines.push(
          [ck.name, ck.target, ck.actual, ck.passed ? 'PASS' : 'FAIL']
            .map(escapeCsv)
            .join(',')
        );
      }
    }
  }

  lines.push('');
  lines.push('=== 每秒时序采样 ===');
  lines.push(
    '时间,耗时(ms),目标QPS,PDU_TPS,逻辑短信TPS,响应TPS,回执TPS,累计提交,累计成功,累计失败,提交成功率(%),Submit_Avg(ms),Submit_P95(ms),Submit_P99(ms)'
  );
  for (const snap of snapshots) {
    lines.push(
      [
        snap.timestamp,
        snap.elapsedMs,
        snap.targetQps,
        snap.pduTps,
        snap.logicalTps,
        snap.respTps,
        snap.reportTps,
        snap.totalPduSent,
        snap.totalPduSuccess,
        snap.totalPduFailed,
        snap.submitSuccessRate,
        snap.submitLatency.avg,
        snap.submitLatency.p95,
        snap.submitLatency.p99,
      ]
        .map(escapeCsv)
        .join(',')
    );
  }

  // UTF-8 BOM for direct Excel compatibility on Windows
  return '\uFEFF' + lines.join('\r\n');
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildSvgLineChart(snapshots: MetricsSnapshot[]): string {
  if (snapshots.length === 0) {
    return '<p style="color:#94a3b8">暂无时序采样数据</p>';
  }
  const width = 880;
  const height = 220;
  const padL = 50;
  const padR = 20;
  const padT = 20;
  const padB = 30;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  let maxY = 10;
  for (let i = 0; i < snapshots.length; i++) {
    const s = snapshots[i];
    if (s.pduTps > maxY) maxY = s.pduTps;
    if (s.respTps > maxY) maxY = s.respTps;
    if (s.targetQps > maxY) maxY = s.targetQps;
  }

  const toPoints = (getter: (s: MetricsSnapshot) => number) =>
    snapshots
      .map((s, idx) => {
        const x =
          padL +
          (snapshots.length === 1 ? innerW / 2 : (idx / (snapshots.length - 1)) * innerW);
        const y = padT + innerH - (getter(s) / maxY) * innerH;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

  return `
  <svg viewBox="0 0 ${width} ${height}" style="width:100%;height:auto;background:#0f172a;border-radius:8px;border:1px solid #1e293b">
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + innerH}" stroke="#334155" />
    <line x1="${padL}" y1="${padT + innerH}" x2="${padL + innerW}" y2="${padT + innerH}" stroke="#334155" />
    <text x="8" y="${padT + 10}" fill="#94a3b8" font-size="11">${Math.round(maxY)}</text>
    <text x="8" y="${padT + innerH}" fill="#94a3b8" font-size="11">0</text>
    <polyline fill="none" stroke="#38bdf8" stroke-width="2" points="${toPoints((s) => s.pduTps)}" />
    <polyline fill="none" stroke="#34d399" stroke-width="2" points="${toPoints((s) => s.respTps)}" />
    <polyline fill="none" stroke="#f59e0b" stroke-width="1.5" stroke-dasharray="4 4" points="${toPoints((s) => s.targetQps)}" />
  </svg>
  <div style="display:flex;gap:16px;font-size:12px;color:#94a3b8;margin-top:8px">
    <span><span style="color:#38bdf8">━</span> PDU 提交 TPS</span>
    <span><span style="color:#34d399">━</span> 响应 TPS</span>
    <span><span style="color:#f59e0b">┈</span> 目标 QPS</span>
  </div>`;
}

function buildLatencyBucketsHtml(title: string, buckets?: LatencyBucket[]): string {
  if (!buckets || buckets.length === 0) return '';
  let maxPct = 1;
  for (const b of buckets) {
    if (b.pct > maxPct) maxPct = b.pct;
  }
  let cum = 0;
  const rows = buckets
    .map((b, idx) => {
      cum = Math.min(100, Number((cum + b.pct).toFixed(2)));
      const ratio = Math.max(0, Math.min(100, (b.pct / maxPct) * 100));
      const color = idx <= 2 ? '#34d399' : idx <= 5 ? '#38bdf8' : idx <= 6 ? '#fbbf24' : '#f87171';
      return `<tr>
        <td style="font-family:monospace;white-space:nowrap">${escapeHtml(b.label)}</td>
        <td style="width:45%"><div style="background:#1e293b;border-radius:4px;height:12px;overflow:hidden"><div style="width:${ratio.toFixed(1)}%;height:100%;background:${color}"></div></div></td>
        <td style="font-family:monospace;text-align:right">${b.count}</td>
        <td style="font-family:monospace;text-align:right;color:${color}">${b.pct.toFixed(2)}%</td>
        <td style="font-family:monospace;text-align:right;color:#94a3b8">${cum.toFixed(2)}%</td>
      </tr>`;
    })
    .join('');
  return `<div class="section">
    <h2>${escapeHtml(title)}</h2>
    <table>
      <thead><tr><th>时间区间</th><th>分布占比</th><th style="text-align:right">笔数</th><th style="text-align:right">占比</th><th style="text-align:right">累计占比</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

export function exportRunAsHtml(detail: RunDetailExport): string {
  const rates = detail.run.summary && outcomes(detail.run.summary, !!detail.run.config.enableReportTracking);
  const percent = (v?: number) => v == null ? '无数据' : Number(v.toFixed(2)) + '%';
  const { run, snapshots } = detail;
  const s = run.summary;
  const errEntries = Object.entries(s?.errorCodes ?? {});
  const elapsedSec = Math.max(0.001, (s?.elapsedMs ?? 0) / 1000);
  const avgPduTps = s?.avgPduTps ?? Number(((s?.totalPduSent ?? 0) / elapsedSec).toFixed(1));
  const peakPduTps =
    s?.peakPduTps ??
    snapshots.reduce((max, item) => (item.pduTps > max ? item.pduTps : max), s?.pduTps ?? 0);
  const totalSmsCount = s?.totalSmsCount ?? s?.totalPduSent ?? 0;
  const avgSmsTps = s?.avgSmsTps ?? Number((totalSmsCount / elapsedSec).toFixed(1));
  const peakSmsTps = s?.peakSmsTps ?? peakPduTps;
  const hasBatchedSms = totalSmsCount > (s?.totalPduSent ?? 0);
  const failRate = Number((100 - (s?.submitSuccessRate ?? 100)).toFixed(2));
  const totalErrCount = errEntries.reduce((acc, [, v]) => acc + v, 0);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>SMS-Lab · Ant Edition 压测报告 - ${escapeHtml(run.name)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background:#020617; color:#e2e8f0; margin:0; padding:32px; }
    .wrap { max-width:960px; margin:0 auto; }
    h1 { font-size:24px; margin:0 0 6px; color:#f8fafc; }
    .meta { color:#94a3b8; font-size:13px; margin-bottom:24px; }
    .grid { display:grid; grid-template-columns:repeat(4,1fr); gap:14px; margin-bottom:24px; }
    .card { background:#0f172a; border:1px solid #1e293b; border-radius:10px; padding:16px; }
    .label { font-size:12px; color:#94a3b8; margin-bottom:6px; }
    .val { font-size:22px; font-weight:700; color:#38bdf8; }
    .section { background:#0f172a; border:1px solid #1e293b; border-radius:10px; padding:20px; margin-bottom:20px; }
    .section h2 { font-size:16px; margin:0 0 14px; color:#f1f5f9; }
    table { width:100%; border-collapse:collapse; font-size:13px; }
    th, td { text-align:left; padding:8px 10px; border-bottom:1px solid #1e293b; }
    th { color:#94a3b8; font-weight:600; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>SMS-Lab 三大运营商短信协议压测报告 <span style="font-size:11px;font-weight:700;color:#38bdf8;background:#0c4a6e;border:1px solid #0284c7;padding:2px 8px;border-radius:4px;vertical-align:middle;margin-left:8px;letter-spacing:0.06em">ANT EDITION</span></h1>
    <div class="meta">任务名称：${escapeHtml(run.name)} &nbsp;|&nbsp; ID：${escapeHtml(run.id)} &nbsp;|&nbsp; 状态：${escapeHtml(run.status)} &nbsp;|&nbsp; 时间：${escapeHtml(run.startedAt)} ~ ${escapeHtml(run.finishedAt ?? '')}</div>

    <div class="grid">
      <div class="card"><div class="label">平均 / 峰值速率 (请求/s${hasBatchedSms ? ' · 折合短信/s' : ''})</div><div class="val">${avgPduTps} / ${peakPduTps}</div><div class="label" style="margin-top:6px">${hasBatchedSms ? `折合短信 ${avgSmsTps} / ${peakSmsTps} 条/s · 共 ${totalSmsCount} 条` : `总提交 ${s?.totalPduSent ?? 0} PDU · 逻辑 ${s?.totalLogicalSent ?? 0} 条`}</div></div>
      <div class="card"><div class="label">提交成功率 / 失败率</div><div class="val" style="color:${failRate > 0 ? '#fbbf24' : '#34d399'}">${s?.submitSuccessRate ?? 100}% / ${failRate}%</div><div class="label" style="margin-top:6px">成功 ${s?.totalPduSuccess ?? 0} · 失败 ${s?.totalPduFailed ?? 0} · 超时 ${s?.totalSubmitTimeout ?? 0}</div></div>
      <div class="card"><div class="label">Submit 延迟 (P50 / P95 / P99)</div><div class="val" style="color:#fbbf24">${s?.submitLatency.p50 ?? 0} / ${s?.submitLatency.p95 ?? 0} / ${s?.submitLatency.p99 ?? 0} ms</div><div class="label" style="margin-top:6px">Min ${s?.submitLatency.min ?? 0} · Avg ${s?.submitLatency.avg ?? 0} · Max ${s?.submitLatency.max ?? 0} ms</div></div>
      <div class="card"><div class="label">回执送达率（按最终状态）</div><div class="val" style="color:#a78bfa">${percent(rates?.delivery)}</div><div class="label" style="margin-top:6px">送达 ${s?.totalReportsDelivered ?? 0} · 异常 ${s?.totalReportsFailed ?? 0} · 唯一 ${s?.totalReportsUnique ?? s?.totalReportsReceived ?? 0} · 重复 ${s?.totalReportsDuplicate ?? 0} · 冲突 ${s?.totalReportConflicts ?? 0} · 修正 ${s?.totalReportCorrections ?? 0} · 计费 ${s?.totalBilledCost ?? 0} · 待回收 ${s?.pendingReports ?? 0} · 迟到补记 ${s?.lateReports ?? 0} · 运行期均耗 ${s?.reportLatency?.count ? s.reportLatency.avg + 'ms' : '无数据'}</div></div>
      <div class="card"><div class="label">端到端成功率（按提交号码人次）</div><div class="val">${percent(rates?.end)}</div><div class="label">回执回收率（按返回标识） ${percent(rates?.recovery)}</div></div>
    </div>

    <div class="section">
      <h2>TPS 吞吐趋势</h2>
      ${buildSvgLineChart(snapshots)}
    </div>

    ${buildLatencyBucketsHtml('Submit 响应各时间延迟分布', s?.submitLatency.buckets)}
    ${buildLatencyBucketsHtml('状态回执各时间延迟分布', s?.reportLatency.buckets)}

    ${
      s?.categoryMetrics && s.categoryMetrics.length > 0
        ? `<div class="section">
      <h2>分业务类型指标对比（批量 / 动参通知 / 验证码）</h2>
      <table>
        <thead><tr><th>类型</th><th>请求数</th><th>下发smsId</th><th>号码返回率</th><th>接口成功率</th><th>Submit Avg/P95/P99</th><th>状态率</th><th>10s / 30s到达率</th><th>重复率</th><th>冲突 / 修正</th><th>计费cost</th></tr></thead>
        <tbody>
          ${s.categoryMetrics
            .map(
              (c) =>
                `<tr><td>${escapeHtml(c.category)}</td><td>${c.requestsSent}</td><td>${c.returnedSmsIds}</td><td>${c.phoneReturnRate}%</td><td>${c.submitSuccessRate}%</td><td>${c.submitAvgMs} / ${c.submitP95Ms} / ${c.submitP99Ms} ms</td><td>${c.deliveryRate}%</td><td>${c.within10sRate}% / ${c.within30sRate}%</td><td>${c.duplicateRate}%</td><td>${c.reportConflicts ?? 0} / ${c.reportCorrections ?? 0}</td><td>${c.billedCost}</td></tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`
        : ''
    }

    ${
      s?.acceptanceChecks && s.acceptanceChecks.length > 0
        ? `<div class="section">
      <h2>压测方案合格标准自动验收</h2>
      <table>
        <thead><tr><th>验收项</th><th>标准阈值</th><th>实测结果</th><th>结论</th></tr></thead>
        <tbody>
          ${s.acceptanceChecks
            .map(
              (ck) =>
                `<tr><td>${escapeHtml(ck.name)}</td><td>${escapeHtml(ck.target)}</td><td>${escapeHtml(ck.actual)}</td><td style="font-weight:700;color:${ck.passed ? '#34d399' : '#f87171'}">${ck.passed ? 'PASS' : 'FAIL'}</td></tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`
        : ''
    }

    <div class="section">
      <h2>分通道统计</h2>
      <table>
        <thead><tr><th>通道名称</th><th>协议</th><th>逻辑短信</th><th>PDU提交</th><th>成功</th><th>失败</th><th>唯一回执</th><th>送达</th><th>回执失败</th></tr></thead>
        <tbody>
          ${(s?.channelMetrics ?? [])
            .map(
              (c) =>
                `<tr><td>${escapeHtml(c.channelName)}</td><td>${escapeHtml(c.protocol.toUpperCase())}</td><td>${c.logicalSent}</td><td>${c.pduSent}</td><td>${c.pduSuccess}</td><td>${c.pduFailed}</td><td>${c.reportsReceived}</td><td>${c.reportsDelivered}</td><td>${c.reportsFailed}</td></tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>

    <div class="section">
      <h2>SLA 判定与错误码分布</h2>
      ${
        s?.sla?.enabled
          ? `<p style="margin:0 0 12px;color:${s.sla.breached ? '#f87171' : '#34d399'};font-weight:600">SLA 结论：${s.sla.breached ? `未达标 (${escapeHtml(s.sla.reasons.join('；'))})` : '达标 (PASS)'}</p>`
          : ''
      }
      ${
        errEntries.length === 0
          ? '<p style="color:#34d399;margin:0">当前无错误码 (0 errors)</p>'
          : `<table><thead><tr><th>错误码</th><th style="text-align:right">次数</th><th style="text-align:right">占失败比例</th></tr></thead><tbody>${errEntries
              .sort((a, b) => b[1] - a[1])
              .map(
                ([k, v]) =>
                  `<tr><td>${escapeHtml(k)}</td><td style="text-align:right">${v}</td><td style="text-align:right">${totalErrCount > 0 ? ((v / totalErrCount) * 100).toFixed(2) : '0.00'}%</td></tr>`
              )
              .join('')}</tbody></table>`
      }
    </div>
    ${
      (run.failedSamples?.length ?? 0) > 0
        ? `<div class="section">
      <h2>运行期失败与异常回执样本明细 (${run.failedSamples!.length})</h2>
      <table>
        <thead><tr><th>时间</th><th>协议</th><th>类型</th><th>错误码</th><th>号码 / MsgID</th><th>说明</th></tr></thead>
        <tbody>
          ${run.failedSamples!
            .map(
              (f) =>
                `<tr><td>${escapeHtml(f.timestamp)}</td><td>${escapeHtml(f.protocol.toUpperCase())}</td><td>${escapeHtml(f.kind)}</td><td>${escapeHtml(f.code)}</td><td>${escapeHtml(f.phone || f.msgId || '-')}</td><td>${escapeHtml(f.message)}</td></tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`
        : ''
    }
  </div>
</body>
</html>`;
}
