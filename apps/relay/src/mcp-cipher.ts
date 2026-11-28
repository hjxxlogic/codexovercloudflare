import { Buffer } from 'node:buffer';
import { blake2b } from '@noble/hashes/blake2.js';
import * as stream from 'sodium-javascript/crypto_secretstream.js';
import * as curve from 'sodium-javascript/crypto_scalarmult.js';
import type { EndpointCipher } from '../../../packages/channel/src/endpoint.ts';

// The existing native endpoint uses libsodium crypto_kx and secretstream.
// Workerd cannot compile the browser wrapper's embedded WebAssembly at runtime.
export class McpCipher implements EndpointCipher {
  private secret = crypto.getRandomValues(new Uint8Array(32));
  private public = new Uint8Array(32);
  private ad = new Uint8Array();
  private push = new Uint8Array(
    stream.crypto_secretstream_xchacha20poly1305_STATEBYTES,
  );
  private pull = this.push.slice();
  private rx?: Uint8Array;
  ready = false;
  constructor() {
    curve.crypto_scalarmult_base(this.public, this.secret);
  }
  get publicKey() {
    return Buffer.from(this.public).toString('base64');
  }
  binding(value: string) {
    this.ad = new TextEncoder().encode(value);
  }
  exchange(peer: string) {
    const pk = Buffer.from(peer, 'base64'),
      shared = new Uint8Array(32);
    if (pk.length !== 32) throw Error('Invalid endpoint public key');
    curve.crypto_scalarmult(shared, this.secret, pk);
    if (!shared.some(Boolean)) throw Error('Invalid shared secret');
    const keys = blake2b(Buffer.concat([shared, this.public, pk]));
    this.rx = keys.slice(0, 32);
    const header = new Uint8Array(24);
    stream.crypto_secretstream_xchacha20poly1305_init_push(
      this.push,
      header,
      keys.subarray(32),
    );
    keys.fill(0);
    shared.fill(0);
    this.secret.fill(0);
    return Buffer.from(header).toString('base64');
  }
  accept(header: string) {
    if (!this.rx) throw Error('Invalid endpoint handshake');
    stream.crypto_secretstream_xchacha20poly1305_init_pull(
      this.pull,
      Buffer.from(header, 'base64'),
      this.rx,
    );
    this.rx.fill(0);
    this.rx = undefined;
    this.ready = true;
  }
  seal(text: string) {
    const input = Buffer.from(text),
      out = Buffer.alloc(input.length + 17);
    stream.crypto_secretstream_xchacha20poly1305_push(
      this.push,
      out,
      input,
      this.ad,
      0,
    );
    return out.toString('base64');
  }
  open(cipher: string) {
    if (!this.ready || cipher.length > 180000)
      throw Error('Invalid encrypted record');
    const input = Buffer.from(cipher, 'base64'),
      out = Buffer.alloc(input.length - 17),
      tag = new Uint8Array(1);
    const n = stream.crypto_secretstream_xchacha20poly1305_pull(
      this.pull,
      out,
      tag,
      input,
      this.ad,
    );
    if (tag[0] !== 0 || n !== out.length)
      throw Error('Invalid encrypted record');
    return out.toString('utf8');
  }
  close() {
    this.ready = false;
    this.secret.fill(0);
    this.push.fill(0);
    this.pull.fill(0);
    this.rx?.fill(0);
  }
}
