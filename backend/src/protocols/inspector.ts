import type { ChannelConfig, ProtocolType } from '@sms-lab/shared';
import type { InspectedPacketMeta, ISmsClient } from './common.js';
import { CmppClient } from './cmpp/client.js';
import { inspectCmppPacket } from './cmpp/codec.js';
import { SmsHttpClient } from './http-sms/client.js';
import { HttpGwClient } from './http-gw/client.js';
import { inspectHttpGwPacket } from './http-gw/codec.js';
import { HttpV3Client, type HttpV3ClientOptions } from './http-v3/client.js';
import { inspectHttpV3Packet } from './http-v3/codec.js';
import { SgipClient } from './sgip/client.js';
import { inspectSgipPacket } from './sgip/codec.js';
import { SmgpClient } from './smgp/client.js';
import { inspectSmgpPacket } from './smgp/codec.js';
import { SmppClient } from './smpp/client.js';
import { inspectSmppPacket } from './smpp/codec.js';

export function createSmsClient(
  channel: ChannelConfig,
  options?: HttpV3ClientOptions
): ISmsClient {
  switch (channel.protocol) {
    case 'cmpp2':
    case 'cmpp3':
      return new CmppClient(channel);
    case 'sgip12':
      return new SgipClient(channel);
    case 'smgp3':
      return new SmgpClient(channel);
    case 'smpp34':
      return new SmppClient(channel);
    case 'http_plain':
    case 'http_techown':
      return new SmsHttpClient(channel);
    case 'http_gw':
      return new HttpGwClient(channel);
    case 'http_v3':
      return new HttpV3Client(channel, options);
  }
}

export function inspectProtocolPacket(
  protocol: ProtocolType,
  frame: Buffer
): InspectedPacketMeta {
  switch (protocol) {
    case 'cmpp2':
    case 'cmpp3':
      return inspectCmppPacket(frame, protocol);
    case 'sgip12':
      return inspectSgipPacket(frame);
    case 'smgp3':
      return inspectSmgpPacket(frame);
    case 'smpp34':
      return inspectSmppPacket(frame);
    case 'http_plain':
    case 'http_techown':
    case 'http_gw':
      return inspectHttpGwPacket(frame);
    case 'http_v3':
      return inspectHttpV3Packet(frame);
  }
}
