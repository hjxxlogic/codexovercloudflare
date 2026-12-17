import { AppError } from '../../../packages/protocol/src/admission.ts';
import { Channel } from '../../../packages/channel/src/endpoint.ts';
import { CommandDelivery } from '../../web/src/delivery.ts';
import { McpCipher } from './mcp-cipher.ts';
import { hostStub, type Auth, type Env } from './common.ts';

export async function openEndpoint(env: Env, auth: Auth) {
  const response = await hostStub(env, auth.hostId!).fetch(
    'https://internal/channel?target=agent',
    {
      headers: {
        Upgrade: 'websocket',
        'x-host': auth.hostId!,
        'x-auth': encodeURIComponent(JSON.stringify(auth)),
      },
    },
  );
  const socket = response.webSocket;
  if (!socket)
    throw new AppError('HOST_OFFLINE', 'Host channel unavailable', 503);
  const channel = new Channel(
    socket as unknown as WebSocket,
    async () => new McpCipher(),
    () => {},
  );
  socket.accept();
  return channel;
}
export async function endpointCall(
  channel: Channel,
  path: string,
  body: unknown = null,
  requestId: string = crypto.randomUUID(),
  intent?: { instance: string; ack?: boolean },
  timeoutMs?: number,
) {
  const packet = await channel.request(
    {
      path,
      body,
      requestId,
      ...(intent ? { intent } : {}),
    },
    undefined,
    timeoutMs,
  );
  if (packet.error)
    throw new AppError(
      packet.error.code,
      packet.error.message,
      packet.error.status || 409,
    );
  return packet.data;
}

export async function submitCommand(
  channel: Channel,
  storage: DurableObjectStorage,
  session: string,
  writer: string,
  command: { action: string; requestId: string; [key: string]: unknown },
) {
  const key = 'outbox:' + session + ':' + writer;
  const id = crypto.randomUUID();
  let finish!: (result: any) => void, fail!: (reason: unknown) => void;
  const completed = new Promise<any>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const delivery = new CommandDelivery(
    {
      record: async (_name, value) =>
        value === undefined ? storage.get(key) : storage.put(key, value),
    },
    (frame) => {
      if (frame.requestId === command.requestId) finish(frame);
    },
  );
  const claim = await delivery.claim();
  const { ticket } = await endpointCall(
    channel,
    '/sessions/' + session + '/attach',
    claim,
  );
  const send = (frame: unknown) => channel.stream(id, frame);
  let submitted = false,
    chain = Promise.resolve();
  const timeout = setTimeout(
    () =>
      fail(
        new AppError(
          'RESULT_UNKNOWN',
          'Retry using the original request ID',
          504,
        ),
      ),
    30000,
  );
  try {
    channel.open(id, '/ws/v1/web/' + session, (packet) => {
      chain = chain
        .then(async () => {
          if (packet.type === 'closed')
            throw new AppError('RESULT_UNKNOWN', 'Host link closed', 503);
          if (packet.type === 'opened') return send({ type: 'auth', ticket });
          const frame = packet.frame;
          if (frame?.error)
            throw new AppError(frame.error.code, frame.error.message, 409);
          if (
            command.action === 'models' &&
            frame?.type === 'ack' &&
            frame.requestId === command.requestId
          )
            finish(frame);
          if (frame?.type === 'attached')
            await delivery.connect(send, {
              control: frame.control,
              controller: frame.controller,
            });
          else if (
            ['delivery-window', 'delivery-result', 'delivery-reset'].includes(
              frame?.type,
            )
          ) {
            await delivery.receive(frame);
            if (delivery.ready && !submitted) {
              submitted = true;
              if (command.action === 'models') send(command);
              else if (!(await delivery.replayResult(command.requestId)))
                await delivery.submit(command);
            }
          }
        })
        .catch(fail);
    });
    const result = await completed;
    if (result.error)
      throw new AppError(result.error.code, result.error.message, 409);
    return result.result ?? { accepted: true };
  } finally {
    clearTimeout(timeout);
    delivery.disconnect();
    channel.end(id);
  }
}
