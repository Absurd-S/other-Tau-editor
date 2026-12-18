import { unzlibSync } from "fflate";
import { classifyReplicaSchemaChange } from "@tau/db-schema/replication";
import archivedProfiles from "./archived-profiles.json";
import { Buffer } from "./bytes";
import type { RejectedInput } from "./backlog";
import type { ReplicaDiagnostics } from "./diagnostics";
import { decodeReplicaProfileMaterial, readReplicaSchemaHistory } from "./schema-history";
import type { ReplicaDataScope, ReplicaEndpoint, ReplicaObjectProvider } from "./transport";
import type { ReplicaSchemaAnnouncement } from "./unknown-state";

export function schemaDescriptorName(
  root: string,
  epoch: number,
  revision: number,
  profile: string
) {
  return `${root}schema/epoch-${epoch}/${revision}/${profile}.json`;
}

interface RecoveryContext {
  endpoint: ReplicaEndpoint;
  provider: ReplicaObjectProvider;
  libraryRoot: string;
  origin: ReplicaDataScope;
  schemaRevision: number;
  descriptors: ReadonlySet<string>;
  diagnostics: ReplicaDiagnostics;
  list(prefix: string): Promise<readonly string[]>;
  check(): void;
  shouldYield(): boolean;
  manual: boolean;
}

export class ReplicaSchemaRecovery {
  more = false;
  #fresh = true;
  #historyOffset = 0;
  // 复查游标越过的原件仍可能等到其他设备迟发的历史。
  #revisit = false;
  readonly #missing = new Set<string>();
  readonly #examined = new Map<string, ReadonlySet<string>>();

  accepted(hash: string) {
    this.#missing.delete(hash);
  }

  async retry(context: RecoveryContext) {
    const { endpoint, check, diagnostics, manual, schemaRevision } = context;
    this.more = false;
    const retry = endpoint.retryRejectedInputs?.bind(endpoint);
    if (!retry) return 0;
    const { protocolEpoch } = endpoint;
    let recovered = 0;
    const issues = new Map<string, RejectedInput & { count: number }>();
    const scan = async (manualRetry: boolean) => {
      // 分页提交，长队列让出给正常收发和后台截止检查。
      for (let page = 0; page < 8; page++) {
        check();
        if (context.shouldYield()) return;
        // 传输重建会丢失待查规则集合，不能继承旧会话的收件游标。
        const result = await retry(
          this.#fresh ? "restart" : manualRetry && page === 0 ? "manual" : "continue"
        );
        this.#fresh = false;
        this.more = result.more;
        recovered += result.recovered;
        for (const issue of result.rejected) {
          const key = issue.profileHash ?? issue.reason;
          const group = issues.get(key);
          if (group) group.count++;
          else issues.set(key, { ...issue, count: 1 });
          if (issue.profileHash) this.#missing.add(issue.profileHash);
        }
        if (!result.more) break;
      }
    };
    await scan(manual);
    for (const issue of issues.values()) {
      diagnostics.changed("transport", "summary", {
        step: "schema-recovery",
        ...issue,
        protocolEpoch,
        schemaRevision,
        outcome: "waiting",
      });
    }
    if (this.#missing.size && !context.shouldYield() && (await this.restore(context))) {
      await scan(false);
    }
    // 先查完本批所有指纹再限制跨轮缓存。超过容量时，读完剩余原件后再从头复核。
    if (this.#missing.size > 512) {
      this.#missing.clear();
      this.#revisit = true;
    }
    if (this.#revisit && !this.more) {
      this.#fresh = true;
      this.#revisit = false;
    }
    if (recovered)
      diagnostics.emit("transport", "summary", {
        step: "schema-recovery",
        reason: "input-replay",
        count: recovered,
        protocolEpoch,
        schemaRevision,
        state: "complete",
      });
    return recovered;
  }

  private async restore(context: RecoveryContext) {
    const {
      endpoint,
      libraryRoot,
      origin,
      schemaRevision,
      descriptors,
      provider,
      diagnostics,
      check,
    } = context;
    const { protocolEpoch, configuration } = endpoint;
    const accept = endpoint.acceptSchema?.bind(endpoint);
    if (!accept) return false;
    let installed = false;
    const install = async (
      input: ReplicaSchemaAnnouncement,
      reason: "profile-archive" | "profile-history"
    ) => {
      const { profileHash, schemaRevision, material } = input;
      const profile = decodeReplicaProfileMaterial(material, profileHash);
      if (classifyReplicaSchemaChange(profile, endpoint.profile).kind === "breaking") return;
      check();
      await accept(input);
      this.accepted(profileHash);
      installed = true;
      diagnostics.emit("transport", "summary", {
        step: "schema-recovery",
        reason,
        profileHash,
        schemaRevision,
        protocolEpoch,
        state: "installed",
      });
    };
    for (const entry of archivedProfiles) {
      if (
        entry.protocolEpoch !== protocolEpoch ||
        entry.schemaRevision < origin.schemaRevision ||
        entry.schemaRevision >= schemaRevision ||
        !this.#missing.has(entry.profileHash)
      )
        continue;
      await install(
        {
          protocolEpoch,
          schemaRevision: entry.schemaRevision,
          profileHash: entry.profileHash,
          material: unzlibSync(Buffer.from(entry.deflate, "base64")),
        },
        "profile-archive"
      );
    }
    if (!this.#missing.size) return installed;
    const prefix = libraryRoot + "schema-history/";
    const names = await context.list(prefix);
    const matches = (target: ReplicaDataScope) =>
      (target.schemaRevision === schemaRevision && target.profile === endpoint.profile.hash) ||
      descriptors.has(
        schemaDescriptorName(libraryRoot, protocolEpoch, target.schemaRevision, target.profile)
      );
    let reads = 0;
    // 失败候选不能一直占用每轮的读取预算，给迟到的合法历史留出机会。
    for (let scanned = 0; scanned < names.length; scanned++) {
      if (!this.#missing.size || context.shouldYield()) break;
      if (reads >= 8) {
        this.more = true;
        break;
      }
      const name = names[this.#historyOffset % names.length];
      this.#historyOffset = (this.#historyOffset + 1) % names.length;
      if (!name.startsWith(prefix)) continue;
      const hash = /^([a-f0-9]{64})\.json$/.exec(name.slice(prefix.length))?.[1];
      if (!hash) continue;
      const known = this.#examined.get(hash);
      if (known && ![...this.#missing].some(key => known.has(key))) continue;
      check();
      reads++;
      const bytes = await provider.get(name);
      if (!bytes) continue;
      let history;
      try {
        history = readReplicaSchemaHistory(
          bytes,
          hash,
          { source: configuration.source, epoch: configuration.epoch, origin },
          matches
        );
      } catch (error) {
        diagnostics.changed(
          "transport",
          "skip",
          { step: "schema-recovery", reason: "history-rejected", packageHash: hash },
          error
        );
        continue;
      }
      if (this.#examined.size < 128)
        this.#examined.set(hash, new Set(history.steps.map(step => step.profile.hash)));
      for (const step of history.steps) {
        const profileHash = step.profile.hash;
        if (!step.material || !this.#missing.has(profileHash)) continue;
        await install(
          {
            protocolEpoch,
            profileHash,
            schemaRevision: step.schemaRevision,
            material: step.material,
          },
          "profile-history"
        );
      }
    }
    for (const profileHash of this.#missing)
      diagnostics.changed("transport", "summary", {
        step: "schema-recovery",
        reason: "profile-unavailable",
        profileHash,
        schemaRevision,
        protocolEpoch,
        count: names.length,
        outcome: "waiting",
      });
    return installed;
  }
}
