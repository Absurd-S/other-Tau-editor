import { DEVICE_NAME_MAX_LENGTH } from "@tau/shared/device-name";
import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { useAppContext } from "../../../app/AppContext";
import { BottomSheet } from "../../../components/BottomSheet";
import { toast } from "../../../components/toast";
import { GroupCard, GroupRow } from "../components/ui";
import { ActionButton } from "../storage/fields";
import { syncTranslator, useSyncI18n } from "./i18n";

export function DeviceNameRow({ name }: { name: string }) {
  const { t } = useSyncI18n();
  const app = useAppContext();
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const value = draft?.trim();

  const save = async () => {
    if (!value || busy) return;
    setBusy(true);
    try {
      await app.syncSettings.saveDeviceName(value);
      toast.success(syncTranslator.t("deviceName.saved"));
      setDraft(undefined);
    } catch (error) {
      app.presentError(error, syncTranslator.t("deviceName.failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <GroupCard>
        <GroupRow onClick={() => setDraft(name)}>
          <span className="text-ink-1 text-tau-body min-w-0 flex-1 font-medium">
            {t("deviceName.label")}
          </span>
          <span className="text-ink-3 text-tau-meta max-w-[50%] truncate">{name}</span>
          <ChevronRight size={16} className="text-ink-3" aria-hidden="true" />
        </GroupRow>
      </GroupCard>
      <BottomSheet
        open={draft !== undefined}
        title={t("deviceName.edit")}
        dismissible={!busy}
        onClose={() => setDraft(undefined)}
      >
        <label className="text-ink-2 text-tau-meta">
          {t("deviceName.hint")}
          <input
            className="input-base mt-2 w-full px-4 py-3"
            maxLength={DEVICE_NAME_MAX_LENGTH}
            disabled={busy}
            aria-label={t("deviceName.label")}
            value={draft ?? ""}
            onChange={event => setDraft(event.currentTarget.value)}
            placeholder={t("deviceName.placeholder")}
          />
        </label>
        <div className="mt-4">
          <ActionButton
            emphasis
            busy={busy}
            disabled={busy || !value || value === name}
            label={t(busy ? "deviceName.saving" : "deviceName.save")}
            onClick={() => void save()}
          />
        </div>
      </BottomSheet>
    </>
  );
}
