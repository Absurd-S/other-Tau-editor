import {
  NODE_DOCUMENT_MAX_BYTES,
  prepareCacheRecoveries,
  type CacheRecoveryPlan,
} from "@tau/collaboration";
import { SqliteCacheRecovery } from "../collaboration/cache-recovery-store";
import type { CollaborationLocalStore } from "../collaboration/local-store";
import type { NodeSessionUpdates } from "../collaboration/node-session-updates";
import type { RuntimeSession } from "../collaboration/types";

/** 重验时重新读取原件和当前文档；回执与最终资源候选同事务落盘后才广播。 */
export async function recoverArchivedCache(
  store: CollaborationLocalStore,
  updates: NodeSessionUpdates,
  session: RuntimeSession,
  check: () => void,
  trustedState?: Uint8Array,
  canRecoverInput: () => boolean = () => true
) {
  if (session.info.frozen || session.info.leaving || session.info.status !== "active") return;
  const port = new SqliteCacheRecovery(store.db);
  if (!port.hasMaterials(session.info, session.doc)) return;
  for (;;) {
    let plan: CacheRecoveryPlan | undefined;
    const current = () => {
      check();
      if (
        session.doc.isDestroyed ||
        session.info.frozen ||
        session.info.leaving ||
        session.info.status !== "active"
      )
        throw new Error("正文恢复期间会话已变化，原材料保留");
    };
    current();
    await updates.apply(
      session,
      {
        bytes: NODE_DOCUMENT_MAX_BYTES,
        build: async () => {
          plan = undefined;
          for await (const candidate of prepareCacheRecoveries({
            port,
            info: session.info,
            doc: session.doc,
            check: current,
            trustedState,
            canRecoverInput,
          })) {
            plan = candidate;
            return candidate.state;
          }
          return null;
        },
        commit: candidate => {
          current();
          if (plan?.recoveredInput && !canRecoverInput())
            throw new Error("正文恢复期间编辑视图已接管，原稿保留");
          if (plan?.adoption) port.commit(session.info, plan.adoption, candidate, plan.paths);
        },
        get history() {
          return plan?.recoveredInput && plan.adoption
            ? {
                operationId: `cache-recovery:${plan.adoption.id}`,
                actor: { actorId: "local", actorName: "本机", source: "cache-recovery" },
                kind: "restore" as const,
              }
            : false;
        },
      },
      current
    );
    if (!plan?.adoption) return;
  }
}
