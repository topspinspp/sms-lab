import type { MetricsSnapshot, TestRunRecord } from '@sms-lab/shared';

export interface RunDetailExport {
  run: TestRunRecord;
  snapshots: MetricsSnapshot[];
}

export function exportRunAsJson(detail: RunDetailExport): string {
  return JSON.stringify(detail, null, 2);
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
    lines.push('');
    lines.push('总逻辑短信,总PDU提交,提交成功,提交失败,提交成功率(%),回执接收,回执送达,回执送达率(%),Submit_P50(ms),Submit_P95(ms),Submit_P99(ms),回执平均耗时(ms)');
    lines.push(
      [
        s.totalLogicalSent,
        s.totalPduSent,
        s.totalPduSuccess,
        s.totalPduFailed,
        s.submitSuccessRate,
        s.totalReportsReceived,
        s.totalReportsDelivered,
        s.reportDeliveryRate,
        s.submitLatency.p50,
        s.submitLatency.p95,
        s.submitLatency.p99,
        s.reportLatency.avg,
      ]
        .map(escapeCsv)
        .join(',')
    );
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

export function exportRunAsHtml(detail: RunDetailExport): string {
  const { run, snapshots } = detail;
  const s = run.summary;
  const errEntries = Object.entries(s?.errorCodes ?? {});

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>SMS-Lab 压测报告 - ${escapeHtml(run.name)}</title>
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
    <h1>SMS-Lab 三大运营商短信协议压测报告</h1>
    <div class="meta">任务名称：${escapeHtml(run.name)} &nbsp;|&nbsp; ID：${escapeHtml(run.id)} &nbsp;|&nbsp; 状态：${escapeHtml(run.status)} &nbsp;|&nbsp; 时间：${escapeHtml(run.startedAt)} ~ ${escapeHtml(run.finishedAt ?? '')}</div>

    <div class="grid">
      <div class="card"><div class="label">总 PDU 提交 / 逻辑短信</div><div class="val">${s?.totalPduSent ?? 0} / ${s?.totalLogicalSent ?? 0}</div></div>
      <div class="card"><div class="label">提交成功率</div><div class="val" style="color:#34d399">${s?.submitSuccessRate ?? 100}%</div></div>
      <div class="card"><div class="label">Submit P95 / P99 延迟</div><div class="val" style="color:#fbbf24">${s?.submitLatency.p95 ?? 0} / ${s?.submitLatency.p99 ?? 0} ms</div></div>
      <div class="card"><div class="label">回执送达率 (${s?.totalReportsReceived ?? 0}条)</div><div class="val" style="color:#a78bfa">${s?.reportDeliveryRate ?? 100}%</div></div>
    </div>

    <div class="section">
      <h2>TPS 吞吐趋势</h2>
      ${buildSvgLineChart(snapshots)}
    </div>

    <div class="section">
      <h2>分通道统计</h2>
      <table>
        <thead><tr><th>通道名称</th><th>协议</th><th>逻辑短信</th><th>PDU提交</th><th>成功</th><th>失败</th><th>回执数</th></tr></thead>
        <tbody>
          ${(s?.channelMetrics ?? [])
            .map(
              (c) =>
                `<tr><td>${escapeHtml(c.channelName)}</td><td>${escapeHtml(c.protocol.toUpperCase())}</td><td>${c.logicalSent}</td><td>${c.pduSent}</td><td>${c.pduSuccess}</td><td>${c.pduFailed}</td><td>${c.reportsReceived}</td></tr>`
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
          ? '<p style="color:#34d399;margin:0">全程无错误码产生 (0 errors)</p>'
          : `<table><thead><tr><th>错误码</th><th>次数</th></tr></thead><tbody>${errEntries
              .map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${v}</td></tr>`)
              .join('')}</tbody></table>`
      }
    </div>
    ${
      (run.failedSamples?.length ?? 0) > 0
        ? `<div class="section">
      <h2>失败与异常回执样本明细 (${run.failedSamples!.length})</h2>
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
