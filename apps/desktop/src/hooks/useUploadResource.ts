import { useMemoizedFn } from "ahooks";
import { copyJson } from "@tau/plugins/host";
import useSettingStore, { EImageBed } from "@/stores/useSettingStore";
import { compressImage } from "@/commands/file";
import { uploadPluginResource } from "@/commands/plugin-local";
import { copyFileToLocal, copyCollaborationFile } from "@/utils/resouce";
import { splitUploadName, uniqueUploadName, UploadPluginError } from "@/services/resource-upload";
import { captureLibraryFiles } from "@/services/library-files";
import type { LibraryFileContext } from "@/commands/contracts/library-storage";

export const uploadResourceWithMetadata = async (
  file: File,
  signal?: AbortSignal,
  input?: LibraryFileContext,
  options: { compress?: boolean; collaboration?: boolean } = {}
) => {
  signal?.throwIfAborted();
  // 固定本次目标与配置，压缩期间切换设置不会把文件发往另一个存储。
  const { imageBed } = useSettingStore.getState().setting;
  const local =
    imageBed.active === EImageBed.Local
      ? input
        ? { context: input }
        : await captureLibraryFiles()
      : undefined;
  const pluginId = imageBed.plugin?.id;
  const config = copyJson(pluginId ? (imageBed.plugin?.configurations[pluginId] ?? {}) : {});
  let processedFile = file;
  if (
    options.compress !== false &&
    imageBed.enableCompression &&
    ["image/png", "image/jpeg", "image/jpg"].includes(file.type.toLowerCase())
  ) {
    try {
      const bytes = await compressImage(new Uint8Array(await file.arrayBuffer()), file.type);
      processedFile = new File(
        [bytes.slice().buffer as ArrayBuffer],
        `${splitUploadName(file.name)[0]}.webp`,
        { type: "image/webp" }
      );
    } catch (error) {
      console.error("图片压缩失败，使用原始文件", error);
    }
  }
  signal?.throwIfAborted();
  const metadata = { name: processedFile.name, mime: processedFile.type };
  if (imageBed.active === EImageBed.Local) {
    const path = options.collaboration
      ? await copyCollaborationFile(processedFile, processedFile.name, local?.context)
      : await copyFileToLocal(processedFile, local?.context, signal);
    signal?.throwIfAborted();
    return { reference: path, ...metadata };
  }
  if (!pluginId) throw new UploadPluginError("");
  const reference = await uploadPluginResource(
    {
      pluginId,
      config,
      file: {
        name: uniqueUploadName(processedFile.name),
        mimeType: processedFile.type,
        content: new Uint8Array(await processedFile.arrayBuffer()),
      },
    },
    signal
  ).catch((error: unknown) => {
    signal?.throwIfAborted();
    throw new UploadPluginError(pluginId, error);
  });
  return { reference, ...metadata };
};

export const uploadResource = async (...args: Parameters<typeof uploadResourceWithMetadata>) =>
  (await uploadResourceWithMetadata(...args)).reference;

export default function useUploadResource() {
  return useMemoizedFn(uploadResource);
}
