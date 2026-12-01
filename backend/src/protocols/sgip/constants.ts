export const SGIP_CMD = {
  BIND: 0x00000001,
  BIND_RESP: 0x80000001,
  UNBIND: 0x00000002,
  UNBIND_RESP: 0x80000002,
  SUBMIT: 0x00000003,
  SUBMIT_RESP: 0x80000003,
  DELIVER: 0x00000004,
  DELIVER_RESP: 0x80000004,
  REPORT: 0x00000005,
  REPORT_RESP: 0x80000005,
} as const;

export const SGIP_CMD_NAMES: Record<number, string> = {
  [SGIP_CMD.BIND]: 'SGIP_BIND',
  [SGIP_CMD.BIND_RESP]: 'SGIP_BIND_RESP',
  [SGIP_CMD.UNBIND]: 'SGIP_UNBIND',
  [SGIP_CMD.UNBIND_RESP]: 'SGIP_UNBIND_RESP',
  [SGIP_CMD.SUBMIT]: 'SGIP_SUBMIT',
  [SGIP_CMD.SUBMIT_RESP]: 'SGIP_SUBMIT_RESP',
  [SGIP_CMD.DELIVER]: 'SGIP_DELIVER',
  [SGIP_CMD.DELIVER_RESP]: 'SGIP_DELIVER_RESP',
  [SGIP_CMD.REPORT]: 'SGIP_REPORT',
  [SGIP_CMD.REPORT_RESP]: 'SGIP_REPORT_RESP',
};

export const SGIP_RESULT_CODES: Record<number, string> = {
  0: '无错误，命令正确接收 (OK)',
  1: '非法登录，如登录名、口令出错',
  2: '重复登录，如在同一TCP/IP连接中连续两次以上请求登录',
  3: '连接过多，指单个节点要求同时建立的连接数过多',
  4: '登录类型错，指bind命令中的logintype字段出错',
  5: '参数格式错，指命令中参数值与参数类型不符或与协议规定的范围不符',
  6: '非法手机号码，协议中所有手机号码字段出现非86130号码或手机号码前未加“86”',
  7: '消息ID错',
  8: '信息长度错',
  9: '非法序列号',
  10: '非法操作GNS',
  11: '节点忙，指本节点存储队列满或其他原因暂时不能提供服务',
  21: '目的地址不可达',
  22: '路由错',
  23: '路由不存在',
  24: '计费号码无效',
  25: '用户不能通信（如不在服务区、未开机）',
  26: '手机内存不足',
  27: '手机不支持短消息',
  28: '手机接收短消息出现错误',
  29: '不知道的用户',
  30: '不提供此功能',
  31: '非法设备',
  32: '系统失败',
  33: '短信中心队列满',
};

export function sgipCommandName(cmdId: number): string {
  return SGIP_CMD_NAMES[cmdId] ?? `UNKNOWN(0x${cmdId.toString(16).padStart(8, '0')})`;
}

export function sgipResultText(code: number): string {
  return SGIP_RESULT_CODES[code] ?? `SGIP错误(${code})`;
}
