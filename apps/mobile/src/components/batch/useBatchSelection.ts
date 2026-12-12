import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useSheetBackDismiss } from "../../router/useSheetBackDismiss";
import { getBatchItems, type BatchItem, type BatchItemsFilter } from "../../services/tauri";
import {
  assertContentWriteContext,
  captureContentWriteContext,
} from "../../services/content-write-context";
import {
  activeDatabase,
  databaseReplacementState,
  subscribeDatabaseReplacement,
} from "../../services/database-runtime";
import { toast } from "../toast";
import { isDatabaseReplaced, runBatchMutation, type BatchChange } from "./batchOperations";
import { useMobileBatchI18n } from "./i18n";

type BatchPanel = "tag" | "export" | "delete";
type Selection = {
  ids: ReadonlySet<number>;
  snapshot?: readonly BatchItem[];
};

export function useBatchSelection(
  items: readonly BatchItem[],
  total: number,
  filter: BatchItemsFilter,
  invalidate: () => void | Promise<void>
) {
  const { t } = useMobileBatchI18n();
  const database = activeDatabase();
  const replacement = useSyncExternalStore(subscribeDatabaseReplacement, databaseReplacementState);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [panel, setPanel] = useState<BatchPanel | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const scope = JSON.stringify([
    database,
    replacement.version,
    filter.kind,
    filter.tag,
    filter.untagged,
    filter.sort,
  ]);
  const currentScope = useRef(scope);

  const clear = useCallback(() => {
    setSelection(null);
    setPanel(null);
  }, []);

  // Activity 恢复也会重挂 effect，仅在实际切换筛选或资料库时清空。
  useLayoutEffect(() => {
    if (currentScope.current === scope) return;
    currentScope.current = scope;
    running.current = false;
    setBusy(false);
    clear();
  }, [clear, scope]);

  const selecting = selection !== null;
  const exit = useCallback(() => {
    if (!running.current) clear();
  }, [clear]);
  useSheetBackDismiss(selecting, exit);

  const enterWith = (id: number) => {
    if (!running.current && !replacement.active) setSelection({ ids: new Set([id]) });
  };

  const toggle = useCallback((id: number) => {
    if (running.current) return;
    setSelection(prev => {
      if (!prev) return null;
      const ids = new Set(prev.ids);
      if (ids.has(id)) ids.delete(id);
      else ids.add(id);
      return { ...prev, ids };
    });
  }, []);

  const selectedItems = useMemo(() => {
    if (!selection) return [];
    if (!selection.snapshot) return items.filter(item => selection.ids.has(item.id));
    const rows = new Map(selection.snapshot.map(item => [item.id, item]));
    for (const item of items) rows.set(item.id, item);
    return [...rows.values()].filter(item => selection.ids.has(item.id));
  }, [items, selection]);
  const allSelected = selectedItems.length > 0 && selectedItems.length === total;
  const allPinned = selectedItems.length > 0 && selectedItems.every(item => item.isTop);

  const run = async (action: BatchChange | "selectAll") => {
    if (!selection || running.current || replacement.active || currentScope.current !== scope)
      return;
    if (action !== "selectAll" && !selectedItems.length) return;
    running.current = true;
    setBusy(true);
    try {
      const context = await captureContentWriteContext(database);
      if (currentScope.current !== scope || context.version !== replacement.version) return;
      if (action === "selectAll") {
        const snapshot = await getBatchItems(filter, context);
        assertContentWriteContext(context);
        if (currentScope.current === scope) {
          setSelection({ snapshot, ids: new Set(snapshot.map(item => item.id)) });
        }
        return;
      }

      const failedIds = await runBatchMutation(filter.kind, selectedItems, action, context);
      await invalidate();
      assertContentWriteContext(context);
      if (currentScope.current !== scope) return;
      setPanel(null);
      setSelection(
        failedIds.size
          ? { ids: failedIds, snapshot: selectedItems.filter(item => failedIds.has(item.id)) }
          : null
      );
      const ok = selectedItems.length - failedIds.size;
      if (failedIds.size) {
        toast({
          type: "info",
          text: t(`result.${action.type}Partial`, { ok, failed: failedIds.size }),
        });
      } else {
        const verb = action.type === "pin" && !action.isTop ? "unpin" : action.type;
        toast({ type: "success", text: t(`result.${verb}Done`, { ok }) });
      }
    } catch (error) {
      if (currentScope.current !== scope || database !== activeDatabase()) return;
      if (isDatabaseReplaced(error)) {
        clear();
        toast({ type: "info", text: t("result.libraryChanged") });
      } else {
        toast({ type: "error", text: t("result.failed") });
      }
    } finally {
      if (currentScope.current === scope) {
        running.current = false;
        setBusy(false);
      }
    }
  };

  const toggleAll = () => {
    if (running.current) return;
    if (allSelected) setSelection({ ids: new Set() });
    else void run("selectAll");
  };

  return {
    kind: filter.kind,
    database,
    selecting,
    selectedIds: selection?.ids,
    selectedItems,
    allSelected,
    allPinned,
    busy,
    panel,
    setPanel,
    enterWith,
    exit,
    toggle,
    toggleAll,
    apply: run,
  };
}
