import { useState } from "react";
import { Check, Paperclip, Upload } from "lucide-react";
import { Button, Dialog, DialogBody, Spinner, cn, toast } from "@tau/ui";
import { formatAttachmentFileSize } from "@tau/shared/file-attachment";
import type { ResourceService } from "@tau/shared/host-services";
import { selectFile, readBinaryFile, getFileBaseName } from "@/commands";
import useSettingStore, { EImageBed } from "@/stores/useSettingStore";
import { uploadFileAttachment } from "../../utils";
import type { FileAttachmentElement } from "../../types";
import { fileAttachmentTranslator, useFileAttachmentI18n } from "../../i18n";

interface SelectFileModalProps {
  open: boolean;
  signal: AbortSignal;
  upload?: ResourceService["uploadAttachment"];
  onOk: (attachment: FileAttachmentElement) => void;
  onCancel: () => void;
}

const SelectFileModal = ({ open, signal, upload, onOk, onCancel }: SelectFileModalProps) => {
  const { t } = useFileAttachmentI18n();
  const local = useSettingStore(state => state.setting.imageBed.active === EImageBed.Local);
  const [selection, setSelection] = useState<{ path: string; file: File }>();
  const [reading, setReading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const file = selection?.file;

  const handleSelect = async () => {
    setReading(true);
    try {
      const selected = await selectFile();
      if (signal.aborted || !selected || selected.length !== 1) return;
      const path = selected[0];
      const [bytes, name] = await Promise.all([readBinaryFile(path), getFileBaseName(path)]);
      if (!signal.aborted)
        setSelection({ path, file: new File([bytes as Uint8Array<ArrayBuffer>], name) });
    } catch {
      if (!signal.aborted) toast.error(fileAttachmentTranslator.t("select.failed"));
    } finally {
      setReading(false);
    }
  };

  const handleOk = async () => {
    if (!file || reading || submitting || signal.aborted) return;
    setSubmitting(true);
    try {
      const attachment = await uploadFileAttachment(file, signal, upload);
      if (!signal.aborted) onOk(attachment);
    } catch {
      if (!signal.aborted)
        toast.error(fileAttachmentTranslator.t("upload.failed", { name: file.name }));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={next => !next && onCancel()}
      title={t("insert.title")}
      icon={<Paperclip className="size-4" strokeWidth={1.75} />}
      locked={submitting}
      footer={
        <>
          <Button variant="secondary" size="sm" disabled={submitting} onClick={onCancel}>
            {t("cancel")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!file || reading}
            loading={submitting}
            loadingText={t("insert.pending")}
            onClick={() => void handleOk()}
          >
            {t("insert")}
          </Button>
        </>
      }
    >
      <DialogBody>
        <div className="flex flex-col gap-3.5">
          <button
            type="button"
            data-autofocus
            className={cn(
              "border-line-1 rounded-tau-md hover:border-accent hover:bg-accent-soft/40 flex cursor-pointer flex-col items-center gap-2 border border-dashed px-6 py-7 text-center transition-colors",
              submitting && "pointer-events-none"
            )}
            disabled={reading || submitting}
            onClick={() => void handleSelect()}
          >
            {reading || submitting ? (
              <Spinner className="size-5" />
            ) : file ? (
              <Check className="text-ok size-5" strokeWidth={2} />
            ) : (
              <Upload className="text-ink-2 size-5" strokeWidth={1.75} />
            )}
            <span className="text-tau-body text-ink-1 max-w-full truncate font-medium">
              {file?.name || t("select.local")}
            </span>
            <span className="text-tau-sm text-ink-3 max-w-full truncate" title={selection?.path}>
              {file
                ? [formatAttachmentFileSize(file.size), selection?.path].filter(Boolean).join(" · ")
                : t("select.anyType")}
            </span>
          </button>
          <p className="text-tau-sm text-ink-2">{t(local ? "save.local" : "save.remote")}</p>
        </div>
      </DialogBody>
    </Dialog>
  );
};

export default SelectFileModal;
