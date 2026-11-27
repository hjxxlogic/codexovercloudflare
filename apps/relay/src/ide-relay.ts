import { DurableObject } from 'cloudflare:workers';
import { hostStub, json, token, type Env } from './common.ts';

const chunkSize = 64 * 1024;
const windowSize = 8;
const messageLimit = 8 * 1024 * 1024;
const hop =
  /^(?:connection|keep-alive|proxy-connection|transfer-encoding|upgrade|expect|te|trailer|content-length|sec-websocket-(?!protocol$).*)$/i;

type Frame = {
  id: string;
  op: string;
  data: string;
  fin: boolean;
  text: boolean;
  headers: [string, string][];
  status: number;
  protocol: string;
};

function toBase64(bytes: Uint8Array) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192)
    s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}

class Exchange {
  private browser?: WebSocket;
  private response?: ReadableStreamDefaultController<Uint8Array>;
  private reader?: ReadableStreamDefaultReader<Uint8Array>;
  private incoming: Uint8Array[] = [];
  private incomingBytes = 0;
  private outgoing: { bytes: Uint8Array; text: boolean; offset: number }[] = [];
  private outgoingBytes = 0;
  private remainder = new Uint8Array(0) as Uint8Array;
  private canWrite = true;
  private credit = 0;
  private done = false;
  private timer: ReturnType<typeof setTimeout>;
  constructor(
    private req: Request,
    private send: (msg: object) => void,
    private resolve: (r: Response) => void,
    private release: () => void,
    private hasRoom: (n: number) => boolean,
  ) {
    this.timer = setTimeout(() => this.finish(false), 30000);
  }
  get bufferedBytes() {
    return this.incomingBytes + this.outgoingBytes;
  }
  open() {
    const url = new URL(this.req.url);
    const headers = new Headers(this.req.headers);
    const ws = headers.get('Upgrade')?.toLowerCase() === 'websocket';
    for (const name of (headers.get('connection') || '').split(',')) {
      if (name.trim()) headers.delete(name.trim());
    }
    for (const name of [...headers.keys()]) {
      if (
        hop.test(name) ||
        /^(?:x-coc-|cf-|authorization$|proxy-authorization$)/i.test(name)
      )
        headers.delete(name);
    }
    headers.set('Host', url.host);
    headers.set('Accept-Encoding', 'identity');
    this.reader = this.req.body?.getReader();
    this.send({
      op: 'open',
      method: this.req.method,
      target: url.pathname + url.search,
      headers: [...headers],
      ws,
      body: !!this.reader,
    });
    this.req.signal.addEventListener('abort', this.abort, { once: true });
    if (this.req.signal.aborted) this.abort();
  }
  private abort = () => this.finish(false);
  finish(ok: boolean, cancelled = false) {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.timer);
    this.req.signal.removeEventListener('abort', this.abort);
    this.release();
    if (!ok) {
      try {
        this.send({ op: 'cancel' });
      } catch {
        /* disconnected */
      }
    }
    void this.reader?.cancel().catch(() => {});
    this.browser?.close(ok ? 1000 : 1011, 'Editor connection closed');
    if (ok || cancelled) this.response?.close();
    else this.response?.error(new Error('Editor connection closed'));
    this.resolve(new Response('Editor unavailable', { status: 502 }));
  }
  private grant(count: number) {
    if (count <= 0 || this.done) return;
    this.credit += count;
    this.send({ op: 'credit', count });
  }
  private nextMessage() {
    const next = this.outgoing[0];
    if (!this.canWrite || !next) return;
    this.canWrite = false;
    const bytes = next.bytes.subarray(next.offset, next.offset + chunkSize);
    const fin = next.offset + bytes.length === next.bytes.length;
    this.send({ op: 'input', data: toBase64(bytes), text: next.text, fin });
    next.offset += bytes.length;
    if (fin) {
      this.outgoingBytes -= next.bytes.length;
      this.outgoing.shift();
    }
  }
  private async upload() {
    try {
      if (!this.reader || !this.canWrite) return this.finish(false);
      this.canWrite = false;
      while (!this.remainder.length) {
        const { value, done } = await this.reader.read();
        if (this.done) return;
        if (done) {
          this.send({ op: 'input', data: '', fin: true });
          return;
        }
        this.remainder = value;
      }
      this.send({
        op: 'input',
        data: toBase64(this.remainder.subarray(0, chunkSize)),
        fin: false,
      });
      this.remainder = this.remainder.subarray(chunkSize);
      this.canWrite = true;
    } catch {
      this.finish(false);
    }
  }
  private upgrade(protocol: string) {
    if (
      this.req.headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
      this.browser ||
      this.response
    )
      throw new Error('Unexpected editor upgrade');
    const pair = new WebSocketPair();
    this.browser = pair[1];
    this.browser.binaryType = 'arraybuffer';
    this.browser.addEventListener('message', ({ data }) => {
      try {
        const text = typeof data === 'string';
        const bytes = text
          ? new TextEncoder().encode(data)
          : new Uint8Array(data);
        if (
          !this.hasRoom(bytes.length) ||
          this.outgoingBytes + bytes.length > messageLimit ||
          this.outgoing.length >= 128
        )
          return this.finish(false);
        this.outgoingBytes += bytes.length;
        this.outgoing.push({ bytes, text, offset: 0 });
        this.nextMessage();
      } catch {
        this.finish(false);
      }
    });
    this.browser.addEventListener('close', this.abort);
    this.browser.addEventListener('error', this.abort);
    this.browser.accept();
    this.resolve(
      new Response(null, {
        status: 101,
        webSocket: pair[0],
        headers: protocol ? { 'Sec-WebSocket-Protocol': protocol } : {},
      }),
    );
    this.grant(windowSize);
  }
  receive(frame: Frame) {
    if (frame.op === 'close' || frame.op === 'end')
      return this.finish(frame.op === 'end');
    if (frame.op === 'pull') {
      if (!this.browser) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.finish(false), 30000);
        return void this.upload();
      }
      this.canWrite = true;
      return this.nextMessage();
    }
    if (frame.op === 'upgrade' || frame.op === 'head') clearTimeout(this.timer);
    if (frame.op === 'upgrade') return this.upgrade(frame.protocol);
    if (frame.op === 'head') {
      if (this.response || this.browser)
        throw new Error('Duplicate editor response');
      const headers = new Headers(frame.headers);
      for (const key of [...headers.keys()])
        if (hop.test(key)) headers.delete(key);
      const noBody =
        this.req.method === 'HEAD' || [204, 205, 304].includes(frame.status);
      const body = noBody
        ? null
        : new ReadableStream<Uint8Array>(
            {
              start: (c) => {
                this.response = c;
              },
              pull: (c) => this.grant((c.desiredSize ?? 0) - this.credit),
              cancel: () => {
                this.response = undefined;
                this.finish(false);
              },
            },
            { highWaterMark: windowSize },
          );
      this.resolve(
        new Response(body, {
          status: frame.status,
          headers,
          encodeBody: 'manual',
        }),
      );
      return;
    }
    if (
      frame.op !== 'data' ||
      this.credit <= 0 ||
      frame.data.length > 4 * Math.ceil(chunkSize / 3)
    )
      throw new Error('Invalid editor data');
    this.credit--;
    const bytes = Uint8Array.from(atob(frame.data), (c) => c.charCodeAt(0));
    if (this.response) {
      this.response.enqueue(bytes);
      return;
    }
    if (
      !this.browser ||
      !this.hasRoom(bytes.length) ||
      this.incomingBytes + bytes.length > messageLimit ||
      this.incoming.length >= 4096
    )
      throw new Error('Invalid editor message');
    this.incoming.push(bytes);
    this.incomingBytes += bytes.length;
    if (frame.fin) {
      const msg = new Uint8Array(this.incomingBytes);
      let offset = 0;
      for (const part of this.incoming) {
        msg.set(part, offset);
        offset += part.length;
      }
      this.browser.send(
        frame.text
          ? new TextDecoder('utf-8', { fatal: true }).decode(msg)
          : msg,
      );
      this.incoming = [];
      this.incomingBytes = 0;
    }
    this.grant(1);
  }
}

export class IdeRelayDO extends DurableObject<Env> {
  private active = new Map<string, Exchange>();
  private starting?: Promise<Response>;
  private agent() {
    return this.ctx.getWebSockets('agent').find((ws) => ws.readyState === 1);
  }
  private async start(host: string) {
    const prior = await this.ctx.storage.get<{ ticket: string; until: number }>(
      'pending',
    );
    if (prior && prior.until > Date.now()) return json({ ok: true });
    const ticket = token();
    await this.ctx.storage.put('pending', {
      ticket,
      until: Date.now() + 15000,
    });
    const result = await hostStub(this.env, host).fetch(
      'https://internal/ide-start',
      {
        headers: { 'x-host': host, 'x-ide-ticket': ticket },
      },
    );
    if (!result.ok) await this.ctx.storage.delete('pending');
    return result;
  }
  async fetch(req: Request) {
    // Only the Worker constructs these internal operation headers.
    const op = req.headers.get('x-coc-ide-operation');
    const requestId = req.headers.get('x-coc-ide-request');
    if (op === 'cancel') {
      if (requestId) this.active.get(requestId)?.finish(false, true);
      return new Response(null, { status: 204 });
    }
    if (op === 'attach') {
      const ticket = req.headers.get('authorization');
      const valid = await this.ctx.storage.transaction(async (tx) => {
        const pending = await tx.get<{ ticket: string; until: number }>(
          'pending',
        );
        if (
          !pending ||
          pending.until <= Date.now() ||
          ticket !== 'Bearer ' + pending.ticket
        )
          return false;
        await tx.delete('pending');
        return true;
      });
      if (!valid) return new Response(null, { status: 403 });
      const pair = new WebSocketPair();
      const old = this.agent();
      if (old) {
        this.disconnect(old);
        old.close(1012, 'Agent replaced');
      }
      this.ctx.acceptWebSocket(pair[1], ['agent']);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (op !== 'proxy' && op !== 'start')
      return new Response(null, { status: 404 });
    const agent = this.agent();
    if (!agent) {
      this.starting ??= this.start(req.headers.get('x-coc-ide-host')!).finally(
        () => {
          this.starting = undefined;
        },
      );
      const started = await this.starting;
      if (!started.ok) return started.clone();
      if (op === 'proxy')
        return new Response('Editor connecting', {
          status: 503,
          headers: { 'Retry-After': '1' },
        });
    }
    if (op === 'start') {
      if (!agent) return json({ ok: true });
      const host = req.headers.get('x-coc-ide-host')!;
      return hostStub(this.env, host).fetch('https://internal/ide-start', {
        headers: { 'x-host': host },
      });
    }
    if (this.active.size >= 32)
      return new Response('Editor busy', { status: 503 });
    const id = requestId ?? crypto.randomUUID();
    return new Promise<Response>((resolve) => {
      const exchange = new Exchange(
        req,
        (msg) => agent!.send(JSON.stringify({ ...msg, id })),
        resolve,
        () => this.active.delete(id),
        (n) => {
          for (const stream of this.active.values()) n += stream.bufferedBytes;
          return n <= 32 * 1024 * 1024;
        },
      );
      this.active.set(id, exchange);
      try {
        exchange.open();
      } catch {
        exchange.finish(false);
      }
    });
  }
  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    if (ws !== this.agent()) return;
    if (typeof data !== 'string' || data.length > 256 * 1024)
      return ws.close(1009, 'Invalid frame');
    const frame: Frame = JSON.parse(data);
    const exchange = this.active.get(frame.id);
    try {
      exchange?.receive(frame);
    } catch {
      exchange?.finish(false);
    }
  }
  private disconnect(ws: WebSocket) {
    if (this.agent() && ws !== this.agent()) return;
    for (const exchange of this.active.values()) exchange.finish(false);
  }
  webSocketClose(ws: WebSocket) {
    this.disconnect(ws);
    ws.close();
  }
  webSocketError(ws: WebSocket) {
    this.disconnect(ws);
    ws.close(1011, 'Disconnected');
  }
}
