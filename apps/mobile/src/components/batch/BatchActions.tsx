import { MobileConfirmDialog } from "../MobileConfirmDialog";
import { BatchActionBar } from "./BatchActionBar";
import { BatchExportSheet } from "./BatchExportSheet";
import { BatchTagSheet } from "./BatchTagSheet";
import { useMobileBatchI18n } from "./i18n";
import type { useBatchSelection } from "./useBatchSelection";

type BatchActionsProps = {
  batch: ReturnType<typeof useBatchSelection>;
  allKnownTags: readonly string[];
};

export function BatchActions({ batch, allKnownTags }: BatchActionsProps) {
  const { t, locale } = useMobileBatchI18n();
  const { kind, panel, busy, selectedItems, allPinned, setPanel, apply } = batch;
  const close = () => {
    if (!busy) setPanel(null);
  };
  return (
    <>
      {batch.selecting ? (
        <BatchActionBar
          coverDock={kind === "card"}
          selectedCount={selectedItems.length}
          allPinned={allPinned}
          busy={busy}
          onTags={() => setPanel("tag")}
          onTogglePin={() => void apply({ type: "pin", isTop: !allPinned })}
          onExportMd={() => setPanel("export")}
          onDelete={() => setPanel("delete")}
        />
      ) : null}
      <BatchTagSheet
        open={panel === "tag"}
        kind={kind}
        selectedItems={selectedItems}
        allKnownTags={allKnownTags}
        busy={busy}
        onApply={change => apply({ type: "tag", change })}
        onClose={close}
      />
      <BatchExportSheet
        open={panel === "export"}
        database={batch.database}
        items={selectedItems}
        fileBaseName={kind === "card" ? "cards" : "articles"}
        onClose={close}
      />
      <MobileConfirmDialog
        open={panel === "delete"}
        title={t(kind === "card" ? "delete.titleCards" : "delete.titleArticles", {
          count: selectedItems.length.toLocaleString(locale),
        })}
        description={t("delete.desc")}
        cancelText={t("delete.cancel")}
        confirmText={t("delete.confirm")}
        danger
        loading={busy}
        onCancel={close}
        onConfirm={() => void apply({ type: "delete" })}
      />
    </>
  );
}
