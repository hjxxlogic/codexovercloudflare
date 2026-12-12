import { SecureChannel } from '../../../packages/channel/src/secure.ts';
import { relayPath } from './routes.ts';

import {
  Channel,
  ChannelError,
} from '../../../packages/channel/src/endpoint.ts';
export { ChannelError };
type Packet = Record<string, any>;
export function endpointHost(path: string, data?: unknown) {
  return (
    path.match(
      /^\/(?:admin\/)?hosts\/([\w-]+)\/(?:projects|project-management|thread-management|probe|threads|files|terminal|configuration|ide-setup|build)(?:[/?]|$)/,
    )?.[1] ||
    path.match(/^\/sessions\/([\w-]+)~/)?.[1] ||
    (/^\/sessions(?:[/?]|$)/.test(path)
      ? (data as { hostId?: string } | undefined)?.hostId ||
        new URL(path, location.origin).searchParams.get('hostId') ||
        ''
      : '')
  );
}
const channels = new Map<string, Channel>();
function channel(host: string, admin = false, target = 'agent') {
  const key = relayPath('') + ':' + host + ':' + admin + ':' + target;
  let c = channels.get(key);
  if (!c) {
    const socket = new WebSocket(
      location.origin.replace(/^http/, 'ws') +
        relayPath(
          `/ws/v1/channel/${host}?admin=${admin ? '1' : '0'}&target=${encodeURIComponent(target)}`,
        ),
    );
    c = new Channel(
      socket,
      () => SecureChannel.create(true, 'pending'),
      () => {
        if (channels.get(key) === c) channels.delete(key);
      },
    );
    channels.set(key, c);
  }
  return c;
}
export async function endpointRequest(
  path: string,
  data: unknown,
  requestId: string,
  signal?: AbortSignal,
  intent?: { instance: string; ack?: boolean },
  headers?: Record<string, string>,
) {
  const host = endpointHost(path, data),
    admin = path.startsWith('/admin/');
  const target = (data as { target?: string } | undefined)?.target || 'agent';
  if (/\/configuration$/.test(path) && data === undefined) {
    const response = await fetch(
      relayPath(`/api/v1/admin/hosts/${host}/connections`),
      { signal },
    );
    const result: any = await response.json();
    if (!response.ok)
      throw new ChannelError(
        result.error?.code || 'HTTP_ERROR',
        result.error?.message || '读取在线目标失败',
        response.status,
      );
    const settled = await Promise.allSettled(
      (result.targets as string[]).map(async (id) => {
        const packet = await channel(host, true, id).request(
          { path, body: null, requestId },
          signal,
        );
        if (packet.error) throw new Error(packet.error.code);
        return { ...packet.data, id };
      }),
    );
    return {
      type: 'response',
      data: {
        targets: settled.flatMap((r) =>
          r.status === 'fulfilled' ? [r.value] : [],
        ),
      },
    };
  }
  return channel(host, admin, target).request(
    {
      path,
      body: data === undefined ? null : data,
      requestId,
      ...(intent ? { intent } : {}),
      ...(headers ? { headers } : {}),
    },
    signal,
  );
}
// A logical stream presents the existing browser WebSocket interface while all
// paths, session IDs and messages stay inside the encrypted endpoint channel.
class EndpointWebSocket extends EventTarget {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState = 0;
  bufferedAmount = 0;
  binaryType: BinaryType = 'blob';
  extensions = '';
  protocol = '';
  onopen: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  private id = crypto.randomUUID();
  private c: Channel;
  constructor(
    readonly url: string,
    host: string,
    path: string,
  ) {
    super();
    this.c = channel(host);
    queueMicrotask(() => {
      try {
        this.c.open(this.id, path, (p) => this.packet(p));
      } catch {
        this.close(1006);
      }
    });
  }
  private packet(packet: Packet) {
    if (this.readyState === 3) return;
    if (packet.type === 'opened') {
      this.readyState = 1;
      const e = new Event('open');
      this.dispatchEvent(e);
      this.onopen?.(e);
      if (packet.frame) this.packet({ type: 'stream', frame: packet.frame });
    } else if (packet.type === 'stream') {
      const e = new MessageEvent('message', {
        data: JSON.stringify(packet.frame),
      });
      this.dispatchEvent(e);
      this.onmessage?.(e);
    } else if (packet.type === 'closed') this.close(packet.code || 1006);
  }
  send(value: string | ArrayBufferLike | Blob | ArrayBufferView) {
    if (this.readyState !== 1)
      throw new DOMException('Socket not open', 'InvalidStateError');
    if (typeof value !== 'string')
      throw new TypeError('Endpoint stream requires JSON text');
    this.c.stream(this.id, JSON.parse(value));
  }
  close(code = 1000, reason = '') {
    if (this.readyState === 3) return;
    this.readyState = 3;
    try {
      this.c.end(this.id, reason === 'discard-if-empty');
    } catch {
      /* physical link already closed */
    }
    const event = new CloseEvent('close', { code, reason });
    this.dispatchEvent(event);
    this.onclose?.(event);
  }
}
export function businessSocket(url: string): WebSocket {
  const path = new URL(url).pathname.replace(/^\/guest/, '');
  const host =
    path.match(/^\/ws\/v1\/(?:web|history|cli)\/([\w-]+)~/)?.[1] ||
    path.match(/^\/ws\/v1\/hosts\/([\w-]+)/)?.[1];
  return host
    ? (new EndpointWebSocket(url, host, path) as unknown as WebSocket)
    : new WebSocket(url);
}
