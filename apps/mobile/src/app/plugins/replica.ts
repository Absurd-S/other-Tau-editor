import { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";
import { libraryObjectRoot } from "@tau/database-replication/transport";
import type { ReplicaRegistration } from "@tau/database-replication/registration";
import { canonicalJson } from "@tau/db-schema/replication";
import { getMobileSettingSnapshot } from "../../services/mobileSettingsBridge";
import type { MobilePluginRuntime } from "./runtime";

export async function openMobileReplicaProvider(
  runtime: Pick<MobilePluginRuntime, "sync">,
  registration: ReplicaRegistration,
  signal: AbortSignal,
  check: () => void
): Promise<PluginReplicaProvider> {
  check();
  signal.throwIfAborted();
  const selected = runtime.sync
    .list()
    .find(item => item.context.pluginId === registration.providerId);
  const config = getMobileSettingSnapshot()?.sync.plugin?.configurations?.[registration.providerId];
  if (!selected || selected.context.signal.aborted || config === undefined)
    throw new Error("原同步提供方或配置不可用，原队列保留");
  const encoded = canonicalJson(config);
  const current = () => {
    try {
      check();
      return (
        !signal.aborted &&
        !selected.context.signal.aborted &&
        runtime.sync.list().includes(selected) &&
        canonicalJson(
          getMobileSettingSnapshot()?.sync.plugin?.configurations?.[registration.providerId]
        ) === encoded
      );
    } catch {
      return false;
    }
  };
  const session = crypto.randomUUID();
  await runtime.sync.execute({ kind: "open", session, pluginId: registration.providerId, config });
  const release = async () => {
    await runtime.sync.execute({ kind: "close", session });
  };
  if (!current()) {
    await release();
    throw new DOMException("同步插件归属已变化", "AbortError");
  }
  return new PluginReplicaProvider(
    libraryObjectRoot(registration.sourceId, registration.epoch),
    (method, args) => runtime.sync.execute({ kind: "call", session, method, args }),
    release,
    undefined,
    current
  );
}
