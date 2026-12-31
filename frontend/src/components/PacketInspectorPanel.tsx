import { useState } from 'react';
import type { CapturedPacket, PacketField } from '@sms-lab/shared';
import { useReveal } from './SecretField.tsx';
import { Copy, Maximize2, Minimize2 } from 'lucide-react';
import { ProtocolBadge } from './StatusBadge.tsx';
import { useToast } from './Toast.tsx';

function decodeHex(raw: string, mode: string) {
  const source = new TextDecoder().decode(
    Uint8Array.from(raw.replace(/\s/g, '').match(/[\da-f]{2}/gi) ?? [], (v) => parseInt(v, 16))
  );
  if (mode === 'url') {
    try {
      return decodeURIComponent(source.replace(/\+/g, ' '));
    } catch {
      return '无法解码 URL 参数';
    }
  }
  try {
    return JSON.stringify(JSON.parse(source), null, 2);
  } catch {
    return source;
  }
}
function formatHexLines(
  rawHex: string
): Array<{ offset: string; hex: string; ascii: string }> {
  const clean = rawHex.replace(/\s+/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i += 2) {
    bytes.push(Number.parseInt(clean.slice(i, i + 2), 16));
  }
  const lines: Array<{ offset: string; hex: string; ascii: string }> = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const slice = bytes.slice(i, i + 16);
    const hexPart = slice
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ')
      .padEnd(47, ' ');
    const asciiPart = slice
      .map((b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.'))
      .join('');
    lines.push({
      offset: i.toString(16).padStart(4, '0'),
      hex: hexPart,
      ascii: asciiPart,
    });
  }
  return lines;
}

function FieldTreeRows({
  field,
  depth = 0,
}: {
  field: PacketField;
  depth?: number;
}) {
  return (
    <>
      <tr className="border-b border-scope-line/70 hover:bg-scope-hover">
        <td
          className="py-1.5 pr-3 font-mono text-xs text-scope-sky"
          style={{ paddingLeft: `${depth * 14 + 10}px` }}
        >
          {depth > 0 ? '└─ ' : ''}
          {field.name}
        </td>
        <td className="px-2 py-1.5 font-mono text-xs text-scope-ink-3 tabular-nums">
          {field.length > 0 ? `${field.length}B` : '-'}
        </td>
        <td className="px-2 py-1.5 font-mono text-xs text-scope-ink break-all">
          {String(field.value)}
        </td>
        <td className="px-2 py-1.5 font-mono text-[11px] text-scope-ink-3 break-all max-w-[160px]">
          {field.rawHex || '-'}
        </td>
      </tr>
      {field.children?.map((ch, idx) => (
        <FieldTreeRows key={`${field.name}-${idx}`} field={ch} depth={depth + 1} />
      ))}
    </>
  );
}

// HTTP packets may include authentication headers or tokens, even outside login.
export function hasCredentials(packet: CapturedPacket) {
  return (
    /SUBMIT|DELIVER|REPORT|SMS|_MO\b/i.test(packet.commandName) ||
    /^http/i.test(packet.protocol) ||
    /(?:^|_)(?:BIND|CONNECT|LOGIN|AUTH)(?:_|$)/i.test(packet.commandName)
  );
}

export function PacketInspectorPanel({related=[],select,
  packet,
  expanded = false,
  onToggleExpand,
}: {
  related?:CapturedPacket[];select?:(id:string)=>void;packet: CapturedPacket | null;
  expanded?: boolean;
  onToggleExpand?: () => void;
}) {
  const { pushToast } = useToast();
  const [compare,setCompare]=useState('');
 const [decode,mode]=useState('hex');
 const { visible, setVisible } = useReveal(packet?.id);

  if (!packet) {
    return (
      <div className="scope-surface flex h-full min-h-[500px] flex-col items-center justify-center rounded-[12px] border border-scope-line bg-scope p-8 text-center">
        <p className="text-sm font-semibold text-scope-ink">未选择协议报文</p>
        <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-scope-ink-3">
          在左侧报文流中点击任意帧（支持键盘 ↑/↓ 切换），此处将展示字段解码树与原始十六进制转储。
        </p>
      </div>
    );
  }

  const sensitive = hasCredentials(packet);
  const masked = sensitive && !visible;
  const hexLines = masked ? [] : formatHexLines(packet.rawHex);

  const pair = related.find((p) => p.id === compare);
  const fields = (p: CapturedPacket) => new Map(p.fields.map((f) => [f.name, String(f.value)]));
  const handleCopyHex = async () => {
    try {
      await navigator.clipboard.writeText(packet.rawHex);
      pushToast('success', `已复制 ${packet.commandName} 原始 Hex (${packet.length}B)`);
    } catch {
      pushToast('error', '无法访问剪贴板');
    }
  };

  return (
    <div className="scope-surface flex h-full flex-col overflow-hidden rounded-[12px] border border-scope-line bg-scope text-scope-ink">
      {/* Scope Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-scope-line bg-scope-bar px-4 py-3">
        <div className="flex items-center gap-2.5">
          <ProtocolBadge protocol={packet.protocol} />
          <span className="font-mono text-sm font-semibold text-scope-ink">
            {packet.commandName}
          </span>
        </div>
        <div className="flex items-center gap-2.5 font-mono text-xs text-scope-ink-3 tabular-nums">
          <span>Seq {packet.sequenceId}</span>
          <span>{packet.length} bytes</span>
          <span className="hidden sm:inline">
            {packet.source === 'client' ? '客户端' : 'Mock网关'}{' '}
            {packet.direction === 'outbound' ? '发送' : '接收'}
          </span>
          {sensitive && (
            <button type="button" className="rounded border border-scope-line px-2 py-1 text-scope-sky"
              aria-pressed={visible} onClick={() => setVisible(!visible)}>
              {visible ? '隐藏报文' : '显示敏感报文'}
            </button>
          )}
          <button
            disabled={masked}
            onClick={handleCopyHex}
            className="inline-flex h-7 items-center gap-1 rounded-[4px] border border-scope-line bg-scope px-2 text-[11px] text-scope-ink-2 transition-colors hover:border-scope-sky hover:text-scope-ink"
          >
            <Copy className="h-3 w-3" />
            <span>复制 Hex</span>
          </button>
          {onToggleExpand && (
            <button
              onClick={onToggleExpand}
              title={expanded ? '恢复分屏' : '宽屏展开'}
              className="inline-flex h-7 items-center gap-1 rounded-[4px] border border-scope-line bg-scope px-2 text-[11px] text-scope-ink-2 transition-colors hover:border-scope-sky hover:text-scope-ink"
            >
              {expanded ? (
                <>
                  <Minimize2 className="h-3 w-3" />
                  <span>恢复分屏</span>
                </>
              ) : (
                <>
                  <Maximize2 className="h-3 w-3" />
                  <span>宽屏展开</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>

      <div className="scope-scroll flex-1 space-y-5 overflow-y-auto p-4">
        <div className="rounded-[4px] border border-scope-line bg-scope-bar px-3 py-2 text-xs text-scope-ink-2">
          {masked ? '报文可能包含鉴权凭据，已隐藏字段和原始字节。手动显示后 15 秒自动隐藏。' : packet.summary}
        </div>

<section className="space-y-2 text-xs">
<strong>关联候选 · {related.length}</strong>
<p>同通道同侧的消息 ID 或相邻请求应答序号，仅当前筛选的抓包缓存。</p>
{related.map(p=><div key={p.id} className="flex flex-wrap gap-2"><button className="text-scope-sky" onClick={()=>select?.(p.id)}>{new Date(p.timestamp).toLocaleTimeString()} · {p.commandName} · #{p.sequenceId}</button>
<button className="underline" aria-pressed={compare===p.id} onClick={()=>setCompare(compare===p.id?'':p.id)}>{compare===p.id?'取消对比':'字段对比'}</button></div>)}
{pair&&<div className="break-all">{Array.from(new Set([...fields(packet).keys(),...fields(pair).keys()])).map(name=>{
 const a=fields(packet).get(name),b=fields(pair).get(name);
 return a===b?null:<p key={name}>{name} · {masked||hasCredentials(pair)?'值不同（隐藏）':(a??'—')+' → '+(b??'—')}</p>
})}<p>原始字节{packet.rawHex===pair.rawHex?'一致':'不同'} · {packet.length} / {pair.length} B</p></div>}
{!masked&&<><label>报文解码 <select className="bg-scope-bar p-1" value={decode} onChange={e=>mode(e.target.value)}><option value="hex">Hex</option><option value="utf">UTF-8 / JSON</option><option value="url">URL 参数</option></select></label>
{decode!=='hex'&&<pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all">{decodeHex(packet.rawHex,decode)}</pre>}</>}
</section>
        <div>
          <div className="mb-2 text-xs font-medium text-scope-ink-3">
            协议字段解码树
          </div>
          <div className="overflow-x-auto rounded-[4px] border border-scope-line bg-scope-canvas">
            <table className="w-full text-left">
              <thead>
                <tr className="border-b border-scope-line bg-scope-bar text-[11px] text-scope-ink-3">
                  <th className="py-2 pl-2.5 pr-3 font-medium">字段</th>
                  <th className="px-2 py-2 font-medium">长度</th>
                  <th className="px-2 py-2 font-medium">解析值</th>
                  <th className="px-2 py-2 font-medium">原始十六进制</th>
                </tr>
              </thead>
              <tbody>
                {!masked && packet.fields.map((f, idx) => (
                  <FieldTreeRows key={`${f.name}-${idx}`} field={f} />
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Hex + ASCII Dump */}
        <div>
          <div className="mb-2 text-xs font-medium text-scope-ink-3">
            原始字节转储 (16 Bytes / Row)
          </div>
          <div className="scope-scroll overflow-x-auto rounded-[4px] border border-scope-line bg-scope-canvas p-3 font-mono text-xs leading-6 tabular-nums">
            {hexLines.map((line) => (
              <div key={line.offset} className="flex gap-4 whitespace-pre">
                <span className="text-scope-ink-3">{line.offset}</span>
                <span className="text-scope-ok">{line.hex}</span>
                <span className="text-scope-warn">{line.ascii}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
