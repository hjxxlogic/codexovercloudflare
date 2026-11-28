declare module 'sodium-javascript/crypto_secretstream.js' {
  export const crypto_secretstream_xchacha20poly1305_STATEBYTES: number;
  export function crypto_secretstream_xchacha20poly1305_init_push(
    s: Uint8Array,
    h: Uint8Array,
    k: Uint8Array,
  ): void;
  export function crypto_secretstream_xchacha20poly1305_init_pull(
    s: Uint8Array,
    h: Uint8Array,
    k: Uint8Array,
  ): void;
  export function crypto_secretstream_xchacha20poly1305_push(
    s: Uint8Array,
    o: Uint8Array,
    m: Uint8Array,
    ad: Uint8Array,
    t: number,
  ): number;
  export function crypto_secretstream_xchacha20poly1305_pull(
    s: Uint8Array,
    m: Uint8Array,
    t: Uint8Array,
    c: Uint8Array,
    ad: Uint8Array,
  ): number;
}
declare module 'sodium-javascript/crypto_scalarmult.js' {
  export function crypto_scalarmult_base(out: Uint8Array, k: Uint8Array): void;
  export function crypto_scalarmult(
    out: Uint8Array,
    k: Uint8Array,
    p: Uint8Array,
  ): void;
}
