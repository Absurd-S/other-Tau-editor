// 单篇公开分享（share.taunote.app）查询钩子、编辑器上下文采集与状态徽章。

import { useQuery } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { getPluginNodeTypes } from "@tau/plugins/rendering";
import { mobileContentPlugins } from "../../app/plugins/content";
import { getQueryClient } from "../../router/query/PageQueryProvider";
import {
  activeDatabase,
  databaseReplacementState,
  subscribeDatabaseReplacement,
} from "../../services/database-runtime";
import { readMobilePlugins } from "../../services/plugins";
import { getMobileContentKit } from "../../services/editorKit";
import * as tauri from "../../services/tauri";
import type { PublicShareEditorContextPayload, PublicShareKind } from "../../services/tauri";

export interface PublicShareTargetRef {
  kind: PublicShareKind;
  id: number;
}

export const publicShareKeys = {
  all: () => ["public-share", activeDatabase()] as const,
  overview: (database: string, version: number) =>
    ["public-share", database, version, "overview"] as const,
  status: (kind: PublicShareKind, id: number) =>
    [
      "public-share",
      activeDatabase(),
      databaseReplacementState().version,
      "status",
      kind,
      id,
    ] as const,
  state: (kind: PublicShareKind, id: number) =>
    [
      "public-share",
      activeDatabase(),
      databaseReplacementState().version,
      "state",
      kind,
      id,
    ] as const,
};

export function usePublicShareLibraryScope() {
  const replacement = useSyncExternalStore(subscribeDatabaseReplacement, databaseReplacementState);
  return { database: activeDatabase(), ...replacement };
}

export function invalidatePublicShare(target?: PublicShareTargetRef | null) {
  const client = getQueryClient();
  if (target) {
    void client.invalidateQueries({
      queryKey: publicShareKeys.overview(activeDatabase(), databaseReplacementState().version),
    });
    void client.invalidateQueries({ queryKey: publicShareKeys.status(target.kind, target.id) });
    void client.invalidateQueries({ queryKey: publicShareKeys.state(target.kind, target.id) });
    return;
  }
  void client.invalidateQueries({ queryKey: publicShareKeys.all() });
}

export async function buildPublicShareEditorContext(): Promise<PublicShareEditorContextPayload> {
  const definitions = mobileContentPlugins.list();
  const inventory = definitions.length ? await readMobilePlugins() : null;
  if (definitions !== mobileContentPlugins.list()) throw new Error("插件已更新，请重新打开分享");
  const plugins = definitions.map(definition => {
    const installed = inventory?.packages.find(item => item.id === definition.id);
    const artifact = installed?.artifact;
    if (
      !installed?.enabled ||
      installed.blocked ||
      artifact?.kind !== "plugin" ||
      artifact.manifest.version !== definition.version
    ) {
      throw new Error("插件已更新，请重新打开分享");
    }
    return {
      id: definition.id,
      version: definition.version,
      mainHash: artifact.manifest.integrity[artifact.manifest.main],
      ...(artifact.manifest.styles
        ? { stylesHash: artifact.manifest.integrity[artifact.manifest.styles] }
        : {}),
      nodeTypes: getPluginNodeTypes(definition),
    };
  });
  const kit = getMobileContentKit();
  const builtinTypes = new Set<string>();
  const pluginTypes = new Set<string>();
  for (const ext of mobileContentPlugins.extensions) {
    for (const element of ext.elements ?? []) {
      pluginTypes.add(element.type);
    }
  }
  for (const ext of kit.extensions) {
    for (const element of ext.elements ?? []) {
      if (!pluginTypes.has(element.type)) {
        builtinTypes.add(element.type);
      }
    }
  }

  const declarations: Record<string, Array<{ path: string; kind: string; preview?: string }>> = {};
  for (const [nodeType, specs] of Object.entries(mobileContentPlugins.resources)) {
    declarations[nodeType] = specs.map(spec => ({
      path: spec.path,
      kind: spec.kind,
      ...(spec.preview ? { preview: spec.preview } : {}),
    }));
  }

  return {
    builtinTypes: [...builtinTypes],
    plugins,
    declarations,
  };
}

export function usePublicShareContentStatus(
  target: PublicShareTargetRef | null | undefined,
  refreshKey = 0
) {
  const scope = usePublicShareLibraryScope();
  return useQuery({
    queryKey: [
      ...(target ? publicShareKeys.status(target.kind, target.id) : ["public-share", "idle"]),
      refreshKey,
    ],
    enabled: Boolean(target && target.id > 0 && !scope.active),
    staleTime: 30_000,
    queryFn: async () => {
      if (!target) return { share: null, modified: false, stale: false };
      try {
        return await tauri.publicShareContentStatus({
          ...target,
          editorContext: buildPublicShareEditorContext(),
        });
      } catch {
        return { share: null, modified: false, stale: false };
      }
    },
  });
}

export function formatShareBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatPairingCountdown(expiresAt: number, now: number): string {
  const remainingSec = Math.max(0, Math.floor((expiresAt - now) / 1000));
  const minutes = Math.floor(remainingSec / 60);
  const seconds = remainingSec % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}
