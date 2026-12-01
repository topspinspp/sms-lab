import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LongSmsReassembler,
  RefNumGenerator,
  buildUdh,
  computeBillingUnits,
  decodeUtf16BE,
  encodeUtf16BE,
  parseUdh,
} from '@sms-lab/shared';
import { decodeSmsBody, prepareSmsSegments } from '../protocols/codec-helper.js';

function roundTripThroughReassembler(
  content: string,
  encodingMode: 'auto' | 'ucs2' | 'gbk' | 'gb18030' | 'ascii',
  udhMode: '6byte' | '7byte'
): { reassembled: string; totalSegments: number; warnings: string[]; unmappable: string[] } {
  const split = prepareSmsSegments(content, {
    encodingMode,
    udhMode,
    refNum: udhMode === '7byte' ? 0x12ab : 0x55,
  });

  if (split.chunks.length === 1) {
    return {
      reassembled: decodeSmsBody(split.chunks[0].bodyBytes, split.chunks[0].msgFmt),
      totalSegments: 1,
      warnings: split.preview.warnings,
      unmappable: split.preview.unmappableChars,
    };
  }

  const reassembler = new LongSmsReassembler();
  let finalText = '';
  // Push in reverse order to also verify out-of-order reassembly!
  const reversed = [...split.chunks].reverse();
  for (const chunk of reversed) {
    assert.ok(chunk.payloadBytes.length <= 140, `Segment ${chunk.index} exceeded 140 bytes`);
    const parsed = parseUdh(chunk.payloadBytes);
    assert.ok(parsed, `Expected valid UDH on segment ${chunk.index}`);
    const res = reassembler.push({
      protocol: 'cmpp2',
      phone: '13800138000',
      refNum: parsed.refNum,
      total: parsed.total,
      seq: parsed.seq,
      bodyBytes: parsed.bodyBytes,
      msgFmt: chunk.msgFmt,
    });
    if (res.completed) {
      finalText = decodeSmsBody(res.combinedBytes, chunk.msgFmt);
    }
  }

  return {
    reassembled: finalText,
    totalSegments: split.chunks.length,
    warnings: split.preview.warnings,
    unmappable: split.preview.unmappableChars,
  };
}

describe('UDH & SMS Encoding / Splitting / Reassembly', () => {
  it('encodes and decodes UTF-16BE accurately', () => {
    const bytes = encodeUtf16BE('中国A🎉');
    assert.equal(bytes[0], 0x4e);
    assert.equal(bytes[1], 0x2d);
    assert.equal(decodeUtf16BE(bytes), '中国A🎉');
  });

  it('builds and parses 6-byte and 7-byte UDH headers', () => {
    const u6 = buildUdh(0xab, 4, 2, '6byte');
    assert.deepEqual(Array.from(u6), [0x05, 0x00, 0x03, 0xab, 4, 2]);
    const p6 = parseUdh(new Uint8Array([...u6, 0x4e, 0x2d]));
    assert.ok(p6);
    assert.equal(p6.refNum, 0xab);
    assert.equal(p6.total, 4);
    assert.equal(p6.seq, 2);
    assert.equal(p6.bodyBytes.length, 2);

    const u7 = buildUdh(0x1234, 3, 1, '7byte');
    assert.deepEqual(Array.from(u7), [0x06, 0x08, 0x04, 0x12, 0x34, 3, 1]);
    const p7 = parseUdh(new Uint8Array([...u7, 0x00, 0x41]));
    assert.ok(p7);
    assert.equal(p7.refNum, 0x1234);
    assert.equal(p7.total, 3);
    assert.equal(p7.seq, 1);
  });

  it('handles exact 70 vs 71 BMP character boundary in UCS-2', () => {
    const s70 = '中'.repeat(70);
    const out70 = prepareSmsSegments(s70, { encodingMode: 'ucs2', udhMode: '6byte' });
    assert.equal(out70.chunks.length, 1);
    assert.equal(out70.chunks[0].udh, null);
    assert.equal(out70.chunks[0].payloadBytes.length, 140);

    const s71 = '中'.repeat(71);
    const out71 = prepareSmsSegments(s71, { encodingMode: 'ucs2', udhMode: '6byte' });
    assert.equal(out71.chunks.length, 2);
    assert.ok(out71.chunks[0].udh !== null);
    assert.equal(out71.chunks[0].bodyBytes.length, 134);
    assert.equal(out71.chunks[1].bodyBytes.length, 8);
  });

  it('floors 7-byte UDH UCS-2 payload to even 132 bytes', () => {
    const text = '测'.repeat(120);
    const out = prepareSmsSegments(text, { encodingMode: 'ucs2', udhMode: '7byte' });
    for (const c of out.chunks) {
      assert.equal(c.bodyBytes.length % 2, 0);
      assert.ok(c.bodyBytes.length <= 132);
      assert.ok(c.payloadBytes.length <= 139);
    }
    const rt = roundTripThroughReassembler(text, 'ucs2', '7byte');
    assert.equal(rt.reassembled, text);
  });

  it('preserves complex ZWJ / skin-tone / flag / keycap Emoji across segment boundaries', () => {
    const boundaryText =
      '填充测试文本'.repeat(10) +
      '👨‍👩‍👧‍👦👩‍💻👍🏽🇨🇳🇺🇸1️⃣#️⃣❤️‍🔥🏳️‍🌈' +
      '后续正文内容验证无损重组！'.repeat(5);

    for (const udhMode of ['6byte', '7byte'] as const) {
      const split = prepareSmsSegments(boundaryText, { encodingMode: 'ucs2', udhMode });
      assert.ok(split.chunks.length >= 2);
      // No segment should contain lone UTF-16 surrogates (U+FFFD check on re-decode)
      for (const ch of split.chunks) {
        const segDecoded = decodeUtf16BE(ch.bodyBytes);
        assert.ok(!segDecoded.includes('\uFFFD'), 'Found broken surrogate in segment');
      }
      const rt = roundTripThroughReassembler(boundaryText, 'ucs2', udhMode);
      assert.equal(rt.reassembled, boundaryText);
    }
  });

  it('handles rare CJK Ext B/C characters and detects GBK unmappable characters', () => {
    const rare = '【核验】陶𠮷、张𠀀、王𪚥、李䶮。'.repeat(6);
    const ucs2Rt = roundTripThroughReassembler(rare, 'ucs2', '6byte');
    assert.equal(ucs2Rt.reassembled, rare);
    assert.equal(ucs2Rt.unmappable.length, 0);

    const gb18030Rt = roundTripThroughReassembler(rare, 'gb18030', '6byte');
    assert.equal(gb18030Rt.reassembled, rare);
    assert.equal(gb18030Rt.unmappable.length, 0);

    const gbkPreview = prepareSmsSegments('姓名：陶𠮷🎉', { encodingMode: 'gbk' });
    assert.ok(gbkPreview.preview.unmappableChars.includes('𠮷'));
    assert.ok(gbkPreview.preview.unmappableChars.includes('🎉'));
    assert.ok(gbkPreview.preview.warnings.length > 0);
  });

  it('handles ASCII 140 vs 141 boundary and special/CRLF/zero-width/RTL characters losslessly', () => {
    const a140 = 'A'.repeat(140);
    assert.equal(prepareSmsSegments(a140, { encodingMode: 'auto' }).chunks.length, 1);

    const a141 = 'A'.repeat(141);
    const out141 = prepareSmsSegments(a141, { encodingMode: 'auto' });
    assert.equal(out141.chunks.length, 2);
    assert.equal(out141.preview.msgFmt, 0);
    assert.equal(roundTripThroughReassembler(a141, 'auto', '6byte').reassembled, a141);

    const special =
      '【Test】\r\n\t€£¥™©®±×÷≠≤≥—…\u200Bمرحبا بالعالم! 日本語 한국어 '.repeat(3);
    const rtSpecial = roundTripThroughReassembler(special, 'auto', '7byte');
    assert.equal(rtSpecial.reassembled, special);
    assert.ok(rtSpecial.warnings.length >= 2);
  });

  it('computes commercial SMS billingUnits accurately for UCS-2 and ASCII boundaries', () => {
    // UCS-2: <= 70 -> 1; >70 split at 67 chars/unit
    assert.equal(computeBillingUnits('中'.repeat(70), 'ucs2', 140), 1);
    assert.equal(computeBillingUnits('中'.repeat(71), 'ucs2', 142), 2);
    assert.equal(computeBillingUnits('中'.repeat(134), 'ucs2', 268), 2);
    assert.equal(computeBillingUnits('中'.repeat(135), 'ucs2', 270), 3);
    assert.equal(prepareSmsSegments('中'.repeat(71), { encodingMode: 'ucs2' }).preview.billingUnits, 2);

    // ASCII: <= 140 -> 1; >140 split at 134 chars/unit
    assert.equal(computeBillingUnits('A'.repeat(140), 'ascii', 140), 1);
    assert.equal(computeBillingUnits('A'.repeat(141), 'ascii', 141), 2);
    assert.equal(computeBillingUnits('A'.repeat(268), 'ascii', 268), 2);
    assert.equal(computeBillingUnits('A'.repeat(269), 'ascii', 269), 3);
    assert.equal(prepareSmsSegments('A'.repeat(141), { encodingMode: 'auto' }).preview.billingUnits, 2);
  });

  it('handles duplicate segments, TTL expiration cleanup, and RefNumGenerator wrap-around', () => {
    const reassembler = new LongSmsReassembler(50, 10);
    const p1 = encodeUtf16BE('第一段内容');
    const p2 = encodeUtf16BE('第二段内容');

    // Push seq=1 twice (idempotent duplicate), then seq=2
    const r1a = reassembler.push({
      protocol: 'cmpp2',
      phone: '13800138001',
      refNum: 7,
      total: 2,
      seq: 1,
      bodyBytes: p1,
      msgFmt: 8,
    });
    assert.equal(r1a.completed, false);
    assert.equal(reassembler.pendingCount, 1);

    const r1b = reassembler.push({
      protocol: 'cmpp2',
      phone: '13800138001',
      refNum: 7,
      total: 2,
      seq: 1,
      bodyBytes: p1,
      msgFmt: 8,
    });
    assert.equal(r1b.completed, false);
    assert.equal(r1b.receivedParts, 1);

    const r2 = reassembler.push({
      protocol: 'cmpp2',
      phone: '13800138001',
      refNum: 7,
      total: 2,
      seq: 2,
      bodyBytes: p2,
      msgFmt: 8,
    });
    assert.equal(r2.completed, true);
    assert.equal(decodeUtf16BE(r2.combinedBytes), '第一段内容第二段内容');
    assert.equal(reassembler.pendingCount, 0);

    // Incomplete entry evicted after TTL passes
    reassembler.push({
      protocol: 'sgip12',
      phone: '13900139001',
      refNum: 9,
      total: 3,
      seq: 1,
      bodyBytes: p1,
      msgFmt: 8,
    });
    assert.equal(reassembler.pendingCount, 1);
    reassembler.cleanup(Date.now() + 200);
    assert.equal(reassembler.pendingCount, 0);

    // RefNumGenerator wrap-around (1..255 for 6byte, 1..65535 for 7byte)
    const refGen = new RefNumGenerator();
    let lastRef = 0;
    for (let i = 1; i <= 260; i++) {
      const n = refGen.next('13800138000', '6byte');
      assert.ok(n >= 1 && n <= 255, `RefNum out of 6-byte bounds: ${n}`);
      if (i === 255) assert.equal(n, 255);
      if (i === 256) assert.equal(n, 1);
      lastRef = n;
    }
    assert.equal(lastRef, 5);
  });

  it('safely handles empty string, CRLF normalization, lone surrogates, and oversized grapheme clusters', () => {
    const empty = prepareSmsSegments('', { encodingMode: 'auto' });
    assert.equal(empty.preview.totalSegments, 1);
    assert.equal(empty.preview.totalBytes, 0);
    assert.equal(empty.preview.billingUnits, 1);

    const rawCrlf = prepareSmsSegments('Line1\r\nLine2', {
      encodingMode: 'auto',
      normalizeCrlf: false,
    });
    const normCrlf = prepareSmsSegments('Line1\r\nLine2', {
      encodingMode: 'auto',
      normalizeCrlf: true,
    });
    assert.equal(normCrlf.preview.normalizedText, 'Line1\nLine2');
    assert.ok(normCrlf.preview.totalBytes < rawCrlf.preview.totalBytes);
    assert.ok(!normCrlf.preview.warnings.some((w) => w.includes('\\r\\n')));

    // Lone UTF-16 surrogate must not crash
    const lone = prepareSmsSegments('前\uD83D后', { encodingMode: 'ucs2' });
    assert.equal(lone.chunks.length, 1);
    assert.ok(lone.chunks[0].payloadBytes.length <= 140);

    // Oversized single grapheme cluster (> 134 bytes) degrades safely to code-point splitting
    const oversizedCluster = 'A' + '\u0301'.repeat(100);
    const overOut = prepareSmsSegments(oversizedCluster, {
      encodingMode: 'ucs2',
      udhMode: '6byte',
    });
    assert.ok(overOut.chunks.length >= 2);
    for (const c of overOut.chunks) {
      assert.ok(c.payloadBytes.length <= 140, `Oversized cluster chunk exceeded 140B: ${c.payloadBytes.length}`);
    }
  });
});
