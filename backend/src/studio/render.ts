import PDFDocument from 'pdfkit';
import { fileURLToPath } from 'node:url';
import { deflateSync, crc32 } from 'node:zlib';
import {
  Document,
  Packer,
  Table,
  TableRow,
  TableCell,
  TextRun,
  Paragraph,
  PageNumber,
  Header,
  Footer,
  WidthType,
  BorderStyle,
  TableLayoutType,
  HeadingLevel,
  ImageRun,
} from 'docx';
import type { Dossier } from '@sms-lab/shared';
const ink = '122D47',
  blue = '125EA5',
  teal = '007E75',
  gray = '455F76',
  mist = 'EEF5FA',
  white = 'FFFFFF',
  warn = 'AB4713';
const font = fileURLToPath(
  new URL('../../assets/noto-sans-sc-chinese-simplified-400-normal.woff', import.meta.url),
);
const tag = (d: Dossier) => (d.verdict === '约定项达标' ? teal : d.verdict === '仅供观察' ? blue : warn);
const num = (i: number) => String(i).padStart(2, '0');
const title = '短信平台性能测试报告';
const cover = (d: Dossier) => [
  ['交付对象', d.client],
  ['编制团队', d.author],
  ['出具日期', d.date + ' UTC+8'],
  ['文档版本', d.revision + '   /   ' + d.classification],
  ['报告编号', d.id],
];
// A single self-contained raster plot for both formats. Labels remain editable in Word.
function chart(points: number[][]) {
  const w = 1440,
    h = 360,
    pixels = Buffer.alloc((w * 3 + 1) * h, 255);
  for (let y = 0; y < h; y++) pixels[y * (w * 3 + 1)] = 0;
  const put = (x: number, y: number, color: string) => {
    if (x >= 0 && x < w && y >= 0 && y < h)
      pixels.writeUIntBE(parseInt(color, 16), y * (w * 3 + 1) + 1 + 3 * x, 3);
  };
  const max = Math.max(1, Math.ceil(Math.max(...points.flatMap((p) => p.slice(1))) * 1.08));
  for (let y = 0; y <= 4; y++)
    for (let x = 0; x < w; x++)
      for (let j = 0; j < 3; j++) put(x, Math.round((y * (h - 4)) / 4) + j, 'D9E6F0');
  const end = points.at(-1)![0],
    start = points[0][0];
  for (const k of [1, 2]) {
    let x0 = 0,
      y0 = 0;
    points.forEach((p, i) => {
      const x = 10 + ((w - 20) * (p[0] - start)) / (end - start || 1),
        y = h - 7 - ((h - 10) * p[k]) / max;
      const count = i ? Math.ceil(Math.max(Math.abs(x - x0), Math.abs(y - y0))) : 0;
      for (let j = 0; j <= count; j++) {
        const t = count ? j / count : 1,
          r = j === count ? 8 : 3;
        if (k === 2 && j !== count && j % 30 > 19) continue;
        for (let dx = -r; dx <= r; dx++)
          for (let dy = -r; dy <= r; dy++)
            if (dx * dx + dy * dy <= r * r)
              put(
                Math.round(x0 + (x - x0) * t) + dx,
                Math.round(y0 + (y - y0) * t) + dy,
                k === 1 ? blue : teal,
              );
      }
      x0 = x;
      y0 = y;
    });
  }
  return {
    data: png(w, h, pixels),
    axis: [start, (start + end) / 2, end].map((v) => v.toFixed(1) + ' s'),
    max,
  };
}
function png(w: number, h: number, pixels: Buffer) {
  const chunk = (name: string, data: Buffer) => {
    const b = Buffer.alloc(12 + data.length);
    b.writeUInt32BE(data.length);
    b.write(name, 4);
    data.copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4);
    return b;
  };
  const size = Buffer.alloc(13);
  size.writeUInt32BE(w);
  size.writeUInt32BE(h, 4);
  size[8] = 8;
  size[9] = 2;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', size),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function bar(ratio: number, color: string) {
  const w = 960,
    h = 36,
    pixels = Buffer.alloc(h * (3 * w + 1));
  for (let y = 0; y < h; ++y) {
    const offset = y * (w * 3 + 1) + 1;
    pixels.fill(Buffer.from('DFEAF2', 'hex'), offset, offset + 3 * w);
    pixels.fill(Buffer.from(color, 'hex'), offset, offset + 3 * Math.round(w * ratio));
  }
  return png(w, h, pixels);
}
const legend = '蓝色实线   提交 PDU/s        绿色虚线   回执 条/s';
export async function pdf(d: Dossier) {
  const p = new PDFDocument({
    autoFirstPage: false,
    size: 'A4',
    margin: 0,
    info: { Title: title, Author: d.author },
  });
  const parts: Buffer[] = [];
  const ready = new Promise<Buffer>((resolve, reject) => {
    p.on('data', (part) => parts.push(part))
      .on('end', () => resolve(Buffer.concat(parts)))
      .on('error', reject);
  });
  p.font(font);
  const rect = (x: number, y: number, w: number, h: number, color: string) =>
    p.rect(x, y, w, h).fill('#' + color);
  const t = (
    s: string,
    x: number,
    y: number,
    size = 10,
    color = ink,
    width = 501,
    align: 'left' | 'right' | 'center' = 'left',
  ) => {
    p.fillColor('#' + color)
      .fontSize(size)
      .text(s, x, y, { width, align, lineGap: 2 });
    return p.y;
  };
  let idx = 0;
  function add() {
    p.addPage();
    idx++;
    rect(0, 0, 595, 6, teal);
    t('SMS LAB    /    PERFORMANCE     +     QUALITY', 46, 28, 9, teal);
    t(d.classification + '    /    ' + d.revision, 235, 27, 9, gray, 314, 'right');
    rect(46, 785, 503, 1, 'C4D7E4');
    t(d.id + '     /     ' + d.project, 46, 797, 8, gray, 438);
    t(num(idx), 500, 794, 11, blue, 49, 'right');
  }
  add();
  rect(0, 87, 596, 310, ink);
  rect(46, 145, 40, 4, '34D6BD');
  t('TEST REPORT     /     ' + d.date.slice(0, 4), 46, 165, 12, '70E2D4');
  t(title, 46, 202, 34, white);
  t(d.project, 46, 273, 18, 'CDE6F6');
  for (let j = 0; j < 28; j++)
    rect(46 + 18 * j, 388 - ((j * 23) % 45), 11, 9 + ((j * 23) % 45), j % 5 ? '225271' : '13AA9C');
  t('本次结论', 46, 442, 11, gray);
  t(d.verdict, 165, 432, 21, tag(d));
  cover(d).forEach(([label, value], i) => {
    const y = 504 + i * 45;
    rect(46, y - 10, 503, 1, 'DCE7F0');
    t(label, 46, y, 11, gray);
    t(value, 165, y, 12);
  });
  t('SMS LAB    /    TEST ENGINEERING', 46, 745, 9, teal);
  for (const [i, pg] of d.pages.entries()) {
    add();
    t(num(i + 1) + '    /    ' + pg.section, 46, 64, 10, teal);
    t(pg.title, 46, 84, 23);
    let y = t(pg.intro, 46, 129, 10.5, gray) + 11;
    for (const b of pg.blocks) {
      const height = (s: string, w: number, size: number) =>
        p.fontSize(size).heightOfString(s, { width: w, lineGap: 2 });
      if (b.kind === 'kpi') {
        b.cells.forEach(([a, v], j) => {
          const x = 46 + j * 127;
          rect(x, y, 121, 59, mist);
          t(a, x + 9, y + 7, 9, gray, 108);
          t(v, x + 9, y + 24, 15, blue, 111);
        });
        y += 69;
        continue;
      }
      const heights =
        b.kind === 'table'
          ? b.rows.map((row) =>
              Math.max(24, ...row.map((s, j) => height(s, (503 * b.widths[j]) / 100 - 14, 9.5) + 9)),
            )
          : [];
      const required =
        b.kind === 'funnel'
          ? 32 + b.stages.length * 30
          : b.kind === 'chart'
            ? 210
            : b.kind === 'note'
              ? height(b.text, 500, 10) + 33
              : heights.reduce((a, b) => a + b, 0) + 32;
      if (y + required > 778) {
        add();
        t(pg.title + '   /   续', 46, 63, 15);
        y = 102;
      }
      rect(46, y + 5, 3, 12, teal);
      t(b.title, 56, y, 11, blue);
      y += 24;
      if (b.kind === 'funnel') {
        b.stages.forEach(({ name, count, share, ratio }, i) => {
          const color = i === b.stages.length - 1 ? teal : blue;
          t(name, 50, y, 10, ink, 88);
          if (ratio != null) {
            rect(144, y + 4, 240, 9, 'DFEAF2');
            if (ratio > 0) rect(144, y + 4, 240 * ratio, 9, color);
          }
          t(count, 386, y, 10, ink, 83, 'right');
          t(share, 470, y, 10, color, 75, 'right');
          y += 30;
        });
        y += 8;
      }
      if (b.kind === 'note') y = t(b.text, 46, y, 10, gray, 500) + 11;
      if (b.kind === 'table') {
        b.rows.forEach((row, r) => {
          const h = heights[r];
          rect(46, y, 503, h, r === 0 ? ink : r % 2 ? mist : 'F8FAFC');
          let x = 46;
          row.forEach((s, k) => {
            const w = (503 * b.widths[k]) / 100;
            t(
              s,
              x + 7,
              y + 4,
              9.5,
              r === 0 ? white : s === '达标' ? teal : s === '未达标' ? warn : ink,
              w - 14,
            );
            x += w;
          });
          y += h;
        });
        y += 12;
      }
      if (b.kind === 'chart') {
        const a = chart(b.points);
        t(legend, 82, y, 9, gray);
        y += 20;
        p.image(a.data, 82, y, { width: 465 });
        for (let j = 0; j < 5; j++)
          t(String((a.max * (4 - j)) / 4), 39, y - 7 + j * 29, 8, gray, 37, 'right');
        y += 119;
        a.axis.forEach((s, j) => t(s, 82, y, 8, gray, 465, (['left', 'center', 'right'] as const)[j]));
        y += 25;
      }
    }
  }
  p.end();
  return ready;
}

export async function word(d: Dossier) {
  const none = { style: BorderStyle.NONE, size: 0, color: white };
  const borders = {
    top: none,
    left: none,
    right: none,
    bottom: none,
    insideHorizontal: none,
    insideVertical: none,
  };
  const run = (text: string, size = 20, color = ink, bold = false) =>
    new TextRun({
      text,
      size,
      color,
      bold,
      font: { ascii: 'Calibri', eastAsia: '微软雅黑', hAnsi: 'Calibri' },
    });
  const par = (text: string, size = 20, color = ink, before = 0, after = 80, bold = false) =>
    new Paragraph({ spacing: { before, after, line: 285 }, children: [run(text, size, color, bold)] });
  function table(rows: string[][], widths: number[], plain = false) {
    const columns = widths.map((w) => w * 99);
    return new Table({
      width: { size: 9900, type: WidthType.DXA },
      layout: TableLayoutType.FIXED,
      columnWidths: columns,
      borders,
      margins: { left: 130, right: 100, top: 68, bottom: 68 },
      rows: rows.map(
        (row, i) =>
          new TableRow({
            cantSplit: true,
            tableHeader: i === 0 && !plain,
            children: row.map(
              (s, j) =>
                new TableCell({
                  width: { size: columns[j], type: WidthType.DXA },
                  shading: { fill: i === 0 && !plain ? ink : i % 2 ? mist : 'F8FAFC' },
                  children: [
                    par(
                      s,
                      19,
                      i === 0 && !plain ? white : s === '达标' ? teal : s === '未达标' ? warn : ink,
                      0,
                      0,
                      i === 0 || plain,
                    ),
                  ],
                }),
            ),
          }),
      ),
    });
  }
  const body: (Paragraph | Table)[] = [
    par('SMS LAB     /     TEST ENGINEERING', 24, teal, 1040, 350, true),
    new Paragraph({
      shading: { fill: ink },
      indent: { left: 0 },
      spacing: { before: 350, after: 200, line: 820 },
      children: [run('   ' + title, 49, white, true)],
    }),
    par(d.project, 34, ink, 260, 410, true),
    par('本次结论     /     ' + d.verdict, 28, tag(d), 300, 380, true),
    table(cover(d), [28, 72], true),
  ];
  for (const [i, pg] of d.pages.entries()) {
    body.push(
      new Paragraph({
        pageBreakBefore: true,
        spacing: { after: 100 },
        children: [run(num(i + 1) + '     /     ' + pg.section, 20, teal, true)],
      }),
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        spacing: { before: 50, after: 190 },
        children: [run(pg.title, 42, ink, true)],
      }),
      par(pg.intro, 21, gray, 0, 160),
    );
    for (const b of pg.blocks) {
      if (b.kind === 'kpi') {
        body.push(table([b.cells.map((x) => x[0]), b.cells.map((x) => x[1])], [25, 25, 25, 25]));
        continue;
      }
      body.push(
        new Paragraph({
          keepNext: true,
          spacing: { before: 196, after: 85 },
          children: [run(b.title, 22, blue, true)],
        }),
      );
      if (b.kind === 'funnel') {
        const columns = [1810, 4750, 1800, 1540];
        body.push(
          new Table({
            width: { size: 9900, type: WidthType.DXA },
            borders,
            columnWidths: columns,
            layout: TableLayoutType.FIXED,
            margins: { top: 80, bottom: 80, left: 100, right: 100 },
            rows: b.stages.map(({ name, count, share, ratio }, i) => {
              const color = i === b.stages.length - 1 ? teal : blue;
              const plot =
                ratio == null
                  ? par('—', 18, gray, 0, 0)
                  : new Paragraph({
                      children: [
                        new ImageRun({
                          type: 'png',
                          data: bar(ratio, color),
                          transformation: { width: 290, height: 11 },
                        }),
                      ],
                    });
              return new TableRow({
                cantSplit: true,
                children: [
                  par(name, 20, ink, 0, 0),
                  plot,
                  par(count, 20, ink, 0, 0, true),
                  par(share, 20, color, 0, 0, true),
                ].map(
                  (c, j) =>
                    new TableCell({ width: { size: columns[j], type: WidthType.DXA }, children: [c] }),
                ),
              });
            }),
          }),
        );
      }
      if (b.kind === 'note') body.push(par(b.text, 20, gray));
      if (b.kind === 'table') body.push(table(b.rows, b.widths));
      if (b.kind === 'chart') {
        const a = chart(b.points);
        body.push(
          par(legend + '     /     纵轴 0 至 ' + a.max + '，每格 ' + a.max / 4, 18, gray),
          new Paragraph({
            children: [
              new ImageRun({ type: 'png', data: a.data, transformation: { width: 645, height: 161 } }),
            ],
          }),
          table([a.axis], [42, 42, 16], true),
        );
      }
    }
  }
  return Packer.toBuffer(
    new Document({
      title,
      creator: d.author,
      styles: {
        default: { document: { run: { font: '微软雅黑', size: 20 }, paragraph: { spacing: { after: 0 } } } },
      },
      sections: [
        {
          properties: {
            page: {
              size: { width: 11906, height: 16838 },
              margin: { left: 980, right: 980, top: 1180, bottom: 1050, header: 545, footer: 495 },
            },
          },
          headers: {
            default: new Header({
              children: [
                par(
                  'SMS LAB     /     PERFORMANCE     +     QUALITY                                     ' +
                    d.classification +
                    '     /     ' +
                    d.revision,
                  18,
                  teal,
                  0,
                  80,
                  true,
                ),
              ],
            }),
          },
          footers: {
            default: new Footer({
              children: [
                new Paragraph({
                  children: [
                    run(d.id + '      /      ' + d.project + '                 ', 16, gray),
                    new TextRun({
                      children: [PageNumber.CURRENT, '   /   ', PageNumber.TOTAL_PAGES],
                      size: 17,
                      color: blue,
                    }),
                  ],
                }),
              ],
            }),
          },
          children: body,
        },
      ],
    }),
  );
}
