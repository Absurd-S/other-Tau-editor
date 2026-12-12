import { useMemo } from "react";
import { toast } from "@tau/ui";
import type { UseRemoteVideoDeps } from "@tau/shared";
import { convertFileSrc } from "@/commands";
import {
  downloadRemoteVideoWithProgress,
  getRemoteVideoCacheStatus,
} from "@/commands/remote-video-cache";
import { remoteVideoFailureText } from "@/services/remote-video-failure.binding";
import { RemoteVideoFailure } from "../../shared/remote-video-failure";

export function useDesktopRemoteVideoDeps(): UseRemoteVideoDeps {
  return useMemo(
    () => ({
      cacheVideo: async (options, onProgress) => {
        const result = await downloadRemoteVideoWithProgress(
          { url: options.url, fileName: options.fileName },
          onProgress
            ? progress => {
                onProgress({ ...progress });
              }
            : undefined
        );
        const localUrl = await convertFileSrc(result.localPath);
        return {
          localUrl,
          fileSize: result.fileSize,
          cached: result.cached,
        };
      },
      getCacheStatus: async url => {
        const status = await getRemoteVideoCacheStatus(url);
        if (!status) return null;
        return {
          cached: status.cached,
          // hook 把 localPath 直接当播放地址用，须转换成 webview 可加载 URL
          localPath: status.localPath ? await convertFileSrc(status.localPath) : undefined,
          fileSize: status.fileSize,
        };
      },
      showError: msg => toast.error(msg),
      errorText: error =>
        error instanceof RemoteVideoFailure ? remoteVideoFailureText(error) : undefined,
      isRemoteUrl: url => url.startsWith("http://") || url.startsWith("https://"),
    }),
    []
  );
}
