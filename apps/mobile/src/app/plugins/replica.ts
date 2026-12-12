import { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";
import { libraryObjectRoot } from "@tau/database-replication/transport";
import type { ReplicaRegistration } from "@tau/database-replication/registration";
import { canonicalJson } from "@tau/db-schema/replication";
import { getMobileSettingSnapshot } from "../../services/mobileSettingsBridge";
import type { RendererSyncRegistry } from "@tau/plugins/provider-host";

export async function openMobileReplicaProvider(
  registry: RendererSyncRegistry,
  registration: Pick<ReplicaRegistration, "providerId" | "sourceId" | "epoch">,
  signal: AbortSignal,
  check: () => void
): Promise<PluginReplicaProvider> {
  check();
  signal.throwIfAborted();
  const selected = registry.list().find(item => item.context.pluginId === registration.providerId);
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
        registry.list().includes(selected) &&
        canonicalJson(
          getMobileSettingSnapshot()?.sync.plugin?.configurations?.[registration.providerId]
        ) === encoded
      );
    } catch {
      return false;
    }
  };
  const session = crypto.randomUUID();
  const capabilities = await registry.execute({
    kind: "open",
    session,
    pluginId: registration.providerId,
    config,
  });
  const release = async () => {
    await registry.execute({ kind: "close", session });
  };
  if (!current()) {
    await release();
    throw new DOMException("同步插件归属已变化", "AbortError");
  }
  return new PluginReplicaProvider(
    libraryObjectRoot(registration.sourceId, registration.epoch),
    (method, args) => registry.execute({ kind: "call", session, method, args }),
    release,
    undefined,
    current,
    capabilities,
    (_prefix, changed, state) => {
      const subscription = crypto.randomUUID();
      let closed = false;
      const stop = registry.onEvent(event => {
        if (
          closed ||
          !current() ||
          event.session !== session ||
          event.subscription !== subscription
        )
          return;
        if (event.type === "change") changed();
        else state?.(event.state);
      });
      void registry.execute({ kind: "watch", session, subscription }).catch(() => {
        if (!closed && current()) state?.("disconnected");
      });
      return () => {
        if (closed) return;
        closed = true;
        stop();
        void registry.execute({ kind: "unwatch", session, subscription }).catch(() => undefined);
      };
    },
    { pluginId: registration.providerId, config }
  );
}
