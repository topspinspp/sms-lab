import type { ChannelConfig, MockGatewayConfig } from './types.js';

// A built-in row can be edited. Its original ID alone does not establish
// that traffic still terminates at a running local simulator.
export function isLocalMock(channel: ChannelConfig, mocks: MockGatewayConfig[]): boolean {
  const host = channel.host.trim().toLowerCase();
  return channel.enabled !== false && channel.isBuiltinMock &&
    ['127.0.0.1', 'localhost', '::1'].includes(host) &&
    mocks.some((m) => m.running && m.protocol === channel.protocol && m.port === channel.port &&
      (m.host === host || m.host === '::' ||
        (host !== '::1' && ['0.0.0.0', '127.0.0.1', 'localhost'].includes(m.host))));
}

// Only send the reviewed endpoint and revision. Never copy secrets into a run.
export function dispatchTarget(channel: ChannelConfig, mocks: MockGatewayConfig[]) {
  const { id, host, port, protocol, updatedAt } = channel;
  return { id, host, port, protocol, updatedAt, local: isLocalMock(channel, mocks) };
}

export type DispatchTarget = ReturnType<typeof dispatchTarget>;
