import { useDatabaseQuery } from "@/hooks/useDatabaseQuery";
import { useEffect, useMemo, useRef } from "react";
import { useMemoizedFn } from "ahooks";
import { useQueryClient } from "@tanstack/react-query";
import { getProjectItemsByIds } from "@/commands";
import { useDatabaseCommands } from "@/hooks/useDatabaseCommands";
import { databaseQueryKey } from "@/services/command-context";
import { defaultContentEventBus, defaultProjectItemEventBus } from "@/utils/event-bus";
import type { IContent, ProjectItem, ProjectTreeItem } from "@/types";
import { preparedProjectTreeItem, projectTreeItem } from "./projectTreeItem";

const rowCommands = { getProjectItemsByIds };

export function useProjectTreeRowItems(
  database: string,
  projectId: number,
  wanted: ProjectTreeItem[]
) {
  const client = useQueryClient();
  const { connectionId } = useDatabaseCommands(rowCommands, database);
  const key = useMemo(
    () => databaseQueryKey(["projects", "tree-rows", projectId, database], connectionId),
    [projectId, database, connectionId]
  );
  const retained = useMemo(() => ({ items: new Map<number, ProjectItem>() }), [key]);
  const wantedRef = useRef(wanted);
  wantedRef.current = wanted;
  const idsKey = JSON.stringify(
    [...new Map(wanted.map(item => [item.id, item])).values()]
      .sort((a, b) => a.id - b.id)
      .map(item => [item.id, item.createTime, item.contentId])
  );
  const incoming = useMemo(() => new Map<number, ProjectItem>(), [key]);
  const contentUpdates = useMemo(() => new Map<number, IContent>(), [key]);
  const applyContent = (item: ProjectItem): ProjectItem => {
    const content = contentUpdates.get(item.contentId);
    return content && content.updateTime >= (item.contentUpdateTime ?? item.updateTime)
      ? {
          ...item,
          content: content.content,
          count: content.count,
          contentUpdateTime: content.updateTime,
          updateTime: Math.max(item.updateTime, content.updateTime),
        }
      : item;
  };
  const visibleKey = useMemo(() => [...key, idsKey], [key, idsKey]);
  const query = useDatabaseQuery(
    rowCommands,
    { databaseName: database, connectionId },
    {
      queryKey: visibleKey,
      queryFn: async (reads, { signal }) => {
        await new Promise<void>((resolve, reject) => {
          signal.throwIfAborted();
          const abort = () => {
            cancelAnimationFrame(frame);
            reject(signal.reason);
          };
          const frame = requestAnimationFrame(() => {
            signal.removeEventListener("abort", abort);
            resolve();
          });
          signal.addEventListener("abort", abort, { once: true });
        });
        const ids = [...new Set(wantedRef.current.map(item => item.id))];
        incoming.clear();
        contentUpdates.clear();
        let items: ProjectItem[];
        try {
          items = ids.length ? await reads.getProjectItemsByIds(ids) : [];
        } catch (error) {
          if (!signal.aborted) console.error("读取可见项目条目失败:", error);
          throw error;
        }
        const latest = client.getQueryData<Map<number, ProjectItem>>(visibleKey) ?? retained.items;
        const next = new Map([...latest].filter(([id]) => ids.includes(id)));
        for (const item of items) {
          const update = incoming.get(item.id);
          next.set(
            item.id,
            applyContent(update ? preparedProjectTreeItem(projectTreeItem(update), item) : item)
          );
        }
        for (const [id, update] of incoming) {
          const current = next.get(id);
          if (current)
            next.set(id, applyContent(preparedProjectTreeItem(projectTreeItem(update), current)));
        }
        return next;
      },
      enabled: wanted.length > 0,
      staleTime: Infinity,
      gcTime: 30_000,
      placeholderData: () => retained.items,
    }
  );
  retained.items = query.data ?? retained.items;
  const retry = useMemoizedFn(() => void query.refetch());
  useEffect(() => {
    const unsubscribeItem = defaultProjectItemEventBus.subscribe(
      "project-item:updated",
      ({ projectItem }) => {
        if (!wantedRef.current.some(item => item.id === projectItem.id)) return;
        const previous = incoming.get(projectItem.id);
        if (
          previous &&
          (previous.metadataUpdateTime ?? previous.updateTime) >
            (projectItem.metadataUpdateTime ?? projectItem.updateTime)
        )
          return;
        incoming.set(projectItem.id, projectItem);
        client.setQueryData<Map<number, ProjectItem>>(visibleKey, items => {
          if (
            !items?.has(projectItem.id) ||
            (items.get(projectItem.id)?.metadataUpdateTime ??
              items.get(projectItem.id)?.updateTime ??
              0) > (projectItem.metadataUpdateTime ?? projectItem.updateTime)
          )
            return items;
          const next = new Map(items);
          const current = items.get(projectItem.id)!;
          next.set(
            projectItem.id,
            applyContent(
              current.contentId === projectItem.contentId
                ? preparedProjectTreeItem(projectTreeItem(projectItem), current)
                : projectItem
            )
          );
          return next;
        });
      }
    );
    const unsubscribeContent = defaultContentEventBus.subscribe(
      "content:updated",
      ({ content }) => {
        if (!wantedRef.current.some(item => item.contentId === content.id)) return;
        if ((contentUpdates.get(content.id)?.updateTime ?? 0) > content.updateTime) return;
        contentUpdates.set(content.id, content);
        client.setQueryData<Map<number, ProjectItem>>(visibleKey, items => {
          if (!items) return items;
          let next = items;
          for (const [id, item] of items) {
            if (
              item.contentId !== content.id ||
              (item.contentUpdateTime ?? item.updateTime) > content.updateTime
            )
              continue;
            if (next === items) next = new Map(items);
            next.set(id, applyContent(item));
          }
          return next;
        });
      }
    );
    return () => {
      unsubscribeItem();
      unsubscribeContent();
    };
  }, [client, visibleKey, incoming, contentUpdates]);
  return { items: query.data ?? retained.items, error: query.error ?? undefined, retry };
}
