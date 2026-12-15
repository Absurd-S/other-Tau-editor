import type { LocalHtmlPreview } from "../../../host-services";
import {
  forwardRef,
  useImperativeHandle,
  useRef,
  useEffect,
  CSSProperties,
  memo,
  useState,
} from "react";

export interface WebviewRef {
  getTitle: () => string;
  getURL: () => string;
  getHTML: () => Promise<string>;
  reload: () => void;
  stop: () => void;
  goBack: () => void;
  goForward: () => void;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
}

export interface WebviewProps {
  src?: string;
  className?: string;
  style?: CSSProperties;
  preload?: string;
  allowPopups?: boolean;
  userAgent?: string;
  onLoad?: () => void;
  onError?: (error: Error) => void;
  onTitleChange?: (title: string) => void;
  onURLChange?: (url: string) => void;
  sourceType?: "local" | "remote" | "url";

  previewHtml?: (reference: string) => Promise<LocalHtmlPreview>;
  convertFileSrc?: (path: string) => Promise<string>;
  getHomeDir?: () => Promise<string>;
  resolveLocalPath?: (reference: string) => Promise<string>;
  remoteResourceToLocal?: (url: string) => Promise<string>;
}

/** Electron webview 元素：React 只提供空壳 HTMLWebViewElement，这里声明用到的 Electron API 子集 */
interface ElectronWebviewElement extends HTMLWebViewElement {
  getTitle(): string;
  getURL(): string;
  executeJavaScript(script: string): Promise<string>;
  reload(): void;
  stop(): void;
  goBack(): void;
  goForward(): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
}

/** Electron webview 事件载荷：仅标注本组件消费的字段（全部可选，可与 Event 交叉） */
type WebviewEvent = Event & { errorDescription?: string; title?: string; url?: string };

const isElectron =
  typeof window !== "undefined" && !!(window as Window & { electron?: unknown }).electron;

const Webview = forwardRef<WebviewRef, WebviewProps>((props, ref) => {
  const {
    src,
    className,
    style,
    preload,
    allowPopups = false,
    userAgent,
    onLoad,
    onError,
    onTitleChange,
    onURLChange,
    sourceType,
    previewHtml,
    convertFileSrc,
    getHomeDir,
    resolveLocalPath,
    remoteResourceToLocal,
  } = props;

  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [resolvedSrc, setResolvedSrc] = useState<string>();
  const [preview, setPreview] = useState<LocalHtmlPreview>();
  const [failure, setFailure] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let lease: LocalHtmlPreview | undefined;
    setFailure(undefined);
    setPreview(undefined);
    setResolvedSrc(undefined);

    const resolveLocalFile = async (path: string) => {
      if (cancelled) return;
      if (!convertFileSrc) {
        setResolvedSrc(path);
        return;
      }

      const absolutePath = resolveLocalPath
        ? await resolveLocalPath(path)
        : path.startsWith("~") && getHomeDir
          ? `${await getHomeDir()}${path.slice(1)}`
          : path;
      const fileSrc = await convertFileSrc(absolutePath);
      if (!cancelled) {
        setResolvedSrc(fileSrc);
      }
    };

    const resolveSrc = async () => {
      if (!src) {
        setResolvedSrc(undefined);
        return;
      }

      const trimmedSrc = src.trim();
      const isHttp = /^https?:\/\//i.test(trimmedSrc);
      const collaboration = /^tau-collab-(asset|local):/.test(trimmedSrc);
      const mounted = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):24678\//i.test(trimmedSrc);
      if (isElectron && previewHtml && (sourceType === "local" || mounted || !isHttp)) {
        try {
          if (collaboration && !remoteResourceToLocal) throw new Error("资源解析能力未提供");
          const reference =
            collaboration && remoteResourceToLocal
              ? await remoteResourceToLocal(trimmedSrc)
              : trimmedSrc;
          if (cancelled) return;
          const result = await previewHtml(reference);
          if (cancelled) result.release();
          else {
            lease = result;
            setPreview(result);
            setResolvedSrc(result.url);
          }
        } catch (error) {
          if (!cancelled) setFailure(error instanceof Error ? error.message : String(error));
        }
        return;
      }
      if (collaboration) {
        try {
          if (!remoteResourceToLocal) throw new Error("资源解析能力未提供");
          await resolveLocalFile(await remoteResourceToLocal(trimmedSrc));
        } catch {
          if (!cancelled) setResolvedSrc(undefined);
        }
        return;
      }

      if (isHttp) {
        if (sourceType === "local" && remoteResourceToLocal) {
          try {
            const localPath = await remoteResourceToLocal(trimmedSrc);
            await resolveLocalFile(localPath);
          } catch (error) {
            console.error("下载 Webview 资源失败:", error);
            if (!cancelled) {
              setResolvedSrc(trimmedSrc);
            }
          }
          return;
        }
        setResolvedSrc(trimmedSrc);
        return;
      }

      if (
        /^[a-zA-Z]+:\/\//.test(trimmedSrc) ||
        trimmedSrc.startsWith("data:") ||
        trimmedSrc.startsWith("blob:")
      ) {
        setResolvedSrc(trimmedSrc);
        return;
      }

      try {
        await resolveLocalFile(trimmedSrc);
      } catch (error) {
        console.error("转换 Webview 路径失败:", error);
        if (!cancelled) {
          setResolvedSrc(trimmedSrc);
        }
      }
    };

    resolveSrc();

    return () => {
      cancelled = true;
      lease?.release();
    };
  }, [
    src,
    sourceType,
    previewHtml,
    convertFileSrc,
    getHomeDir,
    resolveLocalPath,
    remoteResourceToLocal,
    attempt,
  ]);

  useImperativeHandle(ref, () => ({
    getTitle: () => {
      if (isElectron && webviewRef.current) {
        return webviewRef.current.getTitle?.() || "";
      }
      if (iframeRef.current) {
        try {
          return iframeRef.current.contentDocument?.title || "";
        } catch {
          return "";
        }
      }
      return "";
    },
    getURL: () => {
      if (isElectron && webviewRef.current) {
        return webviewRef.current.getURL?.() || "";
      }
      if (iframeRef.current) {
        return iframeRef.current.src || "";
      }
      return "";
    },
    getHTML: async () => {
      if (isElectron && webviewRef.current) {
        return (
          (await webviewRef.current.executeJavaScript?.("document.documentElement.outerHTML")) || ""
        );
      }
      if (iframeRef.current) {
        try {
          return iframeRef.current.contentDocument?.documentElement.outerHTML || "";
        } catch {
          return "";
        }
      }
      return "";
    },
    reload: () => {
      if (failure) {
        setAttempt(value => value + 1);
        return;
      }
      if (isElectron && webviewRef.current) {
        webviewRef.current.reload?.();
      }
    },
    stop: () => {
      if (isElectron && webviewRef.current) {
        webviewRef.current.stop?.();
      } else if (iframeRef.current) {
        iframeRef.current.contentWindow?.stop?.();
      }
    },
    goBack: () => {
      if (isElectron && webviewRef.current?.canGoBack?.()) {
        webviewRef.current.goBack?.();
      } else if (iframeRef.current) {
        iframeRef.current.contentWindow?.history.back();
      }
    },
    goForward: () => {
      if (isElectron && webviewRef.current?.canGoForward?.()) {
        webviewRef.current.goForward?.();
      } else if (iframeRef.current) {
        iframeRef.current.contentWindow?.history.forward();
      }
    },
    canGoBack: () => {
      if (isElectron && webviewRef.current) {
        return !!webviewRef.current.canGoBack?.();
      }
      return false;
    },
    canGoForward: () => {
      if (isElectron && webviewRef.current) {
        return !!webviewRef.current.canGoForward?.();
      }
      return false;
    },
  }));

  useEffect(() => {
    if (isElectron && webviewRef.current) {
      const webview = webviewRef.current;

      const handleWebviewReady = () => {
        webview.executeJavaScript?.(`
          document.addEventListener('contextmenu', (e) => {
            e.stopPropagation();
          }, true);
        `);
        onLoad?.();
      };

      webview.addEventListener?.("dom-ready", handleWebviewReady);

      webview.addEventListener?.("did-fail-load", (event: WebviewEvent) => {
        onError?.(new Error(`Failed to load: ${event.errorDescription ?? "unknown error"}`));
      });

      webview.addEventListener?.("page-title-updated", (event: WebviewEvent) => {
        onTitleChange?.(event.title ?? "");
      });

      webview.addEventListener?.("did-navigate", (event: WebviewEvent) => {
        onURLChange?.(event.url ?? "");
      });

      return () => {
        webview.removeEventListener?.("dom-ready", handleWebviewReady);
      };
    } else if (iframeRef.current) {
      const iframe = iframeRef.current;

      const handleLoad = () => {
        onLoad?.();
      };

      const handleError = () => {
        onError?.(new Error("Failed to load iframe"));
      };

      iframe.addEventListener("load", handleLoad);
      iframe.addEventListener("error", handleError);

      return () => {
        iframe.removeEventListener("load", handleLoad);
        iframe.removeEventListener("error", handleError);
      };
    }
  }, [onLoad, onError, onTitleChange, onURLChange, resolvedSrc]);

  if (failure)
    return (
      <div className={className} style={style}>
        <button type="button" onClick={() => setAttempt(value => value + 1)}>
          {failure}
        </button>
      </div>
    );
  if (isElectron) {
    if (!resolvedSrc) return <div className={className} style={style} />;
    return (
      <div className={className} style={style}>
        <webview
          key={resolvedSrc}
          ref={webviewRef}
          style={{ width: "100%", height: "100%" }}
          preload={preview ? undefined : preload}
          {...(allowPopups ? { allowpopups: true } : {})}
          useragent={userAgent}
          webpreferences="sandbox=true,contextIsolation=true,enableRemoteModule=false,nodeIntegration=false"
          partition={preview?.partition ?? "persist:main"}
          src={resolvedSrc}
        />
      </div>
    );
  } else {
    return (
      <iframe
        ref={iframeRef}
        src={resolvedSrc}
        className={className}
        style={{ width: "100%", height: "100%", border: "none", ...style }}
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
        title="webview"
      />
    );
  }
});

Webview.displayName = "Webview";

export default memo(Webview);
