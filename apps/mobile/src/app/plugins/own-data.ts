import {
  readPluginStorageDeclaration,
  preparePluginStorageValue,
  type PluginStorageDeclaration,
} from "@tau/db-schema/plugin-storage";
import type { PluginStorageValuesAdapter } from "@tau/plugins/host";
import { invoke } from "@tauri-apps/api/core";
import { createElement } from "react";
import {
  PluginConflictError,
  type PluginContext,
  type PluginEntityKind,
  type PluginIcon,
} from "@tau/plugins";
import type {
  EntitiesAdapter,
  RecordsAdapter,
  LinksAdapter,
  TransactionAdapter,
  PluginTransactionOp,
} from "@tau/plugins/host";
import type { MobileDataAdapter } from "./data";

async function iconMarkup(Icon?: PluginIcon) {
  if (!Icon) return "";
  const { renderToStaticMarkup } = await import("react-dom/server");
  const template = document.createElement("template");
  template.innerHTML = renderToStaticMarkup(createElement(Icon, { size: 24, strokeWidth: 2 }));
  const svg = template.content.firstElementChild;
  if (
    template.content.childNodes.length !== 1 ||
    svg?.namespaceURI !== "http://www.w3.org/2000/svg"
  )
    throw new Error("类型图标必须是单个 SVG");
  svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  if (!svg.getAttribute("width")) svg.setAttribute("width", "24");
  if (!svg.getAttribute("height")) svg.setAttribute("height", "24");
  if (svg.outerHTML.length > 16 * 1024) throw new Error("类型图标超过 16 KB");
  return svg.outerHTML;
}

export function createMobileOwnData(
  database: string,
  token: string,
  data: MobileDataAdapter,
  changed: () => void,
  canRead: (context: PluginContext, kind: PluginEntityKind) => Promise<boolean>
) {
  let disposed = false;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const sessions = new Map<PluginContext, Promise<void>>();
  const leases = new WeakMap<PluginContext, string>();
  const declarations = new Map<PluginContext, Map<string, Promise<unknown>>>();
  const check = (context: PluginContext) => {
    context.signal.throwIfAborted();
    if (disposed || context.workspaceId !== database) throw new Error("插件工作区已失效");
  };
  const raw = async <T>(context: PluginContext, command: string, request: unknown): Promise<T> => {
    check(context);
    let lease = leases.get(context);
    if (!lease) {
      lease = crypto.randomUUID();
      leases.set(context, lease);
    }
    try {
      const result = await invoke<T>(command, {
        database,
        token,
        pluginId: context.pluginId,
        lease,
        request,
        timeZone,
      });
      check(context);
      return result;
    } catch (error) {
      if (/PLUGIN_CONFLICT:|CONTENT_VERSION_CONFLICT/.test(String(error)))
        throw new PluginConflictError(String(error));
      throw error;
    }
  };
  const ready = (context: PluginContext) => {
    check(context);
    let pending = sessions.get(context);
    if (!pending) {
      pending = raw<void>(context, "plugin_own_write", { method: "adopt" });
      sessions.set(context, pending);
      context.signal.addEventListener(
        "abort",
        () => {
          sessions.delete(context);
          declarations.delete(context);
          void invoke("plugin_own_write", {
            database,
            token,
            pluginId: context.pluginId,
            lease: leases.get(context),
            request: { method: "release" },
            timeZone,
          }).catch(() => undefined);
        },
        { once: true }
      );
    }
    return pending;
  };
  const settled = async (context: PluginContext) => {
    await ready(context);
    await Promise.all(declarations.get(context)?.values() ?? []);
    check(context);
  };
  const call = async <T>(
    context: PluginContext,
    request: Record<string, unknown>,
    write = false
  ): Promise<T> => {
    await settled(context);
    const result = await raw<T>(context, write ? "plugin_own_write" : "plugin_own_read", request);
    if (write) changed();
    return result;
  };
  const prepareValue = async <T>(
    context: PluginContext,
    value: T,
    storage: PluginStorageDeclaration | undefined
  ) => {
    if (storage === undefined) {
      await ready(context);
      await raw(context, "plugin_own_read", { method: "storage.assert" });
    }
    return preparePluginStorageValue(value, storage, async reference => {
      check(context);
      const result = await invoke<string>("plugin_library_resource", {
        database,
        token,
        pluginId: context.pluginId,
        reference,
      });
      check(context);
      return result;
    });
  };
  const storageValues: PluginStorageValuesAdapter = {
    async pending(context, scope, version) {
      await ready(context);
      return raw(context, "plugin_own_read", { method: "storage.pending", scope, version });
    },
    async commit(context, scope, declaration, updates, onPrepared) {
      await ready(context);
      const prepared = [];
      for (const update of updates) {
        prepared.push({
          ...update,
          migrated: {
            ...update.migrated,
            value: await prepareValue(context, update.migrated.value, declaration),
          },
        });
        onPrepared?.(prepared.length);
      }
      await raw(context, "plugin_own_write", {
        method: "storage.commit",
        scope,
        declaration,
        updates: prepared,
      });
      changed();
    },
  };
  const withReadable = async (
    context: PluginContext,
    op: Extract<PluginTransactionOp, { op: "link.add" }>
  ) => ({
    ...op,
    readable: op.readable && (await canRead(context, op.to.kind)),
  });
  const reserve = (context: PluginContext) => call<string>(context, { method: "reserve" }, true);
  const entities: EntitiesAdapter & Required<Pick<EntitiesAdapter, "registerKind">> = {
    async create(context, input, indexes) {
      const meta = await prepareValue(context, input.meta, input.storage);
      const id = await reserve(context);
      const content = await data.prepareContent(context, input.content);
      return call(
        context,
        {
          method: "entity.create",
          id,
          input: {
            ...input,
            storage: input.storage && readPluginStorageDeclaration(input.storage),
            meta,
            content: undefined,
          },
          indexes,
          content,
        },
        true
      );
    },
    get: (context, id) => call(context, { method: "entity.get", id }),
    find: (context, kind, key) => call(context, { method: "entity.find", kind, key }),
    query: (context, query) => call(context, { method: "entity.query", query }),
    count: (context, filter) => call(context, { method: "entity.count", filter }),
    backlinks: (context, id) => call(context, { method: "entity.backlinks", id }),
    async update(context, id, patch, expectedRevision, indexes, storage) {
      if (patch.meta === undefined)
        return call(
          context,
          { method: "entity.update", id, patch, expectedRevision, indexes, storage },
          true
        );
      const current = await call<import("@tau/plugins").PluginOwnEntity | null>(context, {
        method: "entity.get",
        id,
      });
      if (!current) throw new Error("内容不存在");
      const meta =
        patch.meta === undefined
          ? undefined
          : await prepareValue(context, patch.meta, storage?.[current.kind]);
      return call(
        context,
        {
          method: "entity.update",
          id,
          patch: { ...patch, ...(meta === undefined ? {} : { meta }) },
          expectedRevision,
          indexes,
          storage,
        },
        true
      );
    },
    delete: async (context, id, expectedRevision, storage) => {
      await call(context, { method: "entity.delete", id, expectedRevision, storage }, true);
    },
    registerKind(context, definition) {
      check(context);
      let active = true;
      let registered = declarations.get(context);
      if (!registered) {
        registered = new Map();
        declarations.set(context, registered);
      }
      const task = (async () => {
        await ready(context);
        const icon = await iconMarkup(definition.icon);
        check(context);
        if (!active) return;
        await raw(context, "plugin_own_write", {
          method: "entity.registerKind",
          definition: { kind: definition.kind, label: definition.label, icon },
        });
      })();
      registered.set(definition.kind, task);
      void task.catch(error => {
        if (!context.signal.aborted && !disposed) console.warn("插件内容类型登记失败", error);
      });
      return {
        dispose() {
          active = false;
          if (registered.get(definition.kind) === task) registered.delete(definition.kind);
        },
      };
    },
  };
  const records: RecordsAdapter = {
    async insert(context, collection, record, indexes) {
      const data = await prepareValue(context, record.data, record.storage);
      return call(
        context,
        {
          method: "record.insert",
          collection,
          ...record,
          data,
          storage: record.storage && readPluginStorageDeclaration(record.storage),
          indexes,
        },
        true
      );
    },
    get: (context, collection, id) => call(context, { method: "record.get", collection, id }),
    query: (context, collection, query) =>
      call(context, { method: "record.query", collection, query }),
    count: (context, collection, where) =>
      call(context, { method: "record.count", collection, where }),
    async update(context, collection, id, record, expectedRevision, indexes, storage) {
      const data = await prepareValue(context, record, storage);
      return call(
        context,
        { method: "record.update", collection, id, data, expectedRevision, indexes, storage },
        true
      );
    },
    delete: async (context, collection, id, expectedRevision, storage) => {
      await call(
        context,
        { method: "record.delete", collection, id, expectedRevision, storage },
        true
      );
    },
  };
  const links: LinksAdapter = {
    async add(context, link, readable, storage) {
      await settled(context);
      const allowed = readable && (await canRead(context, link.to.kind));
      const result = await raw<Awaited<ReturnType<LinksAdapter["add"]>>>(
        context,
        "plugin_own_write",
        { method: "link.add", ...link, readable: allowed, storage }
      );
      changed();
      return result;
    },
    list: (context, from, role) => call(context, { method: "link.list", from, role }),
    remove: async (context, id, storage) => {
      await call(context, { method: "link.remove", id, storage }, true);
    },
    reorder: async (context, from, ids, storage) => {
      await call(context, { method: "link.reorder", from, ids, storage }, true);
    },
  };
  const transaction: TransactionAdapter = {
    reserveEntityId: reserve,
    async commit(context, ops) {
      await ready(context);
      const prepared = [];
      const createdKinds = new Map(
        ops.flatMap(op => (op.op === "entity.create" ? [[op.id, op.input.kind] as const] : []))
      );
      for (const op of ops) {
        check(context);
        if (op.op === "entity.create") {
          const meta = await prepareValue(context, op.input.meta, op.input.storage);
          const content = await data.prepareContent(context, op.input.content);
          prepared.push({
            ...op,
            input: {
              ...op.input,
              storage: op.input.storage && readPluginStorageDeclaration(op.input.storage),
              meta,
              content: undefined,
            },
            content,
          });
        } else if (op.op === "entity.update" && op.patch.meta !== undefined) {
          const kind =
            createdKinds.get(op.id) ??
            (
              await call<import("@tau/plugins").PluginOwnEntity | null>(context, {
                method: "entity.get",
                id: op.id,
              })
            )?.kind;
          if (!kind) throw new Error("事务修改的插件内容不存在");
          const meta = await prepareValue(context, op.patch.meta, op.storage?.[kind]);
          prepared.push({ ...op, patch: { ...op.patch, meta } });
        } else if (op.op === "record.insert" || op.op === "record.update") {
          const data = await prepareValue(context, op.data, op.storage);
          prepared.push({
            ...op,
            data,
            ...(op.op === "record.insert" && op.storage
              ? { storage: readPluginStorageDeclaration(op.storage) }
              : {}),
          });
        } else prepared.push(op);
      }
      const authorized = [];
      await settled(context);
      for (const op of prepared)
        authorized.push(op.op === "link.add" ? await withReadable(context, op) : op);
      await raw(context, "plugin_own_write", { method: "transaction", ops: authorized });
      changed();
    },
  };
  return {
    entities,
    storageValues,
    records,
    links,
    transaction,
    ready,
    dispose() {
      disposed = true;
      for (const context of sessions.keys())
        void invoke("plugin_own_write", {
          database,
          token,
          pluginId: context.pluginId,
          lease: leases.get(context),
          request: { method: "release" },
          timeZone,
        }).catch(() => undefined);
      sessions.clear();
      declarations.clear();
    },
  };
}
export type MobileOwnData = ReturnType<typeof createMobileOwnData>;
