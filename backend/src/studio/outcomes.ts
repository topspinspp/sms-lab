// Only controlled identifiers may cross the boundary into a customer report.
// A gateway can return arbitrary strings, including the request or a mobile number.
const protocols = /^(http_plain|http_techown|http_gw|http_v3|cmpp2|cmpp3|sgip12|smgp3|smpp34):(.+)$/i;
const safeCode =
  /^(?:NET_ERR|TIMEOUT|ENCODE_ERROR|PREPARE_ERR|HTTP_[1-5]\d\d|-?\d{1,6}|(?:RPT_)?(?:[A-Z]{2}:\d{1,5}|EXPIRED|UNDELIV|REJECTD|DELETED|UNKNOWN|ACCEPTD|ENROUTE|\d{1,6}))$/;

export function rankedErrors(codes: Record<string, number>) {
  const buckets = new Map<string, number>();
  for (const [raw, n] of Object.entries(codes)) {
    if (!Number.isSafeInteger(n) || n <= 0) continue;
    const parsed = protocols.exec(raw);
    const code = parsed?.[2] ?? raw;
    const key = safeCode.test(code) ? (parsed ? parsed[1].toLowerCase() + ':' : '') + code : '其他';
    buckets.set(key, (buckets.get(key) ?? 0) + n);
  }
  const ranked = [...buckets.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return ranked.slice(0, 4).map(([key, n]) => {
    const code = key.replace(protocols, '$2');
    const reason =
      code === 'NET_ERR'
        ? '网络请求异常，远端是否受理需核对'
        : code === 'TIMEOUT'
          ? '应答超时，核对受理清单后再补发'
          : code.startsWith('RPT_')
            ? '回执状态，需核对账号状态转换规则'
            : code === '其他'
              ? '未知或敏感代码已合并隐藏'
              : code.startsWith('HTTP_')
                ? 'HTTP 响应异常，核对网关日志'
                : '提交未成功，按协议核对返回码';
    return [key, n.toLocaleString('en-US'), reason];
  });
}
