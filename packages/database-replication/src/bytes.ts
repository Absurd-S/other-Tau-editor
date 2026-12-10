import { Buffer as BrowserBuffer } from "buffer";

const host = globalThis as typeof globalThis & { Buffer?: typeof BrowserBuffer };
export const Buffer = host.Buffer ?? BrowserBuffer;
export type Buffer = BrowserBuffer;

const typedArrayTag = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag
)!.get!;

export function isReplicaBytes(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array ||
    (ArrayBuffer.isView(value) && Reflect.apply(typedArrayTag, value, []) === "Uint8Array")
  );
}

const encoder = new TextEncoder(),
  decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export function encodeUtf8(value: string): Buffer {
  const bytes = encoder.encode(value);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function decodeUtf8(value: Uint8Array): string {
  return decoder.decode(value);
}
