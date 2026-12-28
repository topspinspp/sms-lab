import { isPhoneNumber } from './validation.js';

type CsvRow = Record<string, string>;

export function csvPhone(row: CsvRow): string {
  const keys = Object.keys(row).filter((k) => /^(phone|mobile|msisdn|tel|手机号|手机号码|号码)$/i.test(k));
  return keys.length === 1 ? row[keys[0]].trim() : '';
}

export function validateCsvRecipients(rows: CsvRow[]): void {
  if (!rows.length) throw new Error('CSV 号码池不能为空，请提供表头与至少 1 行数据');
  for (const [i, row] of rows.entries()) {
    if (!isPhoneNumber(csvPhone(row))) {
      throw new Error('CSV 第 ' + (i + 2) + ' 行无法确定有效号码，请保留一列 phone、mobile、msisdn、tel、手机号、手机号码或号码');
    }
  }
}

// Strict imports reject malformed rows before applying any changes. Preserve
// every column position, including empty cells and commas inside quoted fields.
export function parseCsvText(raw: string, strict = false): CsvRow[] {
  const text = raw.replace(/^\uFEFF/, '');
  const rows: CsvRow[] = [];
  let columns: string[] | undefined;
  let cells: string[] = [];
  let field = '';
  let quoted = false;
  let closed = false;
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i] ?? '\n';
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (ch === ',' || ch === '\r' || ch === '\n') {
      cells.push(field.trim());
      field = '';
      const blank = cells.length === 1 && !cells[0] && !closed;
      closed = false;
      if (ch === ',') continue;
      if (!blank && (strict || cells.some(Boolean))) {
        if (!columns) {
          columns = cells;
          if (strict && (columns.includes('') || new Set(columns).size !== columns.length)) {
            throw new Error('CSV 列名不能为空或重复');
          }
        } else {
          if (strict && cells.length !== columns.length) {
            throw new Error('CSV 第 ' + (rows.length + 2) + ' 行与表头列数不一致');
          }
          rows.push(Object.fromEntries(columns.map((k, j) => [k, cells[j] ?? '']).filter(([k]) => k)));
        }
      }
      cells = [];
    } else if (ch === '"') {
      if (strict && (closed || field.trim())) throw new Error('CSV 引号位置不正确');
      quoted = true;
    } else {
      if (strict && closed && ch.trim()) throw new Error('CSV 引号后缺少分隔符');
      field += ch;
    }
  }
  if (strict && quoted) throw new Error('CSV 引号未闭合');
  return rows;
}

export function parseCsvDataPool(raw: string): { columns: string[]; rows: CsvRow[]; error?: string } {
  try {
    const rows = parseCsvText(raw, true);
    validateCsvRecipients(rows);
    return { columns: Object.keys(rows[0]), rows };
  } catch (err) {
    return { columns: [], rows: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export function serializeCsvDataPool(rows: CsvRow[]): string {
  if (!rows.length) return '';
  const columns = Object.keys(rows[0]);
  const escape = (s: string) => /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  return [
    columns.map(escape).join(','),
    ...rows.map((row) => columns.map((key) => escape(row[key] ?? '')).join(',')),
  ].join('\n');
}
