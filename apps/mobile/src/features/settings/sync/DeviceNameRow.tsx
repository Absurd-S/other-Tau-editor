import { DEVICE_NAME_MAX_LENGTH } from "@tau/shared/device-name";
import { useLayoutEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useAppContext } from "../../../app/AppContext";
import { BottomSheet } from "../../../components/BottomSheet";
import { toast } from "../../../components/toast";
import { GroupCard, GroupRow } from "../components/ui";
import { ActionButton } from "../storage/fields";
import { syncTranslator, useSyncI18n } from "./i18n";

export function DeviceNameEditSheet({
  open,
  name,
  onClose,
}: {
  open: boolean;
  name: string;
  onClose: () => void;
}) {
  const { t } = useSyncI18n();
  const app = useAppContext();
  const [draft, setDraft] = useState(name);
  const [busy, setBusy] = useState(false);

  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (open && !wasOpen.current) setDraft(name);
    wasOpen.current = open;
  }, [open, name]);

  const value = draft.trim();

  const save = async () => {
    if (!value || busy) return;
    setBusy(true);
    try {
      await app.syncSettings.saveDeviceName(value);
      toast.success(syncTranslator.t("deviceName.saved"));
      onClose();
    } catch (error) {
      app.presentError(error, syncTranslator.t("deviceName.failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet open={open} title={t("deviceName.edit")} dismissible={!busy} onClose={onClose}>
      <label className="text-ink-2 text-tau-sm leading-relaxed">
        {t("deviceName.hint")}
        <input
          className="input-base bg-surface border-line-1 mt-2 w-full px-4 py-3"
          maxLength={DEVICE_NAME_MAX_LENGTH}
          disabled={busy}
          aria-label={t("deviceName.label")}
          value={draft}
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
  );
}

export function DeviceNameRow({ name, bare = false }: { name: string; bare?: boolean }) {
  const { t } = useSyncI18n();
  const [open, setOpen] = useState(false);

  const row = (
    <GroupRow onClick={() => setOpen(true)} className="[&::before]:!left-4">
      <span className="text-ink-1 min-w-0 flex-1 text-[15px] font-medium">
        {t("deviceName.label")}
      </span>
      <span className="text-ink-3 text-tau-sm max-w-[50%] truncate">{name}</span>
      <ChevronRight size={15} className="text-ink-3 shrink-0" aria-hidden="true" />
    </GroupRow>
  );

  return (
    <>
      {bare ? row : <GroupCard>{row}</GroupCard>}
      <DeviceNameEditSheet open={open} name={name} onClose={() => setOpen(false)} />
    </>
  );
}
