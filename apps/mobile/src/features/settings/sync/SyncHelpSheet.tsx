import { Info } from "lucide-react";
import { BottomSheet } from "../../../components/BottomSheet";
import { syncTranslator, useSyncI18n } from "./i18n";

export type MobileSyncHelpTopic =
  | "legacyPlugins"
  | "diagnostics"
  | "errorRecovery"
  | "frequency"
  | "downloadMode"
  | "overwriteNoAuto"
  | "removeDevice"
  | "cloudGc";

export function SyncHelpButton({
  topic,
  onOpen,
}: {
  topic: MobileSyncHelpTopic;
  onOpen(topic: MobileSyncHelpTopic): void;
}) {
  useSyncI18n();
  const title = syncTranslator.t(`help.${topic}.title`);
  return (
    <button
      type="button"
      aria-label={title}
      title={title}
      onClick={event => {
        event.stopPropagation();
        onOpen(topic);
      }}
      className="text-ink-3 active:bg-hover -mx-1.5 -my-2 inline-flex size-10 shrink-0 items-center justify-center rounded-full transition-colors"
    >
      <Info size={14} strokeWidth={2} aria-hidden="true" />
    </button>
  );
}

export function SyncHelpSheet({
  topic,
  onClose,
}: {
  topic: MobileSyncHelpTopic | null;
  onClose(): void;
}) {
  useSyncI18n();
  const title = topic ? syncTranslator.t(`help.${topic}.title`) : "";
  return (
    <BottomSheet open={topic !== null} title={title} onClose={onClose}>
      {topic && (
        <div className="text-ink-2 text-tau-meta space-y-2.5 pb-2 leading-relaxed">
          {topic === "frequency" ? (
            <>
              <ul className="list-disc space-y-1.5 pl-4">
                <li>{syncTranslator.t("help.frequency.b1")}</li>
                <li>{syncTranslator.t("help.frequency.b2")}</li>
                <li>{syncTranslator.t("help.frequency.b3")}</li>
              </ul>
              <p className="border-line-2 text-ink-3 text-tau-sm border-t pt-2.5">
                {syncTranslator.t("help.frequency.note")}
              </p>
            </>
          ) : topic === "downloadMode" ? (
            <ul className="list-disc space-y-1.5 pl-4">
              <li>{syncTranslator.t("help.downloadMode.b1")}</li>
              <li>{syncTranslator.t("help.downloadMode.b2")}</li>
            </ul>
          ) : (
            <p>{syncTranslator.t(`help.${topic}.body`)}</p>
          )}
        </div>
      )}
    </BottomSheet>
  );
}
