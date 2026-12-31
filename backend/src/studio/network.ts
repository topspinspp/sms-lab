import type { ClientRequest } from 'node:http';
export type Sample = {
  count: number;
  reuse: number;
  errors: number;
  stages: Record<string, [number, number]>;
};
const stats = new Map<string, Sample>();
export function drain(ids: string[]) {
  const out = ids.map((id) => stats.get(id)).filter((x): x is Sample => !!x);
  for (const id of ids) stats.delete(id);
  return merge(out);
}
export function merge(samples: Sample[]) {
  const result: Sample = { count: 0, reuse: 0, errors: 0, stages: {} };
  for (const s of samples) {
    result.count += s.count;
    result.reuse += s.reuse;
    result.errors += s.errors;
    for (const [key, [ms, n]] of Object.entries(s.stages)) {
      const v = (result.stages[key] ??= [0, 0]);
      v[0] += ms;
      v[1] += n;
    }
  }
  return result;
}
export function timings(req: ClientRequest, id: string) {
  const start = performance.now();
  let last = start;
  const parts: Record<string, [number, number]> = {};
  const mark = (key: string) => {
    const now = performance.now();
    parts[key] = [now - last, 1];
    last = now;
  };
  let done = false;
  function finish(error: boolean) {
    if (done) return;
    done = true;
    if (stats.size >= 2048 && !stats.has(id)) stats.delete(stats.keys().next().value!);
    stats.set(
      id,
      merge([
        ...(stats.has(id) ? [stats.get(id)!] : []),
        { count: 1, reuse: Number(req.reusedSocket), errors: Number(error), stages: parts },
      ]),
    );
  }
  req.once('socket', (s) => {
    mark('排队');
    if (s.connecting) {
      s.once('lookup', () => mark('DNS'));
      s.once('connect', () => mark('TCP'));
      if ('encrypted' in s) s.once('secureConnect', () => mark('TLS'));
    }
  });
  req.once('response', (res) => {
    mark('等响应');
    res.once('end', () => {
      mark('下载');
      finish(false);
    });
  });
  req.once('close', () => finish(true));
}
