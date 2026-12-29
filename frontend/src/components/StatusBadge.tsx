import type { ProtocolType, TestRunStatus } from '@sms-lab/shared';

export const PROTOCOL_META: Record<
  ProtocolType,
  {
    label: string;
    carrier: string;
    color: string;
    tintCls: string;
  }
> = {
  cmpp2: {
    label: 'CMPP 2.0',
    carrier: '中国移动',
    color: '#0284C7',
    tintCls: 'border-[#0284C7]/30 bg-[#0284C7]/10 text-[#0284C7]',
  },
  cmpp3: {
    label: 'CMPP 3.0',
    carrier: '中国移动',
    color: '#2563EB',
    tintCls: 'border-[#2563EB]/30 bg-[#2563EB]/10 text-[#2563EB]',
  },
  sgip12: {
    label: 'SGIP 1.2',
    carrier: '中国联通',
    color: '#E11D48',
    tintCls: 'border-[#E11D48]/30 bg-[#E11D48]/10 text-[#E11D48]',
  },
  smgp3: {
    label: 'SMGP 3.0',
    carrier: '中国电信',
    color: '#059669',
    tintCls: 'border-[#059669]/30 bg-[#059669]/10 text-[#059669]',
  },
  smpp34: {
    label: 'SMPP 3.4',
    carrier: '国际通道',
    color: '#7C3AED',
    tintCls: 'border-[#7C3AED]/30 bg-[#7C3AED]/10 text-[#7C3AED]',
  },
  http_plain: {
    label: 'HTTP Plain', carrier: 'HTTP API', color: '#047857',
    tintCls: 'border-[#047857]/30 bg-[#047857]/10 text-[#047857]',
  },
  http_techown: {
    label: 'HTTP Techown', carrier: 'HTTP API', color: '#6D28D9',
    tintCls: 'border-[#6D28D9]/30 bg-[#6D28D9]/10 text-[#6D28D9]',
  },
  http_gw: {
    label: 'HTTP 网关',
    carrier: 'HTTP API',
    color: '#D97706',
    tintCls: 'border-[#D97706]/30 bg-[#D97706]/10 text-[#D97706]',
  },
  http_v3: {
    label: 'HTTP V3',
    carrier: '新短信平台',
    color: '#0891B2',
    tintCls: 'border-[#0891B2]/30 bg-[#0891B2]/10 text-[#0891B2]',
  },
};

export function ProtocolBadge({
  protocol,
  showCarrier = false,
  onDark = false,
}: {
  protocol: ProtocolType;
  showCarrier?: boolean;
  onDark?: boolean;
}) {
  const info = PROTOCOL_META[protocol];
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-[5px] border px-2 py-0.5 text-xs font-medium whitespace-nowrap ${
        onDark
          ? 'border-[#2B3748] bg-[#18202B] text-[#E6EDF5]'
          : 'border-line bg-well/70 text-ink'
      }`}
    >
      <span
        className="h-1.5 w-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: info.color }}
      />
      {showCarrier && (
        <span className={onDark ? 'text-[#94A3B8]' : 'text-ink-2'}>
          {info.carrier}
        </span>
      )}
      <span className="font-semibold tracking-tight tabular-nums">{info.label}</span>
    </span>
  );
}

const STATUS_STYLE: Record<
  TestRunStatus,
  { label: string; dotColor: string; lightCls: string; darkCls: string }
> = {
  running: {
    label: '压测运行中',
    dotColor: '#10B981',
    lightCls: 'border-ok/35 bg-ok/10 text-ok',
    darkCls: 'border-[#10B981]/35 bg-[#10B981]/15 text-[#6EE7B7]',
  },
  draining: {
    label: '回执回收中',
    dotColor: '#F59E0B',
    lightCls: 'border-warn/35 bg-warn/10 text-warn',
    darkCls: 'border-[#F59E0B]/35 bg-[#F59E0B]/15 text-[#FCD34D]',
  },
  completed: {
    label: '已完成',
    dotColor: '#2563EB',
    lightCls: 'border-brand/30 bg-brand/10 text-brand',
    darkCls: 'border-[#38BDF8]/30 bg-[#38BDF8]/12 text-[#7DD3FC]',
  },
  stopped: {
    label: '已停止',
    dotColor: '#64748B',
    lightCls: 'border-line-strong bg-well text-ink-2',
    darkCls: 'border-[#334155] bg-[#1E293B] text-[#CBD5E1]',
  },
  failed: {
    label: '异常结束',
    dotColor: '#E11D48',
    lightCls: 'border-danger/35 bg-danger/10 text-danger',
    darkCls: 'border-[#F87171]/35 bg-[#EF4444]/15 text-[#FCA5A5]',
  },
};

export function RunStatusBadge({
  status,
  onDark = false,
}: {
  status: TestRunStatus;
  onDark?: boolean;
}) {
  const info = STATUS_STYLE[status] ?? STATUS_STYLE.completed;
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-[5px] border px-2 py-0.5 text-xs font-medium whitespace-nowrap ${
        onDark ? info.darkCls : info.lightCls
      }`}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full ${status === 'running' ? 'animate-pulse' : ''}`}
        style={{ backgroundColor: info.dotColor }}
      />
      <span>{info.label}</span>
    </span>
  );
}
