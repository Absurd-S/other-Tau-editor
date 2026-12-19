import { CHUNK_BYTES } from "@tau/db-schema/sync-protocol";
import { bytesHash, libraryObjectRoot } from "./objects";
import {
  loadReplicaResourceLifecycle,
  type ReplicaResourceLifecycle,
  type VerifiedReplicaResourceGcMark,
} from "./resource-gc-lifecycle";
import {
  ReplicaProviderSessionChanged,
  type ReplicaObjectProvider,
  type ReplicaResourceSyncContext,
} from "./transport";
import { createHash } from "./crypto";
import { Buffer } from "./bytes";
import type { ReplicaLocalResourceGcPlan } from "./resource-gc-fence";
import type { ReplicaResourceGcInspection } from "./resource-gc-participant";

interface Part {
  readonly sha256: string;
  readonly size: number;
}
export type ResourceProofs = (name: string, bytes: Uint8Array) => boolean;
const invalid = (): never => {
  throw new Error("REPLICA_RESOURCES_INVALID: 资源分片校验失败，原件保留");
};

/** 原字节从已知来源取回，写入只用当前名字；远端缺失旧标记不能撤销本会话的退役见证。 */
export class ReplicaResourceObjects {
  private lifecycle: ReplicaResourceLifecycle | undefined;
  private publication?: ReplicaResourceSyncContext["publication"];
  private publicationScope?: string;
  constructor(
    private readonly scope: { readonly source: string; readonly epoch: string },
    private readonly provider: ReplicaObjectProvider,
    private readonly held: () => boolean | Promise<boolean>,
    private readonly local: () =>
      | Iterable<ReplicaLocalResourceGcPlan>
      | AsyncIterable<ReplicaLocalResourceGcPlan> = () => []
  ) {}
  async refresh(check: () => void, noRemoteCollection = false): Promise<boolean> {
    const next = await loadReplicaResourceLifecycle(
      this.provider,
      this.scope,
      check,
      this.local(),
      noRemoteCollection && !this.lifecycle?.marks.length
    );
    const known = new Set(next.marks.map(item => item.id));
    if (this.lifecycle?.marks.some(item => !known.has(item.id)))
      throw new Error("REPLICA_RESOURCE_GC_INVALID: 已知退役标记缺失，保留原件等待恢复");
    const changed = this.lifecycle !== undefined && next.digest !== this.lifecycle.digest;
    this.lifecycle = next;
    return changed;
  }
  private current(): ReplicaResourceLifecycle {
    if (!this.lifecycle) throw new Error("REPLICA_RESOURCE_GC_INVALID: 先核验资源路径见证");
    return this.lifecycle;
  }
  name(sha256: string): string {
    return this.current().object(sha256);
  }
  private scopeDigest(target: string, local: string) {
    return bytesHash(Buffer.from(JSON.stringify([target, local, this.current().digest])));
  }
  // 只恢复目标中已确认的不可变对象，本机文件是否可读仍须由各端独立核对。
  restorePublished(context: ReplicaResourceSyncContext | undefined, local: string) {
    if (!context || context.continuation) return;
    const next = context.publication;
    if (next === this.publication && !next) return;
    const scope = next && this.scopeDigest(next.target, local);
    if (next === this.publication && scope === this.publicationScope) return;
    this.publication = next;
    this.publicationScope = scope;
    if (
      !next?.receipt ||
      next.target !== this.provider.targetIdentity ||
      this.provider.isCurrent?.() === false ||
      next.receipt.scope !== scope
    )
      return new Set<string>();
    return new Set(next.receipt.chunks.map(hash => this.name(hash)));
  }
  savePublished(
    context: ReplicaResourceSyncContext | undefined,
    local: string,
    published: ReadonlySet<string>
  ) {
    const current = context?.publication;
    if (
      !current ||
      current !== this.publication ||
      current.target !== this.provider.targetIdentity ||
      this.provider.isCurrent?.() === false ||
      !this.publicationScope ||
      this.scopeDigest(current.target, local) !== this.publicationScope
    )
      return;
    const chunks: string[] = [];
    for (const name of published) {
      const hash = name.slice(-68, -4);
      if (/^[a-f0-9]{64}$/.test(hash) && name === this.name(hash)) chunks.push(hash);
    }
    current.receipt = chunks.length ? { scope: this.publicationScope, chunks } : undefined;
  }
  marked(sha256: string): boolean {
    return (
      this.name(sha256) !==
      `${libraryObjectRoot(this.scope.source, this.scope.epoch)}resources/chunks/${sha256}.bin`
    );
  }
  markedHashes(): readonly string[] {
    return [
      ...new Set(
        this.current().marks.flatMap(mark => mark.mark.objects.map(object => object.sha256))
      ),
    ];
  }
  private verify(part: Part, bytes: Uint8Array): void {
    if (
      !Number.isSafeInteger(part.size) ||
      part.size < 1 ||
      part.size > CHUNK_BYTES ||
      bytes.byteLength !== part.size ||
      bytesHash(bytes) !== part.sha256
    )
      return invalid();
  }
  async quarantine(
    verified: VerifiedReplicaResourceGcMark,
    save: (part: Part, bytes: Uint8Array) => Promise<void>,
    check: () => void
  ): Promise<void> {
    await this.refresh(check);
    if (!this.current().marks.some(mark => mark.id === verified.id)) return invalid();
    for (const object of verified.mark.objects) {
      check();
      const part = { sha256: object.sha256, size: object.declaredBytes };
      const saved = await this.read(part, check);
      if (!saved) return invalid();
      await save(part, saved.bytes);
    }
    check();
  }
  async prepareGcRelease(
    inspection: ReplicaResourceGcInspection,
    local: (part: Part) => Promise<Uint8Array | undefined>,
    check: () => void
  ): Promise<boolean> {
    check();
    const lifecycle = this.current(),
      plan = lifecycle.marks.find(item => item.id === inspection.id);
    if (!plan || lifecycle.digest !== inspection.lifecycle) return false;
    for (const object of inspection.resources) {
      const part = { sha256: object.sha256, size: object.declaredBytes };
      if (
        object.name !== lifecycle.object(part.sha256) ||
        !plan.mark.objects.some(
          item => item.sha256 === part.sha256 && item.declaredBytes === part.size
        )
      )
        return invalid();
      check();
      let saved = await this.provider.get(object.name);
      check();
      if (!saved) {
        const bytes = (await local(part)) ?? (await this.read(part, check))?.bytes;
        check();
        if (!bytes) return false;
        this.verify(part, bytes);
        if (this.current().digest !== lifecycle.digest) return false;
        await this.provider.putImmutable(object.name, bytes);
        check();
        saved = await this.provider.get(object.name);
        check();
      }
      if (!saved) return false;
      this.verify(part, saved);
      if (this.current().digest !== lifecycle.digest) return false;
    }
    check();
    return this.current().digest === lifecycle.digest;
  }
  // 远端元数据可能先于原件可见。一次前台打开共用一份退避预算，校验和传输错误直接上抛。
  fileReader(requested: boolean, check: () => void) {
    const delays = requested ? [250, 750, 1500, 2000] : [];
    return async (part: Part) => {
      let source = await this.read(part, check);
      while (!source && delays.length) {
        const delay = delays.shift();
        await new Promise<void>(resolve => setTimeout(resolve, delay));
        check();
        source = await this.read(part, check);
      }
      return source;
    };
  }
  async read(
    part: Part,
    check: () => void
  ): Promise<{ readonly name: string; readonly bytes: Uint8Array } | undefined> {
    for (const name of this.current().sources(part.sha256)) {
      check();
      const bytes = await this.provider.get(name);
      check();
      if (bytes) {
        this.verify(part, bytes);
        return { name, bytes };
      }
    }
  }
  /** 仅供本页发布前确认原件。响应一次性消费，不能作为回收或下一轮发布的依据。 */
  async prepareProofs(
    parts: Iterable<Part>,
    check: () => void
  ): Promise<ResourceProofs | undefined> {
    if (!this.provider.proveObjects) return;
    const lifecycle = this.current();
    const target = this.provider.targetIdentity;
    const names = new Set<string>();
    let remaining = 8 * 1024 * 1024;
    for (const part of parts) {
      const name = this.name(part.sha256);
      if (names.has(name)) continue;
      if (names.size === 16 || part.size > remaining) break;
      names.add(name);
      remaining -= part.size;
    }
    if (!names.size || (await this.held())) return;
    check();
    const challenges = [...names].map(name => ({
      name,
      nonce: Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString("hex"),
    }));
    const proofs = await this.provider.proveObjects(challenges).catch(error => {
      if (
        error instanceof ReplicaProviderSessionChanged ||
        (error instanceof DOMException && error.name === "AbortError")
      )
        throw error;
      return null;
    });
    check();
    if (!proofs || proofs.length !== challenges.length) return;
    const pending = new Map(
      challenges.map(({ name, nonce }, index) => [name, { nonce, proof: proofs[index] }])
    );
    return (name, bytes) => {
      const item = pending.get(name);
      pending.delete(name);
      if (
        !item?.proof ||
        this.current() !== lifecycle ||
        this.provider.targetIdentity !== target ||
        this.provider.isCurrent?.() === false
      )
        return false;
      return (
        createHash("sha256")
          .update(`tau-object-v1\n${item.nonce}\n${name}\n`)
          .update(bytes)
          .digest("hex") === item.proof
      );
    };
  }
  async publish(
    part: Part,
    bytes: Uint8Array,
    check: () => void,
    allowWrite?: () => Promise<boolean>,
    proofs?: ResourceProofs
  ): Promise<{ readonly name: string; readonly available: boolean; readonly uploaded: boolean }> {
    this.verify(part, bytes);
    check();
    const name = this.name(part.sha256);
    if (await this.held()) return { name, available: false, uploaded: false };
    check();
    if (proofs?.(name, bytes)) return { name, available: true, uploaded: false };
    let existing = await this.provider.get(name),
      uploaded = false;
    check();
    if (existing) this.verify(part, existing);
    else {
      if (allowWrite && !(await allowWrite())) return { name, available: false, uploaded: false };
      check();
      if ((await this.held()) || this.name(part.sha256) !== name)
        return { name, available: false, uploaded: false };
      check();
      await this.provider.putImmutable(name, bytes);
      check();
      uploaded = true;
      existing = await this.provider.get(name);
      check();
      if (!existing) return invalid();
      this.verify(part, existing);
    }
    return { name, available: this.name(part.sha256) === name, uploaded };
  }
}
