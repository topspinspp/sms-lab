import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeCmppAuthSource,
  decodeCmppConnect,
  decodeCmppConnectResp,
  decodeCmppDeliver,
  decodeCmppSubmit,
  decodeCmppSubmitResp,
  encodeCmppConnect,
  encodeCmppConnectResp,
  encodeCmppDeliver,
  encodeCmppSubmit,
  encodeCmppSubmitResp,
  generateCmppMsgId,
} from '../protocols/cmpp/codec.js';
import { LengthPrefixedFrameParser } from '../protocols/frame-parser.js';
import {
  decodeSgipBind,
  decodeSgipReport,
  decodeSgipSubmit,
  encodeSgipBind,
  encodeSgipDeliver,
  encodeSgipReport,
  encodeSgipSubmit,
  inspectSgipPacket,
} from '../protocols/sgip/codec.js';
import {
  computeSmgpAuthClient,
  decodeSmgpDeliver,
  decodeSmgpLogin,
  decodeSmgpStatusReportContent,
  decodeSmgpSubmit,
  decodeSmgpSubmitResp,
  encodeSmgpDeliver,
  encodeSmgpLogin,
  encodeSmgpStatusReportContent,
  encodeSmgpSubmit,
  encodeSmgpSubmitResp,
  generateSmgpMsgId,
  getSmgpTlvUInt8,
  makeUInt8Tlv,
} from '../protocols/smgp/codec.js';
import { SMGP_TLV_TAG } from '../protocols/smgp/constants.js';

function feedArbitraryChunks(parser: LengthPrefixedFrameParser, combined: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let off = 0;
  const sizes = [1, 3, 5, 7, 13, 29];
  let idx = 0;
  while (off < combined.length) {
    const step = sizes[idx++ % sizes.length];
    const chunk = combined.subarray(off, Math.min(combined.length, off + step));
    out.push(...parser.push(chunk));
    off += step;
  }
  return out;
}

describe('Carrier Protocol Binary Codecs & Streaming Frame Parser', () => {
  it('round-trips CMPP 2.0 and CMPP 3.0 frames through chunked stream parser', () => {
    for (const ver of ['cmpp2', 'cmpp3'] as const) {
      const auth = computeCmppAuthSource('100001', 'secret', '1201143000');
      assert.equal(auth.length, 16);

      const connBuf = encodeCmppConnect({
        sequenceId: 10,
        sourceAddr: '100001',
        sharedSecret: 'secret',
        version: ver,
        timestampStr: '1201143000',
        timestampNum: 1201143000,
      });
      const connRespBuf = encodeCmppConnectResp(
        {
          sequenceId: 10,
          status: 0,
          authenticatorISMG: Buffer.alloc(16, 0xaa),
          version: ver === 'cmpp3' ? 0x30 : 0x20,
        },
        ver
      );
      const msgId = generateCmppMsgId(2);
      const subBuf = encodeCmppSubmit(
        {
          sequenceId: 11,
          msgId: Buffer.alloc(8, 0),
          pkTotal: 2,
          pkNumber: 1,
          registeredDelivery: 1,
          msgLevel: 1,
          serviceId: 'SMSLAB',
          feeUserType: 2,
          feeTerminalId: '',
          feeTerminalType: 0,
          tpPid: 0,
          tpUdhi: 1,
          msgFmt: 8,
          msgSrc: '100001',
          feeType: '01',
          feeCode: '000000',
          validTime: '',
          atTime: '',
          srcId: '10690001',
          destTerminalIds: ['13800138000'],
          destTerminalType: 0,
          msgContent: Buffer.from([0x05, 0x00, 0x03, 0x01, 0x02, 0x01, 0x4e, 0x2d]),
          reserveOrLinkId: 'LINK-123',
        },
        ver
      );
      const subRespBuf = encodeCmppSubmitResp(
        { sequenceId: 11, msgId, result: 0 },
        ver
      );
      const dlvBuf = encodeCmppDeliver(
        {
          sequenceId: 12,
          msgId: generateCmppMsgId(9),
          destId: '10690001',
          serviceId: 'SMSLAB',
          tpPid: 0,
          tpUdhi: 0,
          msgFmt: 0,
          srcTerminalId: '13800138000',
          srcTerminalType: 0,
          registeredDelivery: 1,
          msgContent: Buffer.alloc(0),
          report: {
            msgId,
            stat: 'DELIVRD',
            submitTime: '2612011430',
            doneTime: '2612011431',
            destTerminalId: '13800138000',
            smscSequence: 11,
          },
          reserveOrLinkId: '',
        },
        ver
      );

      const parser = new LengthPrefixedFrameParser();
      const frames = feedArbitraryChunks(
        parser,
        Buffer.concat([connBuf, connRespBuf, subBuf, subRespBuf, dlvBuf])
      );
      assert.equal(frames.length, 5);

      const cDec = decodeCmppConnect(frames[0]);
      assert.equal(cDec.sourceAddr, '100001');
      assert.equal(cDec.version, ver === 'cmpp3' ? 0x30 : 0x20);

      const crDec = decodeCmppConnectResp(frames[1], ver);
      assert.equal(crDec.status, 0);

      const sDec = decodeCmppSubmit(frames[2], ver);
      assert.equal(sDec.pkTotal, 2);
      assert.equal(sDec.tpUdhi, 1);
      assert.equal(sDec.destTerminalIds[0], '13800138000');
      // Verify exact CMPP 2.0 / 3.0 wire frame length per China Mobile specification
      const expectedSubmitLen = ver === 'cmpp3' ? 163 + 32 * 1 + 8 : 138 + 21 * 1 + 8;
      assert.equal(subBuf.length, expectedSubmitLen, `Exact ${ver} SUBMIT length mismatch`);

      const srDec = decodeCmppSubmitResp(frames[3], ver);
      assert.equal(srDec.msgId.toString('hex'), msgId.toString('hex'));

      const dDec = decodeCmppDeliver(frames[4], ver);
      assert.equal(dDec.report?.stat, 'DELIVRD');
      assert.equal(dDec.report?.msgId.toString('hex'), msgId.toString('hex'));
    }
  });

  it('round-trips SGIP 1.2 frames with 4-byte MessageLength and 12-byte SequenceNumber', () => {
    const seq = { nodeId: 3000010003, timestamp: 1201143000, seqId: 99 };
    const bind = encodeSgipBind({
      seq,
      loginType: 1,
      loginName: '10003',
      loginPassword: 'pw',
      reserve: '',
    });
    const sub = encodeSgipSubmit({
      seq: { ...seq, seqId: 100 },
      spNumber: '10690003',
      chargeNumber: '000000000000000000000',
      userNumbers: ['13900139000'],
      corpId: '10003',
      serviceType: 'SMSLAB',
      feeType: 1,
      feeValue: '0',
      givenValue: '0',
      agentFlag: 0,
      morelatetoMTFlag: 2,
      priority: 0,
      expireTime: '',
      scheduleTime: '',
      reportFlag: 1,
      tpPid: 0,
      tpUdhi: 1,
      messageCoding: 8,
      messageType: 0,
      messageContent: Buffer.from([0x05, 0x00, 0x03, 0x02, 0x02, 0x01, 0x4e, 0x2d]),
      reserve: '',
    });
    const rpt = encodeSgipReport({
      seq: { nodeId: 3999000001, timestamp: 1201143001, seqId: 1 },
      submitSeq: { ...seq, seqId: 100 },
      reportType: 0,
      userNumber: '13900139000',
      state: 0,
      errorCode: 0,
      reserve: '',
    });

    const parser = new LengthPrefixedFrameParser(20);
    const frames = feedArbitraryChunks(parser, Buffer.concat([bind, sub, rpt]));
    assert.equal(frames.length, 3);

    assert.equal(decodeSgipBind(frames[0]).loginName, '10003');
    const subDec = decodeSgipSubmit(frames[1]);
    assert.equal(subDec.messageContent.length, 8);
    assert.equal(subDec.tpUdhi, 1);
    const rptDec = decodeSgipReport(frames[2]);
    assert.equal(rptDec.submitSeq.seqId, 100);
    assert.equal(rptDec.state, 0);

    // Verify SGIP DELIVER inspection decodes UserNumber, SPNumber and summary
    const dlv = encodeSgipDeliver({
      seq: { nodeId: 3999000001, timestamp: 1201143002, seqId: 2 },
      userNumber: '8613900139000',
      spNumber: '10690003',
      tpPid: 0,
      tpUdhi: 0,
      messageCoding: 0,
      messageContent: Buffer.from('TD'),
      reserve: '',
    });
    const inspected = inspectSgipPacket(dlv);
    assert.ok(inspected.summary.includes('DELIVER_MO from=8613900139000'));
    assert.ok(inspected.fields.some((f) => f.name === 'UserNumber' && f.value === '8613900139000'));
  });

  it('round-trips SMGP 3.0 frames with 7-byte auth padding, TLVs, and binary 10B MsgID report', () => {
    const auth = computeSmgpAuthClient('100004', 'secret', '1201143000');
    assert.equal(auth.length, 16);

    const login = encodeSmgpLogin({
      sequenceId: 1,
      clientId: '100004',
      sharedSecret: 'secret',
      timestampStr: '1201143000',
      timestampNum: 1201143000,
    });
    const sub = encodeSmgpSubmit({
      sequenceId: 2,
      msgType: 6,
      needReport: 1,
      priority: 1,
      serviceId: 'SMSLAB',
      feeType: '00',
      feeCode: '000000',
      fixedFee: '000000',
      msgFormat: 8,
      validTime: '',
      atTime: '',
      srcTermId: '10690004',
      chargeTermId: '',
      destTermIds: ['13300133000'],
      msgContent: Buffer.from([0x06, 0x08, 0x04, 0x00, 0x01, 0x02, 0x01, 0x4e, 0x2d]),
      reserve: '',
      tlvs: [
        makeUInt8Tlv(SMGP_TLV_TAG.TP_UDHI, 1),
        makeUInt8Tlv(SMGP_TLV_TAG.PK_TOTAL, 2),
        makeUInt8Tlv(SMGP_TLV_TAG.PK_NUMBER, 1),
      ],
    });
    // Include tricky bytes (0x20 space, 0x00 null, 0x73 's') inside 10B binary MsgID!
    const trickyMsgId = Buffer.from([0x00, 0x20, 0x73, 0xff, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
    const subResp = encodeSmgpSubmitResp({
      sequenceId: 2,
      msgId: trickyMsgId,
      status: 0,
    });
    const rptContent = encodeSmgpStatusReportContent({
      msgId: trickyMsgId,
      submitDate: '2612011430',
      doneDate: '2612011430',
      stat: 'DELIVRD',
      err: '000',
    });
    const dlv = encodeSmgpDeliver({
      sequenceId: 3,
      msgId: generateSmgpMsgId(9),
      isReport: 1,
      msgFormat: 0,
      recvTime: '20261201143000',
      srcTermId: '13300133000',
      destTermId: '10690004',
      msgContent: rptContent,
      reserve: '',
      tlvs: [],
    });

    const parser = new LengthPrefixedFrameParser();
    const frames = feedArbitraryChunks(
      parser,
      Buffer.concat([login, sub, subResp, dlv])
    );
    assert.equal(frames.length, 4);

    assert.equal(decodeSmgpLogin(frames[0]).clientId, '100004');
    const subDec = decodeSmgpSubmit(frames[1]);
    assert.equal(getSmgpTlvUInt8(subDec.tlvs, SMGP_TLV_TAG.TP_UDHI), 1);
    assert.equal(getSmgpTlvUInt8(subDec.tlvs, SMGP_TLV_TAG.PK_TOTAL), 2);
    assert.equal(
      decodeSmgpSubmitResp(frames[2]).msgId.toString('hex'),
      trickyMsgId.toString('hex')
    );

    const dlvDec = decodeSmgpDeliver(frames[3]);
    assert.equal(dlvDec.report?.msgIdHex, trickyMsgId.toString('hex'));
    assert.equal(dlvDec.report?.stat, 'DELIVRD');

    // Also verify 20-char ASCII hex fallback
    const asciiHexRpt = Buffer.from(
      `id:${trickyMsgId.toString('hex')} sub:001 dlvrd:001 submit date:2612011430 done date:2612011430 stat:DELIVRD err:000 text:ok`,
      'ascii'
    );
    const hexParsed = decodeSmgpStatusReportContent(asciiHexRpt);
    assert.equal(hexParsed?.msgIdHex, trickyMsgId.toString('hex'));
  });
});
