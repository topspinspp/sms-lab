import type { LoadRunner } from '../engine/load-runner.js';
import type { MockManager } from '../mock/mock-manager.js';

function escapeLabelValue(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

export function formatPrometheusMetrics(deps: {
  mockManager: MockManager;
  loadRunner: LoadRunner;
}): string {
  const lines: string[] = [];
  const statuses = deps.mockManager.getStatuses();
  const stubLabels = (m: (typeof statuses)[number]) =>
    `id="${escapeLabelValue(m.id ?? m.protocol)}",protocol="${escapeLabelValue(m.protocol)}",port="${m.port}"`;

  lines.push('# HELP sms_lab_mock_gateway_up Mock gateway running state (1=up, 0=down)');
  lines.push('# TYPE sms_lab_mock_gateway_up gauge');
  for (const m of statuses) {
    lines.push(`sms_lab_mock_gateway_up{${stubLabels(m)}} ${m.running ? 1 : 0}`);
  }

  lines.push('# HELP sms_lab_mock_received_total Total MT PDUs received by mock gateway');
  lines.push('# TYPE sms_lab_mock_received_total counter');
  for (const m of statuses) {
    lines.push(`sms_lab_mock_received_total{${stubLabels(m)}} ${m.totalReceived}`);
  }

  lines.push('# HELP sms_lab_mock_reports_sent_total Total delivery reports sent by mock gateway');
  lines.push('# TYPE sms_lab_mock_reports_sent_total counter');
  for (const m of statuses) {
    lines.push(`sms_lab_mock_reports_sent_total{${stubLabels(m)}} ${m.totalReportsSent}`);
  }

  lines.push('# HELP sms_lab_stub_inbound_submit_tps Current inbound SUBMIT TPS per stub instance');
  lines.push('# TYPE sms_lab_stub_inbound_submit_tps gauge');
  for (const m of statuses) {
    lines.push(`sms_lab_stub_inbound_submit_tps{${stubLabels(m)}} ${m.inboundSubmitTps ?? 0}`);
  }

  lines.push('# HELP sms_lab_stub_outbound_report_tps Current outbound REPORT TPS per stub instance');
  lines.push('# TYPE sms_lab_stub_outbound_report_tps gauge');
  for (const m of statuses) {
    lines.push(`sms_lab_stub_outbound_report_tps{${stubLabels(m)}} ${m.outboundReportTps ?? 0}`);
  }

  lines.push('# HELP sms_lab_stub_report_resp_latency_avg_ms Average client RESP latency (ms) for pushed delivery reports');
  lines.push('# TYPE sms_lab_stub_report_resp_latency_avg_ms gauge');
  for (const m of statuses) {
    lines.push(`sms_lab_stub_report_resp_latency_avg_ms{${stubLabels(m)}} ${m.reportRespLatency?.avgMs ?? 0}`);
  }

  lines.push('# HELP sms_lab_stub_report_resp_latency_p95_ms P95 client RESP latency (ms) for pushed delivery reports');
  lines.push('# TYPE sms_lab_stub_report_resp_latency_p95_ms gauge');
  for (const m of statuses) {
    lines.push(`sms_lab_stub_report_resp_latency_p95_ms{${stubLabels(m)}} ${m.reportRespLatency?.p95Ms ?? 0}`);
  }

  lines.push('# HELP sms_lab_stub_report_resp_latency_max_ms Max client RESP latency (ms) for pushed delivery reports');
  lines.push('# TYPE sms_lab_stub_report_resp_latency_max_ms gauge');
  for (const m of statuses) {
    lines.push(`sms_lab_stub_report_resp_latency_max_ms{${stubLabels(m)}} ${m.reportRespLatency?.maxMs ?? 0}`);
  }

  lines.push('# HELP sms_lab_stub_report_resp_pending In-flight pushed delivery reports awaiting client RESP');
  lines.push('# TYPE sms_lab_stub_report_resp_pending gauge');
  for (const m of statuses) {
    lines.push(`sms_lab_stub_report_resp_pending{${stubLabels(m)}} ${m.reportRespPending ?? 0}`);
  }

  lines.push('# HELP sms_lab_stub_active_sessions Active client TCP sessions per stub instance');
  lines.push('# TYPE sms_lab_stub_active_sessions gauge');
  for (const m of statuses) {
    lines.push(`sms_lab_stub_active_sessions{${stubLabels(m)}} ${m.activeSessions}`);
  }

  lines.push('# HELP sms_lab_stub_throttled_total Total throttled requests per stub instance');
  lines.push('# TYPE sms_lab_stub_throttled_total counter');
  for (const m of statuses) {
    lines.push(`sms_lab_stub_throttled_total{${stubLabels(m)}} ${m.totalThrottled ?? 0}`);
  }

  lines.push('# HELP sms_lab_stub_dropped_total Total dropped timeout/report requests per stub instance');
  lines.push('# TYPE sms_lab_stub_dropped_total counter');
  for (const m of statuses) {
    lines.push(`sms_lab_stub_dropped_total{${stubLabels(m)}} ${m.totalDropped ?? 0}`);
  }

  lines.push('# HELP sms_lab_stub_backpressure_dropped_total Total frames dropped due to TCP write buffer backpressure');
  lines.push('# TYPE sms_lab_stub_backpressure_dropped_total counter');
  for (const m of statuses) {
    lines.push(
      `sms_lab_stub_backpressure_dropped_total{${stubLabels(m)}} ${m.totalBackpressureDropped ?? 0}`
    );
  }

  const active = deps.loadRunner.getActiveState({ includeSnapshots: false });
  lines.push('# HELP sms_lab_loadtest_running Whether a load test is currently running');
  lines.push('# TYPE sms_lab_loadtest_running gauge');
  lines.push(`sms_lab_loadtest_running ${active.running ? 1 : 0}`);

  lines.push('# HELP sms_lab_loadtest_active_runs Number of concurrently running load test jobs');
  lines.push('# TYPE sms_lab_loadtest_active_runs gauge');
  lines.push(`sms_lab_loadtest_active_runs ${active.runs.length}`);

  const telemetry = deps.mockManager.getTelemetry(1);
  if (telemetry.byAccount && telemetry.byAccount.length > 0) {
    lines.push('# HELP sms_lab_stub_account_inbound_tps Inbound SUBMIT TPS per SP account');
    lines.push('# TYPE sms_lab_stub_account_inbound_tps gauge');
    for (const acc of telemetry.byAccount) {
      lines.push(
        `sms_lab_stub_account_inbound_tps{account="${escapeLabelValue(acc.account)}"} ${acc.inboundTps}`
      );
    }
    lines.push('# HELP sms_lab_stub_account_received_total Total MT PDUs received per SP account');
    lines.push('# TYPE sms_lab_stub_account_received_total counter');
    for (const acc of telemetry.byAccount) {
      lines.push(
        `sms_lab_stub_account_received_total{account="${escapeLabelValue(acc.account)}"} ${acc.received}`
      );
    }
  }

  const s = active.latestSnapshot;
  if (s) {
    lines.push('# HELP sms_lab_active_pdu_tps Current PDU submit rate per second');
    lines.push('# TYPE sms_lab_active_pdu_tps gauge');
    lines.push(`sms_lab_active_pdu_tps ${s.pduTps}`);

    lines.push('# HELP sms_lab_active_logical_tps Current logical SMS rate per second');
    lines.push('# TYPE sms_lab_active_logical_tps gauge');
    lines.push(`sms_lab_active_logical_tps ${s.logicalTps}`);

    lines.push('# HELP sms_lab_active_submit_success_rate Current submit success rate percentage');
    lines.push('# TYPE sms_lab_active_submit_success_rate gauge');
    lines.push(`sms_lab_active_submit_success_rate ${s.submitSuccessRate}`);

    lines.push('# HELP sms_lab_active_submit_p95_ms Current submit P95 latency in ms');
    lines.push('# TYPE sms_lab_active_submit_p95_ms gauge');
    lines.push(`sms_lab_active_submit_p95_ms ${s.submitLatency.p95}`);

    lines.push('# HELP sms_lab_active_submit_p99_ms Current submit P99 latency in ms');
    lines.push('# TYPE sms_lab_active_submit_p99_ms gauge');
    lines.push(`sms_lab_active_submit_p99_ms ${s.submitLatency.p99}`);

    lines.push('# HELP sms_lab_active_total_pdu_sent Total PDUs sent in active run');
    lines.push('# TYPE sms_lab_active_total_pdu_sent counter');
    lines.push(`sms_lab_active_total_pdu_sent ${s.totalPduSent}`);

    lines.push('# HELP sms_lab_active_total_reports_delivered Total DELIVRD reports in active run');
    lines.push('# TYPE sms_lab_active_total_reports_delivered counter');
    lines.push(`sms_lab_active_total_reports_delivered ${s.totalReportsDelivered}`);
  }

  return lines.join('\n') + '\n';
}
