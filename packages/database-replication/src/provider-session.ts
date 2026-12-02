import type { ReplicaObjectProvider } from "./transport";

type Provider = ReplicaObjectProvider & { close?(): Promise<void> };
interface Watch {
  readonly prefix: string;
  readonly changed: () => void;
  stop?: () => void;
}

/** 本机存储不依赖连接成功；传输首次使用时连接，关闭排空请求并释放迟到会话。 */
export class ReplicaProviderSession implements ReplicaObjectProvider {
  private provider: Provider | undefined;
  private opening: Promise<Provider> | undefined;
  private closing: Promise<void> | undefined;
  private closed = false;
  private permanent = false;
  private connectionFailure: unknown;
  private controller = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly watches = new Set<Watch>();
  private readonly cleanupFailures: unknown[] = [];
  constructor(private readonly connect: (signal: AbortSignal) => Promise<Provider>) {}

  private check(): void {
    if (this.closed) throw new DOMException("复制提供方会话已关闭", "AbortError");
    if (this.connectionFailure !== undefined) throw this.connectionFailure;
  }
  private bind(watch: Watch, provider: Provider): void {
    const stop = provider.watch?.(watch.prefix, () => {
      if (!this.closed && this.watches.has(watch)) watch.changed();
    });
    if (this.closed || !this.watches.has(watch)) stop?.();
    else watch.stop = stop;
  }
  private unbind(): unknown[] {
    const failures: unknown[] = [];
    for (const watch of this.watches) {
      const stop = watch.stop;
      watch.stop = undefined;
      try {
        stop?.();
      } catch (error) {
        watch.stop = stop;
        failures.push(error);
      }
    }
    return failures;
  }
  private async open(): Promise<Provider> {
    this.check();
    if (this.provider) return this.provider;
    if (!this.opening) {
      const opening = Promise.resolve()
        .then(() => {
          this.check();
          return this.connect(this.controller.signal);
        })
        .then(async provider => {
          if (this.closed) {
            try {
              await provider.close?.();
            } catch (error) {
              this.cleanupFailures.push(error);
              throw error;
            }
            this.check();
          }
          this.provider = provider;
          try {
            for (const watch of this.watches) this.bind(watch, provider);
          } catch (error) {
            this.provider = undefined;
            const failures = [error, ...this.unbind()];
            try {
              await provider.close?.();
            } catch (error) {
              failures.push(error);
            }
            if (failures.length > 1) {
              this.provider = provider;
              this.connectionFailure = new AggregateError(
                failures,
                "复制提供方订阅失败且清理未完成"
              );
              throw this.connectionFailure;
            }
            throw error;
          }
          return provider;
        })
        .finally(() => {
          if (this.opening === opening) this.opening = undefined;
        });
      this.opening = opening;
    }
    return this.opening;
  }
  private request<T>(body: (provider: Provider) => Promise<T>): Promise<T> {
    const task = (async () => {
      this.check();
      const provider = await this.open();
      this.check();
      const result = await body(provider);
      this.check();
      return result;
    })();
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task)).catch(() => undefined);
    return task;
  }
  get(name: string): Promise<Uint8Array | undefined> {
    return this.request(provider => provider.get(name));
  }
  putImmutable(name: string, bytes: Uint8Array): Promise<void> {
    return this.request(provider => provider.putImmutable(name, bytes));
  }
  list(prefix: string, after?: string) {
    return this.request(provider => provider.list(prefix, after));
  }
  get changes(): ReplicaObjectProvider["changes"] {
    return this.provider?.changes
      ? (prefix, cursor) =>
          this.request(provider => {
            const changes = provider.changes;
            if (!changes) throw new Error("复制提供方的增量游标能力已变化");
            return changes.call(provider, prefix, cursor);
          })
      : undefined;
  }
  watch(prefix: string, changed: () => void): () => void {
    this.check();
    const watch: Watch = { prefix, changed };
    this.watches.add(watch);
    try {
      if (this.provider) this.bind(watch, this.provider);
    } catch (error) {
      this.watches.delete(watch);
      throw error;
    }
    return () => {
      this.watches.delete(watch);
      const stop = watch.stop;
      watch.stop = undefined;
      try {
        stop?.();
      } catch (error) {
        this.cleanupFailures.push(error);
        throw error;
      }
    };
  }
  pause(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = Promise.resolve().then(async () => {
      this.controller.abort();
      const failures = this.unbind();
      this.watches.clear();
      await Promise.allSettled([...this.pending, this.opening]);
      const provider = this.provider;
      this.provider = undefined;
      try {
        await provider?.close?.();
      } catch (error) {
        failures.push(error);
      }
      failures.push(...this.cleanupFailures);
      if (failures.length) throw new AggregateError(failures, "复制提供方清理未完成");
    });
    return this.closing;
  }
  async resume(): Promise<void> {
    if (this.permanent) throw new DOMException("复制提供方会话已关闭", "AbortError");
    await this.closing;
    if (this.permanent) throw new DOMException("复制提供方会话已关闭", "AbortError");
    if (!this.closed) return;
    this.controller = new AbortController();
    this.closing = undefined;
    this.closed = false;
  }
  close(): Promise<void> {
    this.permanent = true;
    return this.pause();
  }
}
