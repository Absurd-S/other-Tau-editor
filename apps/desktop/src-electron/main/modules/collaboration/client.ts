import { normalizeDeviceName } from "@tau/shared/device-name";
import type { DeviceIdentity } from "@tau/collaboration";
import type { CollaborationLocalStore } from "./local-store";

export class CollaborationClient {
  readonly identities = new Map<string, DeviceIdentity>();
  private readonly nicknameUpdates = new Map<string, Promise<void>>();
  private pendingIdentities = new Map<string, Promise<DeviceIdentity>>();
  private readonly responseDates = new Map<string, number>();
  constructor(private store: CollaborationLocalStore) {}
  get nickname() {
    const name = normalizeDeviceName(this.store.get("nickname", ""));
    if (name) return name;
    return process.platform === "darwin"
      ? "Mac"
      : process.platform === "win32"
        ? "Windows PC"
        : "Linux PC";
  }
  setNickname(nickname: string): void {
    this.store.set("nickname", nickname);
  }
  async publishNickname(url: string): Promise<void> {
    if (!this.hasIdentity(url)) return;
    const pending = this.nicknameUpdates.get(url);
    if (pending) return pending;
    const update = this.publishLatestNickname(url).finally(() => this.nicknameUpdates.delete(url));
    this.nicknameUpdates.set(url, update);
    return update;
  }
  private async publishLatestNickname(url: string) {
    let identity = await this.identity(url);
    while (identity.nickname !== this.nickname) {
      const nickname = this.nickname;
      await this.request(url, "/v1/devices/me", "PATCH", { nickname });
      identity = { ...identity, nickname };
      this.saveIdentity(url, identity);
    }
  }
  hasIdentity(url: string): boolean {
    return (
      this.identities.has(url) || Boolean(this.store.get<string | null>(`identity:${url}`, null))
    );
  }
  saveIdentity(url: string, identity: DeviceIdentity) {
    this.store.set(`identity:${url}`, JSON.stringify(identity));
    this.identities.set(url, identity);
  }

  serverTime(url: string): number {
    const time = this.responseDates.get(url);
    if (time === undefined) throw new Error("协作响应缺少有效 Date，未提交本机编辑，请稍后重试");
    return time;
  }

  async identity(url: string) {
    let pending = this.pendingIdentities.get(url);
    if (!pending) {
      pending = this.loadIdentity(url).finally(() => this.pendingIdentities.delete(url));
      this.pendingIdentities.set(url, pending);
    }
    return pending;
  }

  private parseIdentity(value: string): DeviceIdentity | null {
    try {
      const parsed = JSON.parse(value) as Partial<DeviceIdentity> | null;
      if (parsed?.id && parsed?.secret) {
        return { id: parsed.id, secret: parsed.secret, nickname: parsed.nickname ?? "" };
      }
    } catch {
      // 非 JSON 值视为无效身份
    }
    return null;
  }

  private async loadIdentity(url: string) {
    const cached = this.identities.get(url);
    if (cached) return cached;
    const stored = this.store.get<string | null>(`identity:${url}`, null);
    if (stored) {
      const identity = this.parseIdentity(stored);
      if (identity) {
        this.identities.set(url, identity);
        return identity;
      }
      this.store.delete(`identity:${url}`);
    }
    const response = await fetch(`${url}/v1/devices`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nickname: this.nickname }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error("无法创建协作身份，请检查服务器地址或稍后重试");
    const identity = (await response.json()) as DeviceIdentity;
    this.saveIdentity(url, identity);
    return identity;
  }

  async request<T = unknown>(
    url: string,
    path: string,
    method = "GET",
    body?: unknown,
    protocolVersion?: number
  ): Promise<T> {
    const identity = await this.identity(url);
    const response = await fetch(`${url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${identity.id}:${identity.secret}`,
        ...(protocolVersion === undefined
          ? {}
          : { "x-tau-document-version": String(protocolVersion) }),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const time = Date.parse(response.headers.get("date") ?? "");
    if (Number.isFinite(time)) this.responseDates.set(url, time);
    else this.responseDates.delete(url);
    const result: unknown = await response.json();
    if (!response.ok) {
      const details =
        result && typeof result === "object" ? (result as Record<string, unknown>) : {};
      const failure = new Error(
        typeof details.message === "string" ? details.message : "协作请求失败"
      ) as Error & {
        status: number;
        code: string;
      };
      failure.status = response.status;
      failure.code = String(details.code || "REQUEST_FAILED");
      throw failure;
    }
    return result as T;
  }
}
