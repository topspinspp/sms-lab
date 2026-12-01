export const SMGP_CMD = {
  LOGIN: 0x00000001,
  LOGIN_RESP: 0x80000001,
  SUBMIT: 0x00000002,
  SUBMIT_RESP: 0x80000002,
  DELIVER: 0x00000003,
  DELIVER_RESP: 0x80000003,
  ACTIVE_TEST: 0x00000004,
  ACTIVE_TEST_RESP: 0x80000004,
  EXIT: 0x00000006,
  EXIT_RESP: 0x80000006,
} as const;

export const SMGP_CMD_NAMES: Record<number, string> = {
  [SMGP_CMD.LOGIN]: 'SMGP_LOGIN',
  [SMGP_CMD.LOGIN_RESP]: 'SMGP_LOGIN_RESP',
  [SMGP_CMD.SUBMIT]: 'SMGP_SUBMIT',
  [SMGP_CMD.SUBMIT_RESP]: 'SMGP_SUBMIT_RESP',
  [SMGP_CMD.DELIVER]: 'SMGP_DELIVER',
  [SMGP_CMD.DELIVER_RESP]: 'SMGP_DELIVER_RESP',
  [SMGP_CMD.ACTIVE_TEST]: 'SMGP_ACTIVE_TEST',
  [SMGP_CMD.ACTIVE_TEST_RESP]: 'SMGP_ACTIVE_TEST_RESP',
  [SMGP_CMD.EXIT]: 'SMGP_EXIT',
  [SMGP_CMD.EXIT_RESP]: 'SMGP_EXIT_RESP',
};

export const SMGP_TLV_TAG = {
  TP_PID: 0x0001,
  TP_UDHI: 0x0002,
  LINK_ID: 0x0003,
  CHARGE_USER_TYPE: 0x0004,
  CHARGE_TERM_TYPE: 0x0005,
  CHARGE_TERM_PSEUDO: 0x0006,
  DEST_TERM_TYPE: 0x0007,
  DEST_TERM_PSEUDO: 0x0008,
  PK_TOTAL: 0x0009,
  PK_NUMBER: 0x000a,
  SUBMIT_MSG_TYPE: 0x000b,
  SP_DEAL_RESULT: 0x000c,
  SRC_TERM_TYPE: 0x000d,
  SRC_TERM_PSEUDO: 0x000e,
  NODES_COUNT: 0x000f,
  MSG_SRC: 0x0010,
  SRC_TYPE: 0x0011,
  M_SERVICE_ID: 0x0012,
} as const;

export const SMGP_TLV_NAMES: Record<number, string> = {
  [SMGP_TLV_TAG.TP_PID]: 'TP_pid',
  [SMGP_TLV_TAG.TP_UDHI]: 'TP_udhi',
  [SMGP_TLV_TAG.LINK_ID]: 'LinkID',
  [SMGP_TLV_TAG.PK_TOTAL]: 'PkTotal',
  [SMGP_TLV_TAG.PK_NUMBER]: 'PkNumber',
  [SMGP_TLV_TAG.SUBMIT_MSG_TYPE]: 'SubmitMsgType',
  [SMGP_TLV_TAG.MSG_SRC]: 'MsgSrc',
};

export const SMGP_STATUS_CODES: Record<number, string> = {
  0: '成功 (OK)',
  1: '系统忙 / 流量控制',
  2: '超过最大连接数',
  10: '消息结构错',
  11: '命令字错',
  12: '序列号重复',
  20: 'IP地址错',
  21: '认证错',
  22: '版本太高',
  30: '非法消息类型 (MsgType)',
  31: '非法优先级 (Priority)',
  32: '非法资费类型 (FeeType)',
  33: '非法资费代码 (FeeCode)',
  34: '非法短消息格式 (MsgFormat)',
  35: '非法时间格式',
  36: '非法短消息长度 (MsgLength)',
  37: '有效期已过',
  38: '非法查询类别',
  39: '路由错误',
  40: '非法包月费/封顶费',
  41: '非法更新类型',
  42: '非法路由编号',
  43: '非法服务代码 (ServiceID)',
  44: '非法有效期',
  45: '非法定时发送时间',
  46: '非法发送用户号码 (SrcTermID)',
  47: '非法接收用户号码 (DestTermID)',
  48: '非法计费用户号码 (ChargeTermID)',
  49: '非法SP服务代码',
  50: '其它错误',
};

export function smgpCommandName(cmdId: number): string {
  return SMGP_CMD_NAMES[cmdId] ?? `UNKNOWN(0x${cmdId.toString(16).padStart(8, '0')})`;
}

export function smgpStatusText(code: number): string {
  return SMGP_STATUS_CODES[code] ?? `SMGP错误(${code})`;
}
