export type CmppVersion = 'cmpp2' | 'cmpp3';

export const CMPP_CMD = {
  CONNECT: 0x00000001,
  CONNECT_RESP: 0x80000001,
  TERMINATE: 0x00000002,
  TERMINATE_RESP: 0x80000002,
  SUBMIT: 0x00000004,
  SUBMIT_RESP: 0x80000004,
  DELIVER: 0x00000005,
  DELIVER_RESP: 0x80000005,
  QUERY: 0x00000006,
  QUERY_RESP: 0x80000006,
  CANCEL: 0x00000007,
  CANCEL_RESP: 0x80000007,
  ACTIVE_TEST: 0x00000008,
  ACTIVE_TEST_RESP: 0x80000008,
} as const;

export const CMPP_CMD_NAMES: Record<number, string> = {
  [CMPP_CMD.CONNECT]: 'CMPP_CONNECT',
  [CMPP_CMD.CONNECT_RESP]: 'CMPP_CONNECT_RESP',
  [CMPP_CMD.TERMINATE]: 'CMPP_TERMINATE',
  [CMPP_CMD.TERMINATE_RESP]: 'CMPP_TERMINATE_RESP',
  [CMPP_CMD.SUBMIT]: 'CMPP_SUBMIT',
  [CMPP_CMD.SUBMIT_RESP]: 'CMPP_SUBMIT_RESP',
  [CMPP_CMD.DELIVER]: 'CMPP_DELIVER',
  [CMPP_CMD.DELIVER_RESP]: 'CMPP_DELIVER_RESP',
  [CMPP_CMD.QUERY]: 'CMPP_QUERY',
  [CMPP_CMD.QUERY_RESP]: 'CMPP_QUERY_RESP',
  [CMPP_CMD.CANCEL]: 'CMPP_CANCEL',
  [CMPP_CMD.CANCEL_RESP]: 'CMPP_CANCEL_RESP',
  [CMPP_CMD.ACTIVE_TEST]: 'CMPP_ACTIVE_TEST',
  [CMPP_CMD.ACTIVE_TEST_RESP]: 'CMPP_ACTIVE_TEST_RESP',
};

export const CMPP_CONNECT_STATUS: Record<number, string> = {
  0: '正确 (OK)',
  1: '消息结构错',
  2: '非法源地址',
  3: '认证错',
  4: '版本太高',
  5: '其他错误',
};

export const CMPP_SUBMIT_RESULT: Record<number, string> = {
  0: '正确 (OK)',
  1: '消息结构错',
  2: '命令字错',
  3: '消息序号重复',
  4: '消息长度错',
  5: '资费代码错',
  6: '超过最大信息长',
  7: '业务代码错',
  8: '流量控制错',
  9: '本网关不负责服务此计费号码',
  10: 'Src_Id 错误',
  11: 'Msg_src 错误',
  12: 'Fee_terminal_Id 错误',
  13: 'Dest_terminal_Id 错误',
};

export function cmppCommandName(cmdId: number): string {
  return CMPP_CMD_NAMES[cmdId] ?? `UNKNOWN(0x${cmdId.toString(16).padStart(8, '0')})`;
}

export function cmppSubmitResultText(code: number): string {
  return CMPP_SUBMIT_RESULT[code] ?? `网关错误(${code})`;
}

export function cmppConnectStatusText(code: number): string {
  return CMPP_CONNECT_STATUS[code] ?? `认证失败(${code})`;
}
