import * as Y from "yjs";

type Struct = Y.Item | Y.GC;
interface Prefix {
  items: Struct[];
  lengths: Uint32Array;
  text: (string | undefined)[];
  bytes: Uint8Array;
}

function matches(prefix: Prefix, items: Struct[]) {
  if (items.length < prefix.items.length) return false;
  for (let i = 0; i < prefix.items.length; i++) {
    const item = items[i];
    if (item !== prefix.items[i] || item.length !== prefix.lengths[i]) return false;
    if (
      item instanceof Y.Item &&
      item.content instanceof Y.ContentString &&
      item.content.str !== prefix.text[i]
    )
      return false;
  }
  return true;
}

/** 仅用于禁止 GC 并通过变更范围检查的私有候选。V1 的各条结构独立编码，尾项可能合并，插入中间可能切分旧项。 */
export class AppendCheckpointEncoder {
  private prefixes = new Map<number, Prefix>();

  encode(doc: Y.Doc): Uint8Array {
    const chunks: Uint8Array[] = [];
    const clients = [...doc.store.clients].sort(([a], [b]) => b - a);
    const count = new Y.UpdateEncoderV1();
    count.writeLen(clients.length);
    chunks.push(count.toUint8Array());
    for (const [client, items] of clients) {
      const header = new Y.UpdateEncoderV1();
      header.writeLen(items.length);
      header.writeClient(client);
      header.writeLen(items[0].id.clock);
      chunks.push(header.toUint8Array());
      let prefix = this.prefixes.get(client);
      if (!prefix || !matches(prefix, items) || items.length - prefix.items.length > 128) {
        const unchanged = items.slice(0, -1);
        const encoder = new Y.UpdateEncoderV1();
        for (const item of unchanged) item.write(encoder, 0);
        prefix = {
          items: unchanged,
          lengths: Uint32Array.from(unchanged, item => item.length),
          text: unchanged.map(item =>
            item instanceof Y.Item && item.content instanceof Y.ContentString
              ? item.content.str
              : undefined
          ),
          bytes: encoder.toUint8Array(),
        };
        this.prefixes.set(client, prefix);
      }
      const tail = new Y.UpdateEncoderV1();
      for (let i = prefix.items.length; i < items.length; i++) items[i].write(tail, 0);
      chunks.push(prefix.bytes, tail.toUint8Array());
    }
    // 同一状态向量的 V1 增量为一个零字节（无结构）和完整删除集。
    const deletes = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(doc));
    if (deletes[0] !== 0) return Y.encodeStateAsUpdate(doc);
    chunks.push(deletes.subarray(1));
    const state = new Uint8Array(chunks.reduce((total, bytes) => total + bytes.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      state.set(chunk, offset);
      offset += chunk.length;
    }
    return state;
  }
}
