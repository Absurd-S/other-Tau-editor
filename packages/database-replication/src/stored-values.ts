import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import { canonicalJson, readSqlValue, type SqlValue } from "@tau/db-schema/replication";
import { Buffer, decodeUtf8, encodeUtf8 } from "./bytes";

const keyPrefix = Buffer.from([0xa1, 1]);
const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const damagedReplicaStorage = () =>
  new Error("REPLICA_STORAGE_DAMAGED: 复制私有存储格式损坏，原材料保留");

export function writeStoredSqlValue(encoder: encoding.Encoder, input: SqlValue): void {
  const value = readSqlValue(input);
  switch (value.kind) {
    case "null":
      encoding.writeUint8(encoder, 0);
      return;
    case "integer": {
      encoding.writeUint8(encoder, 1);
      const integer = BigInt(value.value),
        number = Number(integer);
      if (Number.isSafeInteger(number)) {
        encoding.writeUint8(encoder, 0);
        encoding.writeVarInt(encoder, number);
      } else {
        encoding.writeUint8(encoder, 1);
        encoding.writeBigInt64(encoder, integer);
      }
      return;
    }
    case "real":
      encoding.writeUint8(encoder, 2);
      encoding.writeFloat64(encoder, value.value);
      return;
    case "text":
      encoding.writeUint8(encoder, 3);
      encoding.writeVarString(encoder, value.value);
      return;
    case "blob":
      encoding.writeUint8(encoder, 4);
      encoding.writeVarUint8Array(encoder, Buffer.from(value.value, "hex"));
  }
}

/** 先核对声明长度再分配数组或读取字节，损坏的短材料不能申请任意内存。 */
export class StoredValueReader {
  private readonly decoder: decoding.Decoder;
  constructor(private readonly bytes: Uint8Array) {
    this.decoder = decoding.createDecoder(bytes);
  }
  get position(): number {
    return this.decoder.pos;
  }
  private need(length: number): void {
    if (
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > this.bytes.length - this.decoder.pos
    )
      throw damagedReplicaStorage();
  }
  byte(): number {
    this.need(1);
    return decoding.readUint8(this.decoder);
  }
  uint(): number {
    this.need(1);
    const value = decoding.readVarUint(this.decoder);
    this.need(0);
    if (!Number.isSafeInteger(value) || value < 0) throw damagedReplicaStorage();
    return value;
  }
  count(): number {
    const count = this.uint();
    this.need(count);
    return count;
  }
  integer(): number {
    this.need(1);
    const value = decoding.readVarInt(this.decoder);
    this.need(0);
    if (!Number.isSafeInteger(value)) throw damagedReplicaStorage();
    return value;
  }
  data(): Uint8Array {
    const length = this.uint();
    this.need(length);
    return decoding.readUint8Array(this.decoder, length);
  }
  string(): string {
    return text.decode(this.data());
  }
  sql(): SqlValue {
    switch (this.byte()) {
      case 0:
        return { kind: "null" };
      case 1: {
        const wide = this.byte();
        let value: string;
        if (wide === 0) value = String(this.integer());
        else if (wide === 1) {
          this.need(8);
          const integer: unknown = decoding.readBigInt64(this.decoder);
          if (typeof integer !== "bigint") throw damagedReplicaStorage();
          value = String(integer);
        } else throw damagedReplicaStorage();
        return readSqlValue({ kind: "integer", value });
      }
      case 2:
        this.need(8);
        return readSqlValue({ kind: "real", value: decoding.readFloat64(this.decoder) });
      case 3:
        return readSqlValue({ kind: "text", value: this.string() });
      case 4:
        return { kind: "blob", value: Buffer.from(this.data()).toString("hex") };
      default:
        throw damagedReplicaStorage();
    }
  }
  end(): void {
    if (this.decoder.pos !== this.bytes.length) throw damagedReplicaStorage();
  }
}

export function encodeStoredKey(key: readonly SqlValue[]): Buffer {
  const encoder = encoding.createEncoder();
  encoding.writeUint8Array(encoder, keyPrefix);
  encoding.writeVarUint(encoder, key.length);
  for (const value of key) writeStoredSqlValue(encoder, value);
  return Buffer.from(encoding.toUint8Array(encoder));
}

export function decodeStoredKey(value: unknown): readonly SqlValue[] {
  const bytes = value instanceof Uint8Array || Buffer.isBuffer(value) ? value : undefined;
  if (bytes && bytes[0] === keyPrefix[0]) {
    const reader = new StoredValueReader(bytes);
    if (reader.byte() !== keyPrefix[0] || reader.byte() !== keyPrefix[1])
      throw damagedReplicaStorage();
    const count = reader.count(),
      values: SqlValue[] = [];
    for (let index = 0; index < count; index++) values.push(reader.sql());
    reader.end();
    return values;
  }
  let parsed: unknown;
  if (typeof value === "string") parsed = JSON.parse(value);
  else if (bytes) parsed = JSON.parse(decodeUtf8(bytes));
  else throw damagedReplicaStorage();
  if (!Array.isArray(parsed)) throw damagedReplicaStorage();
  return parsed.map(readSqlValue);
}

export function storedKeyCandidates(key: readonly SqlValue[]): readonly (string | Buffer)[] {
  const legacy = canonicalJson(key);
  return [encodeStoredKey(key), legacy, encodeUtf8(legacy)];
}
