import { Webview } from "@tau/shared";
import { usePageParams } from "@/page/PageProvider";
import { previewLocalHtml } from "@/services/open-attachment";

export function WebView() {
  const { url, sourceType } = usePageParams<{ url: string; sourceType?: string }>();
  return (
    <Webview
      key={url}
      src={url}
      className="h-full w-full"
      sourceType={sourceType === "local" ? "local" : "remote"}
      previewHtml={previewLocalHtml}
    />
  );
}
