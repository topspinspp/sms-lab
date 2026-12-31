export interface ReportPage {
  title: string;
  section: string;
  intro: string;
  blocks: ReportBlock[];
}
export type ReportBlock =
  | { kind: 'table'; title: string; widths: number[]; rows: string[][] }
  | { kind: 'note'; title: string; text: string }
  | { kind: 'chart'; title: string; points: number[][]; unit: string }
  | {
      kind: 'funnel';
      title: string;
      stages: { name: string; count: string; share: string; ratio: number | null }[];
    }
  | { kind: 'kpi'; cells: string[][] };
export type Dossier = {
  id: string;
  source: string;
  project: string;
  client: string;
  date: string;
  revision: string;
  classification: string;
  author: string;
  verdict: string;
  pages: ReportPage[];
};

export function dataset(seed: number, count: number, prefix: string, pattern: string) {
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    count > 50000 ||
    !/^1\d{2,6}$/.test(prefix) ||
    !Number.isSafeInteger(seed) ||
    !pattern ||
    pattern.length > 300
  )
    throw Error('请检查种子、号码前缀、模板及数量（1 至 50000）');
  let n = seed >>> 0;
  return Array.from({ length: count }, (_, i) => {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
    const code = String(n % 1000000).padStart(6, '0'),
      phone =
        prefix + String((i + (seed >>> 0)) % 10 ** (11 - prefix.length)).padStart(11 - prefix.length, '0');
    return {
      phone,
      code,
      content: pattern
        .replaceAll('{code}', code)
        .replaceAll('{n}', String(i + 1))
        .replaceAll('{phone}', phone),
    };
  });
}
