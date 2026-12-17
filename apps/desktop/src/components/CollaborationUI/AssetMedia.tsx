import type { ResourceService } from "@tau/shared/host-services";
import { MissingMediaFallback } from "@/components/MissingSyncedResourceCard";
import { useEffect, useState, type ComponentType, type Ref } from "react";
import { isManagedResource } from "@tau/collaboration";
import { RESOURCE_REFERENCE_PREFIX } from "@tau/db-schema/replication";
import type { ContentCollaborationBinding } from "@tau/editor-collab";
import { isOriginalUnavailable } from "@/utils/localMediaPath";
import { useRoomI18n } from "./room.i18n";

/**
 * 包装平台媒体组件：将协同资源引用（服务器资产 / 仅本机资源）解析为本地地址后再渲染。
 * 解析失败（仅本机资源在其他成员设备上、资产被撤销）显示占位，不渲染空播放器。
 * 泛型透传保持插槽组件的原有 props 类型。
 */
export function createAssetMedia<P extends { src?: string; ref?: Ref<HTMLMediaElement> }>(
  Component: ComponentType<P>,
  binding: Pick<ContentCollaborationBinding, "resolveResource"> &
    Pick<ResourceService, "resolveLibraryReference">,
  kind: "video" | "audio"
): ComponentType<P> {
  function AssetMedia(props: P) {
    const { t } = useRoomI18n();
    const source = typeof props.src === "string" ? props.src : "";
    const managed = isManagedResource(source);
    const [attempt, setAttempt] = useState(0);
    const [resolved, setResolved] = useState<string | null>();
    useEffect(() => {
      let active = true;
      let retry: ReturnType<typeof setTimeout> | undefined;
      setResolved(undefined);
      const resolve = () => {
        void binding
          .resolveResource(source)
          .then(path => {
            if (active) setResolved(path);
          })
          .catch(error => {
            if (active) {
              if (isOriginalUnavailable(error)) {
                setResolved(null);
                return;
              }
              setResolved("");
              if (source.startsWith(RESOURCE_REFERENCE_PREFIX)) retry = setTimeout(resolve, 1000);
            }
          });
      };
      if (managed) resolve();
      return () => {
        active = false;
        if (retry) clearTimeout(retry);
      };
    }, [source, managed, attempt]);
    if (managed && (resolved === null || resolved === "")) {
      const hint =
        resolved === null ? (
          <span>{t("asset.unavailable")}</span>
        ) : (
          <div
            className="border-line-1 bg-page text-ink-3 rounded-tau-md text-tau-sm flex min-h-24 w-[min(480px,100%)] items-center justify-center gap-2 border border-dashed px-4 py-6"
            title={t(source.startsWith(RESOURCE_REFERENCE_PREFIX) ? "asset.pending" : "asset.hint")}
          >
            <i className="bg-warn h-[7px] w-[7px] flex-none rounded-full" />
            {t(source.startsWith(RESOURCE_REFERENCE_PREFIX) ? "asset.pending" : `asset.${kind}`)}
          </div>
        );
      if (!binding.resolveLibraryReference) return hint;
      return (
        <MissingMediaFallback
          source={source}
          kind={kind}
          resolveLibraryReference={binding.resolveLibraryReference}
          retry={() => setAttempt(n => n + 1)}
        >
          {hint}
        </MissingMediaFallback>
      );
    }
    return (
      <Component {...props} ref={props.ref} src={managed ? (resolved ?? undefined) : source} />
    );
  }
  AssetMedia.displayName = "CollaborationAssetMedia";
  return AssetMedia;
}
