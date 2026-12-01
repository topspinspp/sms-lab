import type { ChannelConfig, ProtocolType } from '@sms-lab/shared';
import type { InspectedPacketMeta, ISmsClient } from './common.js';
import { CmppClient } from './cmpp/client.js';
import { inspectCmppPacket } from './cmpp/codec.js';
import { SgipClient } from './sgip/client.js';
import { inspectSgipPacket } from './sgip/codec.js';
import { SmgpClient } from './smgp/client.js';
import { inspectSmgpPacket } from './smgp/codec.js';

export function createSmsClient(channel: ChannelConfig): ISmsClient {
  switch (channel.protocol) {
    case 'cmpp2':
    case 'cmpp3':
      return new CmppClient(channel);
    case 'sgip12':
      return new SgipClient(channel);
    case 'smgp3':
      return new SmgpClient(channel);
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
  }
}
