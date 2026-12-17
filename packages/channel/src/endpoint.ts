type Packet = Record<string, any>;
export class ChannelError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 409,
  ) {
    super(message);
  }
}
export interface EndpointCipher {
  readonly publicKey: string;
  readonly ready: boolean;
  binding(value: string): void;
  exchange(peer: string): string;
  accept(header: string): void;
  seal(text: string): string;
  open(cipher: string): string;
  close(): void;
}
export class Channel {
  private cipher?: EndpointCipher;
  private parts = '';
  private waiting: Packet[] = [];
  private bytes = 0;
  private closed = false;
  private streams = new Map<string, (packet: Packet) => void>();
  private pending = new Map<
    string,
    {
      resolve: (value: Packet) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      abort: () => void;
    }
  >();
  private opening: ReturnType<typeof setTimeout>;
  private tail = Promise.resolve();
  constructor(
    private socket: WebSocket,
    private createCipher: () => Promise<EndpointCipher>,
    private onClosed: () => void,
  ) {
    this.opening = setTimeout(() => this.close(), 30000);
    this.socket.onmessage = (event) => {
      this.tail = this.tail
        .then(() => this.frame(JSON.parse(event.data)))
        .catch(() => this.close());
    };
    this.socket.onclose = (event) => this.close(event.code);
    this.socket.onerror = () => this.close();
  }
  private async frame(d: Packet) {
    if (this.closed) return;
    if (d.type === 'channel-error') {
      this.close(
        1011,
        new ChannelError(d.error.code, d.error.message, d.error.status),
      );
    } else if (d.type === 'channel-welcome') {
      // The connection ID is assigned before key generation and survives the handshake.
      this.cipher = await this.createCipher();
      if (this.closed) {
        this.cipher.close();
        return;
      }
      this.socket.send(
        JSON.stringify({ type: 'channel-connect', key: this.cipher.publicKey }),
      );
    } else if (d.type === 'channel-key') {
      this.cipher!.binding(d.binding);
      const header = this.cipher!.exchange(d.data);
      this.socket.send(
        JSON.stringify({ type: 'channel-header', data: header }),
      );
    } else if (d.type === 'channel-header') {
      this.cipher!.accept(d.data);
      clearTimeout(this.opening);
      const waiting = this.waiting;
      this.waiting = [];
      this.bytes = 0;
      for (const packet of waiting) this.send(packet);
    } else if (d.type === 'channel-data') {
      const part = this.cipher!.open(d.data);
      if (
        !part ||
        !['0', '1'].includes(part[0]) ||
        new TextEncoder().encode(this.parts + part.slice(1)).length >
          8 * 1024 * 1024
      )
        throw new Error('Invalid endpoint fragments');
      this.parts += part.slice(1);
      if (part[0] === '0') return;
      const packet = JSON.parse(this.parts);
      this.parts = '';
      if (packet.type === 'response') {
        const p = this.pending.get(packet.id);
        if (p) {
          this.pending.delete(packet.id);
          clearTimeout(p.timer);
          p.abort();
          p.resolve(packet);
        }
      } else this.streams.get(packet.id)?.(packet);
    }
  }
  send(packet: Packet) {
    if (this.closed)
      throw new ChannelError(
        'RESULT_UNKNOWN',
        '连接已中断，请核对原请求结果',
        503,
      );
    const text = JSON.stringify(packet),
      bytes = new TextEncoder().encode(text).length;
    if (bytes > 8 * 1024 * 1024)
      throw new ChannelError('BACKPRESSURE', '消息超过传输预算', 429);
    if (!this.cipher?.ready) {
      if (this.waiting.length >= 1024 || this.bytes + bytes > 8 * 1024 * 1024) {
        this.close();
        throw new ChannelError('BACKPRESSURE', '连接队列已满', 429);
      }
      this.bytes += bytes;
      this.waiting.push(packet);
      return;
    }
    // Split at Unicode code point boundaries, preserving exact UTF-8 content.
    const encoder = new TextEncoder();
    let part = '',
      partBytes = 0;
    const flush = (last: boolean) => {
      if (this.socket.bufferedAmount > 8 * 1024 * 1024) {
        this.close();
        throw new ChannelError('BACKPRESSURE', '传输队列已满', 429);
      }
      this.socket.send(
        JSON.stringify({
          type: 'channel-data',
          data: this.cipher!.seal((last ? '1' : '0') + part),
        }),
      );
      part = '';
      partBytes = 0;
    };
    for (const char of text) {
      const size = encoder.encode(char).length;
      if (partBytes + size > 64 * 1024) flush(false);
      part += char;
      partBytes += size;
    }
    flush(true);
  }
  request(
    packet: Packet,
    signal?: AbortSignal,
    timeoutMs = 45000,
  ): Promise<Packet> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.pending.size >= 128)
      return Promise.reject(
        new ChannelError('BACKPRESSURE', '请求队列已满', 429),
      );
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        reject(
          signal?.aborted
            ? signal.reason
            : new ChannelError(
                'RESULT_UNKNOWN',
                '未收到端点确认，请恢复原请求',
                504,
              ),
        );
      };
      const timer = setTimeout(cancel, timeoutMs);
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        abort: () => signal?.removeEventListener('abort', cancel),
      });
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        this.send({ ...packet, type: 'request', id });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        reject(error);
      }
    });
  }
  open(id: string, path: string, listener: (packet: Packet) => void) {
    this.streams.set(id, listener);
    this.send({ type: 'open', id, path });
  }
  stream(id: string, frame: unknown) {
    this.send({ type: 'stream', id, frame });
  }
  end(id: string, discardIfEmpty = false) {
    this.streams.delete(id);
    if (!this.closed)
      this.send({
        type: 'close',
        id,
        ...(discardIfEmpty ? { discardIfEmpty } : {}),
      });
  }
  close(code = 1006, error?: ChannelError) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.opening);
    try {
      this.socket.close();
    } catch {
      /* peer already closed */
    }
    this.cipher?.close();
    this.parts = '';
    this.waiting = [];
    this.bytes = 0;
    this.onClosed();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.abort();
      p.reject(
        error ||
          new ChannelError('RESULT_UNKNOWN', '连接中断，请恢复原请求', 503),
      );
    }
    this.pending.clear();
    for (const listener of this.streams.values())
      listener({ type: 'closed', code });
    this.streams.clear();
  }
}
