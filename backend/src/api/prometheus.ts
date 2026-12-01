import type { LoadRunner } from '../engine/load-runner.js';
import type { MockManager } from '../mock/mock-manager.js';

export function formatPrometheusMetrics(deps: {
  mockManager: MockManager;
  loadRunner: LoadRunner;
}): string {
  const lines: string[] = [];

  lines.push('# HELP sms_lab_mock_gateway_up Mock gateway running state (1=up, 0=down)');
  lines.push('# TYPE sms_lab_mock_gateway_up gauge');
  for (const m of deps.mockManager.getStatuses()) {
    lines.push(
      `sms_lab_mock_gateway_up{protocol="${m.protocol}",port="${m.port}"} ${m.running ? 1 : 0}`
    );
  }

  lines.push('# HELP sms_lab_mock_received_total Total MT PDUs received by mock gateway');
  lines.push('# TYPE sms_lab_mock_received_total counter');
  for (const m of deps.mockManager.getStatuses()) {
    lines.push(
      `sms_lab_mock_received_total{protocol="${m.protocol}"} ${m.totalReceived}`
    );
  }

  lines.push('# HELP sms_lab_mock_reports_sent_total Total delivery reports sent by mock gateway');
  lines.push('# TYPE sms_lab_mock_reports_sent_total counter');
  for (const m of deps.mockManager.getStatuses()) {
    lines.push(
      `sms_lab_mock_reports_sent_total{protocol="${m.protocol}"} ${m.totalReportsSent}`
    );
  }

  const active = deps.loadRunner.getActiveState();
  lines.push('# HELP sms_lab_loadtest_running Whether a load test is currently running');
  lines.push('# TYPE sms_lab_loadtest_running gauge');
  lines.push(`sms_lab_loadtest_running ${active.running ? 1 : 0}`);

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
