import { createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import type { DatabaseReadResponse, DatabaseReplicaNotice } from "../../../shared/database-reads";
import type { DatabaseConnection } from "../../../src/types/database-connection";
import {
  invokingCommandScope,
  rememberDatabaseConnection,
} from "../../../src/services/command-context";
import { databaseQueryOptions, refreshDatabaseQueries } from "../../../src/services/database-query";

type Row = { id: number; title: string };
declare global {
  interface Window {
    readReplicaTodos(): Promise<DatabaseReadResponse<Row[]>>;
    replicaTodoPainted(titles: string[], longestTask: number): Promise<void>;
    mountReplicaTodos(connection: DatabaseConnection): void;
    notifyReplicaTodos(notice: DatabaseReplicaNotice): Promise<void>;
  }
}

// 单独的 Chromium 渲染进程用测试传输代替 Electron IPC，查询订阅沿桌面生产路径。
const client = new QueryClient();
const commands = {
  async list() {
    const scope = invokingCommandScope();
    const result = await window.readReplicaTodos();
    scope?.onDatabaseRead?.(result.receipt);
    return result.value;
  },
};
let longestTask = 0;
new PerformanceObserver(list => {
  for (const entry of list.getEntries()) longestTask = Math.max(longestTask, entry.duration);
}).observe({ type: "longtask" });
function Todos({ connection }: { connection: DatabaseConnection }) {
  const { data, error } = useQuery(
    databaseQueryOptions(client, connection, commands, {
      queryKey: ["storage-todos", connection.connectionId],
      queryFn: api => api.list(),
      staleTime: Infinity,
      retry: false,
    })
  );
  useLayoutEffect(() => {
    if (!data) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const titles = Array.from(document.querySelectorAll("li"), item => item.textContent ?? "");
        void window.replicaTodoPainted(titles, longestTask);
        longestTask = 0;
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [data]);
  if (error) throw error;
  return createElement(
    "ul",
    null,
    data?.map(item => createElement("li", { key: item.id }, item.title))
  );
}
window.mountReplicaTodos = connection => {
  rememberDatabaseConnection(connection);
  const node = document.createElement("main");
  document.body.append(node);
  createRoot(node).render(
    createElement(QueryClientProvider, { client }, createElement(Todos, { connection }))
  );
};
window.notifyReplicaTodos = notice => refreshDatabaseQueries(client, notice);
