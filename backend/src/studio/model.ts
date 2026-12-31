import { z } from 'zod';
import { createHash } from 'node:crypto';
import type {
  Dossier,
  ReportPage,
  ReportBlock,
  MetricsSnapshot,
  TestRunRecord,
  LatencyStats,
} from '@sms-lab/shared';
import { outcomes, businessFunnel } from '@sms-lab/shared';
import { rankedErrors } from './outcomes.js';
import type { Review } from './review.js';

const label = (n: number) =>
  z
    .string()
    .trim()
    .max(n)
    .refine(
      (s) => !/[\x00-\x1f]|\d{11}|https?:|@|(?:密码|token|password|secret)\s*[=:：]/i.test(s),
      '交付字段请去除号码、链接或凭据',
    );
export const options = z.object({
  project: label(22).default('短信平台性能验证'),
  client: label(22).default('内部评审'),
  author: label(20).default('测试组'),
  reviewer: label(16).default('待签署'),
  revision: label(12).default('V1.0'),
  classification: z.enum(['内部', '客户保密', '公开样例']).default('内部'),
  environment: label(70).default(''),
  scope: label(90).default(''),
  topology: label(72).default(''),
  notes: label(110).default(''),
  version: label(32).default(''),
  minRate: z.number().min(0).max(100).optional(),
  maxP99: z.number().positive().optional(),
  minReceipt: z.number().min(0).max(100).optional(),
  minTps: z.number().positive().optional(),
  minDelivery: z.number().min(0).max(100).optional(),
  minEndToEnd: z.number().min(0).max(100).optional(),
  minMo: z.number().min(0).max(100).optional(),
  baseline: z.string().optional(),
});
type Detail = { run: TestRunRecord; snapshots: MetricsSnapshot[] };
export const stamp = (s?: string) =>
  s ? new Date(Date.parse(s) + 28800000).toISOString().slice(0, 19).replace('T', ' ') : '未记录';
const fmt = (n?: number | null, u = '', d = 0) =>
  n == null || !Number.isFinite(n) ? '无数据' : n.toLocaleString('en-US', { maximumFractionDigits: d }) + u;
const div = (x: number, y: number) => (y > 0 ? x / y : undefined);
const pct = (x: number, y: number) => div(100 * x, y);
const table = (title: string, widths: number[], ...rows: string[][]): ReportBlock => ({
  kind: 'table',
  title,
  widths,
  rows,
});
const note = (title: string, text: string): ReportBlock => ({ kind: 'note', title, text });
const page = (section: string, title: string, intro: string, ...blocks: ReportBlock[]): ReportPage => ({
  section,
  title,
  intro,
  blocks,
});
const metrics = (s: MetricsSnapshot, result: ReturnType<typeof outcomes>) => {
  return [
    pct(s.totalPduSuccess, s.totalPduSent),
    !s.submitLatency?.count || !s.totalPduSuccess ? undefined : s.submitLatency.p99,
    result.recovery,
    div(s.totalPduSent * 1000, s.elapsedMs),
    result.delivery,
    result.end,
  ];
};
export function dossier(
  detail: Detail,
  o: z.infer<typeof options>,
  audit: Review,
  baseline?: TestRunRecord,
  resources?: string,
  network?: string,
  mo?: string,
  batch?: { received: number; count: number; duplicates: number },
  issuedAt?: string,
): Dossier {
  const { run, snapshots } = detail,
    c = run.config,
    s = run.summary;
  if (!s || !run.finishedAt) throw Error('请选择有最终统计的已结束任务');
  const flow = outcomes(s, !!c.enableReportTracking);
  const measured = metrics(s, flow);
  const [rate, p99, , tps] = measured;
  const last = snapshots.at(-1);
  const complete =
    last && last.elapsedMs != null && last.elapsedMs === s.elapsedMs && last.totalPduSent === s.totalPduSent;
  const f = (n?: number) => fmt(n);
  const fraction = (n?: number, d?: number) => f(n) + ' / ' + f(d);
  const observed = (n?: number) => (flow.received ? f(n) : '无数据');
  const gaps = [
    !complete && '结束快照',
    !resources && '服务器资源',
    !network && '网络分段',
    !s.reportLatency?.count && '回执时延',
    !batch && '专项上行',
    !audit.total && '外部清单',
    s.totalSubmittedPhones == null && '提交号码人次',
    s.totalReturnedSmsIds == null && '返回标识数',
    (!flow.received || s.totalReportsUnique == null) && '去重回执',
  ].filter(Boolean);
  const sla = c.sla?.enabled ? c.sla : undefined;
  const values = [...measured, batch ? pct(batch.received, batch.count) : undefined],
    goals = [
      o.minRate ?? sla?.minSuccessRatePct,
      o.maxP99 ?? sla?.maxP99LatencyMs,
      o.minReceipt,
      o.minTps,
      o.minDelivery,
      o.minEndToEnd,
      o.minMo,
    ];
  const units = ['%', ' ms', '%', ' PDU/s', '%', '%', '%'],
    names = [
      '提交成功率',
      '提交 P99',
      '回执回收率',
      '全程平均提交',
      '回执送达率',
      '端到端成功率',
      '专项上行接收率',
    ];
  const checks = values.map((v, i) => {
    const g = goals[i];
    return [
      names[i],
      g == null ? '未约定' : (i === 1 ? '<= ' : '>= ') + fmt(g, units[i], 3),
      fmt(v, units[i], 3),
      g == null ? '观察项' : v == null ? '缺证' : (i === 1 ? v <= g : v >= g) ? '达标' : '未达标',
    ];
  });
  const failed = checks.filter((r) => r[3] === '未达标'),
    unknown = checks.some((r) => r[3] === '缺证');
  const verdict =
    run.status !== 'completed' || !s.totalPduSent
      ? '未完成验收'
      : failed.length || s.sla?.breached || audit.differences
        ? '存在偏差'
        : unknown || flow.mismatch || s.pendingReports || audit.missing
          ? '待核验'
          : goals.some((g) => g != null)
            ? '约定项达标'
            : '仅供观察';
  const date = issuedAt ?? stamp(new Date().toISOString()),
    source = /^run-\d{13}-[a-f0-9]{6,16}$/.test(run.id)
      ? run.id
      : 'REF-' + createHash('sha256').update(run.id).digest('hex').slice(0, 16);
  const id =
    'LAB-' +
    createHash('sha256')
      .update(
        JSON.stringify([
          'delivery-v2',
          run.id,
          run.status,
          run.config,
          run.finishedAt,
          last,
          batch,
          s,
          snapshots.map((t) => [t.elapsedMs, t.pduTps, t.reportTps]),
          o,
          audit,
          resources,
          network,
          mo,
          baseline?.id,
          baseline?.config,
          baseline?.summary,
        ]),
      )
      .digest('hex')
      .slice(0, 12)
      .toUpperCase();
  const warn = [
    ...(flow.mismatch ? ['回执与提交计数不一致，相关比率待核验'] : []),
    ...failed.map((r) => r[0] + ' ' + r[2] + '，目标 ' + r[1]),
    ...(s.sla?.breached ? ['运行期触发 SLA'] : []),
    ...(s.pendingReports ? [fmt(s.pendingReports) + ' 条回执待定'] : []),
    ...(audit.differences ? [audit.differences + ' 条业务差异'] : []),
    ...(audit.missing ? ['清单中 ' + audit.missing + ' 条未找到本地记录'] : []),
    ...(unknown ? ['有约定指标缺少样本'] : []),
  ];
  const intro = warn.length
    ? warn.join('。') + '。'
    : verdict === '约定项达标'
      ? '本轮已配置的验收指标全部达标。结论仅适用于本次记录的负载、环境及观测区间。'
      : '本轮数据可用于分析。正式验收需要已完成的任务、有效样本和明确的指标目标。';
  const ch = s.channelMetrics || [],
    protocols = [...new Set(ch.map((v) => v.protocol.replace('http_', '').toUpperCase()))].join(' / ');
  const pages = [
    page(
      'DECISION',
      '验收摘要',
      intro,
      {
        kind: 'kpi',
        cells: [
          ['提交总量 · PDU', fmt(s.totalPduSent)],
          ['提交成功率', fmt(rate, '%', 2)],
          ['回执回收率', fmt(flow.recovery, '%', 2)],
          ['端到端成功率', fmt(flow.end, '%', 2)],
        ],
      },
      note(
        '结果解读',
        '端到端按最终送达 / 提交号码人次计算（' +
          fraction(flow.received ? s.totalReportsDelivered : undefined, s.totalSubmittedPhones) +
          '）。回收率只按去重回执 / 返回标识计算（' +
          fraction(flow.received ? s.totalReportsUnique : undefined, s.totalReturnedSmsIds) +
          '），不覆盖未返回标识的提交。' +
          (s.lateReports ? '含迟到补记 ' + f(s.lateReports) + ' 条。' : ''),
      ),
      table('验收矩阵', [30, 25, 26, 19], ['验收项', '目标', '实测', '判定'], ...checks),
      note(
        '范围与目标',
        o.scope || '验证短信提交、应答时延与状态回收。仅对表中有目标且有证据的指标作出判定。',
      ),
      note(
        '判定说明',
        '交付目标优先采用本次填写值，未填的提交成功率和 P99 沿用任务启用的 SLA。按原始精度比较，展示值经四舍五入。运行期 SLA ' +
          (s.sla?.enabled ? (s.sla.breached ? '曾触发。' : '未触发。') : '未启用。'),
      ),
      note(
        '数据完整性',
        gaps.length
          ? '未取得' + gaps.join('、') + '。缺失项不能按零值判定，详见第 03 至 05 节。'
          : '已取得结束快照、回执时延、资源、网络、上行和核对清单。各项覆盖范围见第 03 至 05 节。',
      ),
    ),
    page(
      'METHOD',
      '测试条件与方法',
      '本页参数来自保存的任务配置。环境、被测版本与链路描述由编制人提供。时间统一为北京时间 UTC+8。',
      table(
        '执行记录',
        [31, 69],
        ['项目', '实际记录'],
        ['测试区间', stamp(run.startedAt) + ' 至 ' + stamp(run.finishedAt)],
        ['任务标识', source],
        ['协议与通道', (protocols || '未记录') + ' · ' + c.channelIds.length + ' 个通道'],
        ['任务状态 / 统计时长', run.status + ' / ' + fmt(s.elapsedMs / 1000, ' 秒', 2)],
        ['执行 / 负载模式', (c.executionMode || 'standard') + ' / ' + (c.loadMode || '未记录')],
        [
          '配置负载',
          c.loadMode === 'step'
            ? f(c.stepStartQps) +
              ' 至 ' +
              f(c.stepMaxQps) +
              '，每 ' +
              f(c.stepIntervalSec) +
              ' 秒增加 ' +
              f(c.stepIncrementQps)
            : c.loadMode === 'burst'
              ? f(c.burstBaseQps) + ' / ' + f(c.burstPeakQps) + '，周期 ' + f(c.burstCycleSec) + ' 秒'
              : c.loadMode === 'stages'
                ? (c.stages?.length || 0) + ' 段自定义曲线'
                : fmt(c.targetQps) + ' ' + (c.rateLimitUnit || 'logical') + '/s',
        ],
        [
          '并发 / 窗口 / 每批号码',
          (c.useChannelConnections ? '按通道' : fmt(c.connectionsPerChannel)) +
            ' / ' +
            f(c.windowSize) +
            ' / ' +
            (c.batchPhonesPerSubmit || 1),
        ],
        ['编码 / 场景数', (c.encodingMode || '未记录') + ' / ' + f(c.scenarios?.length)],
        ['回执跟踪', c.enableReportTracking ? '已开启，排空超时 ' + f(c.drainTimeoutSec) + ' 秒' : '未开启'],
      ),
      note('环境与版本', (o.version || '版本未提供') + '  /  ' + (o.environment || '环境未提供')),
      note('测试链路', o.topology || '未提供拓扑。不能据此区分网关、网络或运营商环节的责任。'),
      note(
        '测量边界',
        'PDU 按协议提交请求统计，逻辑短信可能拆分，批量请求可含多个号码。全程平均提交量按提交总量除以统计时长计算，包含排空时间。',
      ),
    ),
  ];
  const latency = (name: string, l?: LatencyStats): string[] => [
    name,
    ...(['avg', 'p50', 'p95', 'p99', 'max'] as const).map((k) => fmt(l?.count ? l[k] : undefined, '', 2)),
  ];
  const series = (key: 'pduTps' | 'reportTps') => snapshots.map((v) => v[key]);
  const step = Math.max(1, Math.ceil(snapshots.length / 32)),
    a = series('pduTps'),
    b = series('reportTps');
  const points = Array.from({ length: Math.ceil(a.length / step) }, (_, i) => {
    const off = i * step;
    const avg = (x: number[]) =>
      x.slice(off, off + step).reduce((p, n) => p + n, 0) / Math.min(step, x.length - off);
    return [snapshots[off].elapsedMs / 1000, avg(a), avg(b)];
  });
  pages.push(
    page(
      'PERFORMANCE',
      '吞吐与时延',
      '全程平均 ' +
        fmt(tps, ' PDU/s', 2) +
        '，提交峰值 ' +
        fmt(s.peakPduTps, ' PDU/s', 1) +
        '，回执峰值 ' +
        fmt(s.peakReportTps, ' 条/s', 1) +
        '。共保存 ' +
        fmt(snapshots.length) +
        ' 个时点。',
      points.length
        ? { kind: 'chart', title: '运行期提交与回执趋势', points, unit: '秒' }
        : note('趋势缺失', '该任务未保留时序快照。'),
      note(
        '读图说明',
        '横轴为相对任务开始的秒数，纵轴为每秒速率。每 ' +
          step +
          ' 个快照取均值，末组按实际样本计算。峰值取自任务汇总。' +
          (s.lateReports ? '迟到补记不回填曲线或时延，请对照第 04 节。' : ''),
      ),
      table(
        '时延分布  /  ms',
        [23, 15, 15, 15, 15, 17],
        ['观察位置', '平均', 'P50', 'P95', 'P99', '最大'],
        latency('提交应答', s.totalPduSent ? s.submitLatency : undefined),
        latency('状态回收', s.totalReportsReceived ? s.reportLatency : undefined),
        latency('端到端', s.e2eReportLatency),
      ),
      note('资源采样', resources || '测试窗口内未采集被测服务器指标，无法判断资源瓶颈。'),
      note('网络分段', network || '无关联分段样本。提交耗时包含请求处理时间，不能视为网络往返时间。'),
    ),
  );

  const change = (name: string, before?: number, after?: number) => {
    const delta = before != null && after != null ? after - before : undefined;
    return [name, f(before), f(after), (delta != null && delta > 0 ? '+' : '') + f(delta)];
  };
  const prior = last && (c.enableReportTracking || last.totalReportsReceived) ? last : undefined;
  const late =
    s.lateReports ??
    (complete && prior?.totalReportsUnique != null && prior.totalReportsUnique === s.totalReportsUnique
      ? 0
      : undefined);
  pages.push(
    page(
      'OUTCOMES',
      '业务漏斗与补记对照',
      '按号码人次计算，批量请求逐个号码计入，长短信按实际提交分段计入。同一回执重复推送不增加送达数或计费单位。',
      businessFunnel(s, flow),
      note(
        '分母与边界',
        flow.mismatch
          ? '各阶段计数不一致，已隐藏异常比例。请核对原始提交和回执。'
          : !flow.received
            ? '未开启回执跟踪且无回执证据，不能判断最终送达。'
            : '回执送达率仅统计已有最终状态的回执。未确认送达的号码人次包括未返回标识、待回执和最终失败，不能全部认定为发送失败。',
      ),
      table(
        '运行快照与导出汇总',
        [28, 25, 23, 24],
        ['指标', complete ? '结束快照' : '末次采样', '导出汇总', '变化量'],
        change('去重回执', prior?.totalReportsUnique, flow.received ? s.totalReportsUnique : undefined),
        change('最终送达', prior?.totalReportsDelivered, flow.received ? s.totalReportsDelivered : undefined),
        change('最终失败', prior?.totalReportsFailed, flow.received ? s.totalReportsFailed : undefined),
        change('待回执', prior?.pendingReports, flow.received ? s.pendingReports : undefined),
        change('重复推送', prior?.totalReportsDuplicate, flow.received ? s.totalReportsDuplicate : undefined),
        change('计费单位', prior?.totalBilledCost, flow.received ? s.totalBilledCost : undefined),
      ),
      note(
        '补记与修正',
        (last
          ? '末次采样位于任务开始后 ' + fmt(last.elapsedMs / 1000, ' 秒', 3) + '。'
          : '无快照，无法还原运行期计数。') +
          (last && !complete ? '末次采样未覆盖结束时点，变化量含运行期增量。' : '') +
          '迟到补记 ' +
          observed(late) +
          '，状态修正 ' +
          observed(s.totalReportCorrections) +
          '。' +
          (s.lastReceiptAt ? '最近回执时间 ' + stamp(s.lastReceiptAt) + '。' : '') +
          '补记和状态覆盖按最终结果汇总，不能据此还原回执时延。',
      ),
    ),
    page(
      'INTEGRITY',
      '回执与业务核验',
      '按任务归属统计。重推可能改变最终状态，重复命中不增加唯一回执数。导出后收到的迟到回执需要重新生成报告。',
      table(
        '业务流水',
        [29, 20, 31, 20],
        ['指标', '数量', '指标', '数量'],
        ['提交成功', f(s.totalPduSuccess), '提交失败', f(s.totalPduFailed)],
        ['提交超时', f(s.totalSubmitTimeout), '返回标识', f(s.totalReturnedSmsIds)],
        ['回执总量', observed(s.totalReportsReceived), '唯一回执', observed(s.totalReportsUnique)],
        ['最终送达', observed(s.totalReportsDelivered), '最终失败', observed(s.totalReportsFailed)],
        ['重复', observed(s.totalReportsDuplicate), '待回执', observed(s.pendingReports)],
        ['状态冲突', observed(s.totalReportConflicts), '状态修正', observed(s.totalReportCorrections)],
        ['迟到补记', observed(late), '计费单位', observed(s.totalBilledCost)],
      ),
      ...(!audit.total
        ? []
        : [
            table(
              '外部清单核对',
              [28, 22, 28, 22],
              ['证据', '数量', '结果', '数量'],
              ['导入业务键', f(audit.total), '匹配回执键', f(audit.matched)],
              ['缺少本地记录', f(audit.missing), '存在差异', f(audit.differences)],
              ['预期状态已核', f(audit.status), '路由已核', f(audit.route)],
              ['内容已核', f(audit.content), '计费已核', f(audit.billing)],
            ),
          ]),
      note(
        '证据边界',
        audit.total
          ? '按通道、消息标识与号码精确匹配。各核对项只统计提供了双方证据的记录。应收与实收差额（实收减应收）为 ' +
              (audit.fees
                ? fmt(audit.delta / 10000, ' 元', 4) + '，可比 ' + audit.fees + ' 条。'
                : '无可比金额。')
          : '未导入外部核对清单，零条差异不代表计费、内容、路由或状态转换正确。计费单位不等于金额。',
      ),
      note('上行专项', mo || '未关联专项上行样本，不对上行送达作判定。'),
      ...(!audit.total
        ? [
            table(
              '历史样本覆盖',
              [25, 25, 50],
              ['证据', '覆盖情况', '可支持的分析'],
              [
                '运行快照',
                f(snapshots.length) + ' 个时点',
                complete ? '可对照结束时点和导出汇总' : '缺少结束时点，不能推算补记前计数',
              ],
              [
                '回执时延',
                f(s.reportLatency?.count),
                s.reportLatency?.count ? '仅限可关联的运行期样本' : '无时延样本，不能判断回收速度',
              ],
              [
                '服务器资源',
                resources ? '已采集' : '无数据',
                resources ? '按上报窗口核对资源峰值' : '无法定位 CPU、内存或磁盘瓶颈',
              ],
              [
                '网络分段',
                network ? '已采集' : '无数据',
                network ? '按阶段样本排查请求耗时' : '无法拆分网络与服务器处理耗时',
              ],
            ),
          ]
        : []),
    ),
  );
  const base = baseline?.summary;
  const baseMetrics = base && metrics(base, outcomes(base, !!baseline?.config.enableReportTracking));
  const comparable =
    baseline &&
    [
      'channelIds',
      'loadMode',
      'targetQps',
      'connectionsPerChannel',
      'windowSize',
      'executionMode',
      'scenarios',
      'batchPhonesPerSubmit',
      'rateLimitUnit',
      'durationSec',
      'totalMessages',
      'stages',
      'stepMaxQps',
      'burstPeakQps',
    ].every(
      (k) => JSON.stringify(c[k as keyof typeof c]) === JSON.stringify(baseline.config[k as keyof typeof c]),
    );
  const errors = rankedErrors(s.errorCodes || {});
  pages.push(
    page(
      'FOLLOW-UP',
      '风险与复测建议',
      errors.length
        ? '提交失败与回执失败分开统计。提交超时包含在提交失败内，重复推送不重复计算失败。'
        : '任务摘要未记录错误代码。协议返回成功仅代表请求被接受，业务结果需结合最终回执核对。',
      ...(errors.length
        ? [
            table(
              '主要错误代码 · 按次数排序',
              [37, 15, 48],
              ['协议与代码', '次数', '含义与核查方向'],
              ...errors,
            ),
          ]
        : []),
      baseMetrics
        ? table(
            '基线比较 · ' +
              stamp(baseline?.startedAt) +
              (comparable ? ' / 核心配置一致' : ' / 配置差异，仅供参考'),
            [25, 25, 25, 25],
            ['指标', '基线', '本次', '变化量'],
            ...values.slice(0, 6).map((v, i) => {
              const prev = baseMetrics[i];
              return [
                names[i],
                fmt(prev, units[i], 2),
                fmt(v, units[i], 2),
                fmt(
                  v != null && prev != null ? v - prev : undefined,
                  units[i] === '%' ? ' 个百分点' : units[i],
                  2,
                ),
              ];
            }),
          )
        : note(
            '基线比较',
            '未选择历史基线。建议在相同环境、并发参数和业务配比下重复测试，比较吞吐及尾部时延。',
          ),
      note(
        '建议动作',
        [
          errors.some(([key]) => key.endsWith('NET_ERR'))
            ? '核对网关受理清单和连接日志，避免重复补发。复测时同步采集网络分段与服务器资源。'
            : s.totalPduFailed || s.totalSubmitTimeout
              ? '按失败码拆分超时与业务拒绝，核对连接池和限流日志。'
              : '',
          s.pendingReports || s.totalReportsFailed
            ? '逐条追踪待回执及失败样本，核对状态转换规则与重推时间。'
            : '',
          audit.differences || audit.missing ? '导出核对差异，确认归属与费率后复核。' : '',
          p99 != null && goals[1] != null && p99 > goals[1]
            ? '降低并发复测，关联网络分段与服务端资源峰值。'
            : '',
        ]
          .filter(Boolean)
          .join('') ||
          '按相同数据种子重复执行，逐级提升负载并延长稳态观察。未经持续验证的峰值不可作为承诺容量。',
      ),
      note('评审意见', o.notes || '请复核测试边界、外部清单覆盖范围和验收阈值后签署。'),
      note(
        '数据追溯',
        'SMS Lab 1.15.0   /   ' +
          id +
          '   /   ' +
          date +
          ' UTC+8。编号依据任务摘要、交付参数与核对结果生成。',
      ),
      table(
        '评审签署',
        [24, 38, 38],
        ['角色', '责任人', '签字 / 日期'],
        ['编制', o.author, ''],
        ['复核', o.reviewer, ''],
        ['客户确认', '', ''],
      ),
    ),
  );
  for (let i = 0; i < ch.length; i += 14)
    pages.push(
      page(
        'APPENDIX',
        '通道明细',
        '通道按原始快照顺序匿名编号。下表为导出时通道统计，迟到补记及覆盖修正以第 05 节任务汇总为准。',
        table(
          '分通道统计',
          [12, 24, 16, 16, 16, 16],
          ['序号', '协议', '提交', '失败', '回执', '送达'],
          ...ch
            .slice(i, i + 14)
            .map((v, j) => [
              String(i + j + 1).padStart(2, '0'),
              v.protocol,
              f(v.pduSent),
              f(v.pduFailed),
              f(v.reportsReceived),
              f(v.reportsDelivered),
            ]),
        ),
        ...(i === 0 && ch.length <= 6
          ? [
              table(
                '统计口径与样本覆盖',
                [32, 68],
                ['项目', '定义或结果'],
                ['提交成功率', '成功应答 PDU 数 / 提交 PDU 数'],
                ['端到端成功率', '最终送达数 / 提交号码人次，含未获成功应答的提交'],
                ['回执回收率', '唯一回执数 / 返回消息标识数'],
                ['回执送达率', fmt(flow.delivery, '%', 3) + '，按已有最终状态的记录计算'],
                [
                  '业务清单覆盖',
                  fmt(audit.total ? pct(audit.matched, audit.local) : undefined, '%', 2) +
                    '，本地业务键 ' +
                    f(audit.local) +
                    ' 个，未列入清单 ' +
                    f(audit.unlisted) +
                    ' 个',
                ],
                ['分位时延', 'P99 表示约 99% 的样本时延不超过该值'],
                ['数据保留', '未采集、已清理或分母为零时显示无数据'],
              ),
            ]
          : []),
        note(
          '使用限制',
          '已排除号码、账号、短信正文、地址及原始报文。外发前请检查编制人填写的内容与保密级别。',
        ),
      ),
    );
  return {
    id,
    source,
    project: o.project,
    client: o.client,
    date,
    revision: o.revision,
    classification: o.classification,
    author: o.author,
    verdict,
    pages,
  };
}
