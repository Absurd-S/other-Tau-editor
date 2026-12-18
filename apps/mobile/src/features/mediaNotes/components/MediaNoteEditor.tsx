import { mediaT } from "../i18n";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Editor as SlateEditor } from "slate";
import { Editor, type EditorRef } from "@tau/editor";
import { Bold, Camera, Clock, Heading2, Keyboard, Pencil, Plus, Quote, Trash2 } from "lucide-react";
import type { ContentDetailResponse } from "../../../types";
import type { MediaNoteKind, MediaNoteTabItem } from "../../../services/mediaNotes";
import { useEditContent } from "../../../hooks/useEditContent";
import useLocalContentDocument, {
  type LocalContentDocument,
} from "../../../hooks/useLocalContentDocument";
import { useMobileContentKit } from "../../../services/editorKit";
import { EditorKitPending } from "../../../components/EditorKitPending";
import { useKeyboardViewport } from "../../../components/KeyboardViewportProvider";
import BottomSheet from "../../../components/BottomSheet";
import { toast } from "../../../components/toast";
import {
  extractNoteTimestampSeconds,
  formatTimestampSec,
  insertMobileHeading,
  insertMobileTranscriptQuote,
  insertMobileVideoScreenshot,
  insertMobileVideoTimestamp,
  insertMobileWikiLinkTrigger,
  toggleMobileBold,
} from "../editor/videoRefExtensions";

export interface MediaNoteEditorHandle {
  insertTimestamp: (timeSec: number) => void;
  insertQuote: (text: string, timeSec: number) => void;
  insertScreenshot: (url: string, timeSec: number) => void;
  createTab: () => Promise<void>;
  ready: () => boolean;
  flush: () => Promise<boolean>;
}

interface MediaNoteEditorProps {
  kind: MediaNoteKind;
  stamp?: {
    source: import("@tau/db-schema/content-identities").ContentEntityReference;
    origin: { title: string; url?: string };
  };
  onReady: (contentId: number) => void;
  noteItems: MediaNoteTabItem[];
  activeTabId: number;
  onSelectTab: (itemId: number) => void;
  onCreateTab: (title?: string) => Promise<void>;
  onRenameTab: (itemId: number, title: string) => Promise<void>;
  onDeleteTab: (itemId: number) => Promise<void>;
  getCurrentTimeSec: () => number;
  currentTimeSec: number;
  canCaptureScreenshot?: boolean;
  onRequestScreenshot?: () => Promise<string | null>;
  hasTranscript?: boolean;
  onOpenTranscript?: () => void;
  isWideTwoCol?: boolean;
  onNoteMarkersChange?: (markerSeconds: number[]) => void;
}

export const MediaNoteEditor = forwardRef<MediaNoteEditorHandle, MediaNoteEditorProps>(
  function MediaNoteEditor(props, ref) {
    const {
      kind,
      stamp,
      noteItems,
      activeTabId,
      onSelectTab,
      onCreateTab,
      onRenameTab,
      onDeleteTab,
      getCurrentTimeSec,
      currentTimeSec,
      canCaptureScreenshot = false,
      onRequestScreenshot,
      hasTranscript = false,
      onOpenTranscript,
      isWideTwoCol = false,
      onNoteMarkersChange,
    } = props;

    const activeTab = useMemo(
      () => noteItems.find(item => item.id === activeTabId) ?? noteItems[0],
      [noteItems, activeTabId]
    );
    const contentId = activeTab?.contentId ?? 0;

    const editorRef = useRef<EditorRef | null>(null);
    const localDocumentRef = useRef<LocalContentDocument | undefined>(undefined);
    const [detail, setDetail] = useState<ContentDetailResponse | null>(null);
    const [capturing, setCapturing] = useState(false);
    const [creatingTab, setCreatingTab] = useState(false);
    const [managingTab, setManagingTab] = useState<MediaNoteTabItem | null>(null);
    const [renameDraft, setRenameDraft] = useState("");
    const keyboard = useKeyboardViewport();
    const kit = useMobileContentKit("edit");

    const {
      content,
      syncVersion,
      saving,
      handleEditorContentChange,
      flushNow,
      handleStateChange,
      acceptInitialized,
    } = useEditContent(contentId, {
      beforeSave: async () => {
        await localDocumentRef.current?.flush();
      },
      checkpoint: () => localDocumentRef.current?.checkpoint,
      saveMode: contentId > 0 ? "direct" : false,
      canWrite: () => contentId > 0,
      onLoaded: result => {
        setDetail(result);
      },
      onLoadError: () => {
        toast({ type: "error", text: mediaT("note.loadFailed") });
      },
      onSaved: saved => {
        setDetail(prev => ({
          ...(prev ?? saved),
          updateTime: saved.updateTime,
          count: saved.count,
          content: saved.content,
          librarySourceId: saved.librarySourceId,
          contracts: saved.contracts,
          revision: saved.revision,
          documentId: saved.documentId,
          stateHash: saved.stateHash,
          stateIntent: saved.stateIntent,
          documentTitle: saved.documentTitle,
        }));
      },
      onSaveError: () => {
        toast({ type: "error", text: mediaT("note.saveFailed") });
      },
    });

    useEffect(() => {
      setDetail(prev => (prev && prev.contentId === contentId ? prev : null));
    }, [contentId]);

    const onNoteMarkersChangeRef = useRef(onNoteMarkersChange);
    onNoteMarkersChangeRef.current = onNoteMarkersChange;

    useEffect(() => {
      onNoteMarkersChangeRef.current?.(extractNoteTimestampSeconds(content));
    }, [content]);

    const localDocument = useLocalContentDocument({
      contentId: contentId > 0 ? contentId : undefined,
      content,
      metadata: detail ?? undefined,
      version: syncVersion,
      onInitialized: acceptInitialized,
      onStateChange: handleStateChange,
      canWrite: () => contentId > 0,
      onChange: (value, contracts) => {
        handleEditorContentChange(value, contracts);
        onNoteMarkersChangeRef.current?.(extractNoteTimestampSeconds(value));
      },
    });
    localDocumentRef.current = localDocument;

    const switching = useRef(false);
    const flush = useCallback(async () => {
      if (switching.current) return false;
      switching.current = true;
      try {
        await localDocumentRef.current?.flush();
        if (await flushNow()) return true;
      } catch {
        // 正文会话保留原稿，允许再次提交。
      } finally {
        switching.current = false;
      }
      toast({ type: "error", text: mediaT("note.retry") });
      return false;
    }, [flushNow]);

    const getSlate = useCallback(
      () => editorRef.current?.getEditor() as SlateEditor | undefined,
      []
    );

    const handleCreateTab = useCallback(async () => {
      if (creatingTab || switching.current) return;
      setCreatingTab(true);
      try {
        if (!(await flush())) return;
        switching.current = true;
        await onCreateTab();
      } catch {
        toast({ type: "error", text: mediaT("save.failed") });
      } finally {
        switching.current = false;
        setCreatingTab(false);
      }
    }, [creatingTab, flush, onCreateTab]);

    useImperativeHandle(
      ref,
      () => ({
        insertTimestamp: (timeSec: number) => {
          const slate = getSlate();
          if (!slate || !stamp) return;
          insertMobileVideoTimestamp(slate, timeSec, stamp);
        },
        insertQuote: (text: string, timeSec: number) => {
          const slate = getSlate();
          if (!slate || !stamp) return;
          insertMobileTranscriptQuote(slate, text, timeSec, stamp);
        },
        insertScreenshot: (url: string, timeSec: number) => {
          const slate = getSlate();
          if (!slate || !stamp) return;
          insertMobileVideoScreenshot(slate, url, timeSec, stamp);
        },
        ready: () => Boolean(stamp && getSlate()),
        createTab: handleCreateTab,
        flush,
      }),
      [flush, getSlate, handleCreateTab, stamp]
    );

    useEffect(() => {
      if (kit && localDocument && stamp && getSlate()) props.onReady(contentId);
    }, [kit, localDocument, stamp, contentId, getSlate, props.onReady]);

    const handleSwitchTab = async (itemId: number) => {
      if (itemId === activeTab?.id) return;
      if (await flush()) onSelectTab(itemId);
    };

    const handleInsertCurrentTimestamp = () => {
      const slate = getSlate();
      if (!slate || !stamp) return;
      insertMobileVideoTimestamp(slate, getCurrentTimeSec(), stamp);
    };

    const handleCaptureScreenshot = async () => {
      if (!onRequestScreenshot || capturing) return;
      const slate = getSlate();
      if (!slate || !stamp) return;
      const time = getCurrentTimeSec();
      const session = localDocumentRef.current;
      setCapturing(true);
      try {
        const url = await onRequestScreenshot();
        if (url && session === localDocumentRef.current && slate === getSlate()) {
          insertMobileVideoScreenshot(slate, url, time, stamp);
        }
      } finally {
        setCapturing(false);
      }
    };

    const handleInsertHeading = () => {
      const slate = getSlate();
      if (!slate) return;
      insertMobileHeading(slate);
    };

    const dismissKeyboard = () => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    };

    const showTabStrip = noteItems.length > 1 || isWideTwoCol;

    return (
      <div className="bg-surface flex min-h-0 flex-1 flex-col">
        {showTabStrip && (
          <div className="border-line-1 flex shrink-0 items-center gap-1.5 overflow-x-auto border-b px-3 py-2">
            {noteItems.map(item => {
              const active = item.id === activeTab?.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    if (active) {
                      setManagingTab(item);
                      setRenameDraft(item.title);
                    } else {
                      void handleSwitchTab(item.id);
                    }
                  }}
                  className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[12px] font-semibold transition-colors ${
                    active
                      ? "bg-accent-soft text-accent-text"
                      : "text-ink-2 hover:bg-hover active:bg-press"
                  }`}
                >
                  <span className="max-w-[120px] truncate">
                    {item.title || mediaT("note.default")}
                  </span>
                  {active && <Pencil size={10} className="opacity-70" />}
                </button>
              );
            })}
            <button
              type="button"
              disabled={creatingTab}
              onClick={() => void handleCreateTab()}
              className="text-ink-2 hover:bg-hover active:bg-press inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-[12px] font-medium"
            >
              <Plus size={13} />
              <span>{mediaT("note.new")}</span>
            </button>
            {saving && (
              <span className="text-ink-3 ml-auto shrink-0 text-[11px]">
                {mediaT("meta.saving")}
              </span>
            )}
          </div>
        )}

        <div
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-3 pb-6"
          data-allow-touchmove="true"
        >
          {kit && localDocument ? (
            <Editor
              key={contentId}
              kit={kit}
              ref={editorRef}
              document={localDocument}
              className="mobile-card-editor-content min-h-[260px]"
              readonly={Boolean(localDocument.readonly)}
            />
          ) : (
            <EditorKitPending />
          )}
        </div>

        <div
          className="border-line-1 bg-surface flex shrink-0 items-center gap-1.5 overflow-x-auto border-t px-3 py-2"
          style={{
            paddingBottom: keyboard.isKeyboardVisible
              ? "8px"
              : "max(8px, var(--mobile-screen-safe-bottom))",
          }}
        >
          <button
            type="button"
            onMouseDown={e => e.preventDefault()}
            disabled={!stamp || !localDocument}
            onClick={handleInsertCurrentTimestamp}
            className="bg-accent-soft text-accent-text active:bg-press inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-3 text-[12.5px] font-semibold tabular-nums"
          >
            <Clock size={13} strokeWidth={2.2} />
            <span>
              {mediaT("stamp")} {formatTimestampSec(currentTimeSec)}
            </span>
          </button>

          {kind === "video" && canCaptureScreenshot && onRequestScreenshot && (
            <button
              type="button"
              disabled={capturing || !stamp || !localDocument}
              onMouseDown={e => e.preventDefault()}
              onClick={() => void handleCaptureScreenshot()}
              className="bg-hover text-ink-1 active:bg-press inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-3 text-[12.5px] font-medium disabled:opacity-50"
            >
              <Camera size={13} strokeWidth={2.1} />
              <span>{capturing ? mediaT("capture.busy") : mediaT("capture")}</span>
            </button>
          )}

          {hasTranscript && !isWideTwoCol && onOpenTranscript && (
            <button
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={onOpenTranscript}
              className="bg-hover text-ink-1 active:bg-press inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-2.5 text-[12.5px] font-medium"
            >
              <Quote size={12} strokeWidth={2.2} />
              <span>{mediaT("quote.action")}</span>
            </button>
          )}

          <button
            type="button"
            onMouseDown={e => e.preventDefault()}
            onClick={handleInsertHeading}
            className="bg-hover text-ink-2 active:bg-press grid h-8 w-8 shrink-0 place-items-center rounded-full"
            aria-label={mediaT("heading")}
          >
            <Heading2 size={15} />
          </button>

          <button
            type="button"
            onMouseDown={e => e.preventDefault()}
            onClick={() => {
              const slate = getSlate();
              if (slate) toggleMobileBold(slate);
            }}
            className="bg-hover text-ink-2 active:bg-press grid h-8 w-8 shrink-0 place-items-center rounded-full"
            aria-label={mediaT("bold")}
          >
            <Bold size={14} strokeWidth={2.4} />
          </button>

          <button
            type="button"
            onMouseDown={e => e.preventDefault()}
            onClick={() => {
              const slate = getSlate();
              if (slate) insertMobileWikiLinkTrigger(slate);
            }}
            className="bg-hover text-ink-2 active:bg-press grid h-8 min-w-8 shrink-0 place-items-center rounded-full px-2 font-mono text-[12px] font-bold"
            aria-label={mediaT("link")}
          >
            [[
          </button>

          {keyboard.isKeyboardVisible && (
            <button
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={dismissKeyboard}
              className="text-ink-2 active:bg-press ml-auto grid h-8 w-8 shrink-0 place-items-center rounded-full"
              aria-label={mediaT("keyboard")}
            >
              <Keyboard size={16} />
            </button>
          )}
        </div>

        <BottomSheet
          open={managingTab !== null}
          title={mediaT("tab")}
          onClose={() => setManagingTab(null)}
        >
          {managingTab && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-ink-2 block text-[12px] font-medium">
                  {mediaT("tab.name")}
                </label>
                <input
                  type="text"
                  value={renameDraft}
                  onChange={e => setRenameDraft(e.target.value)}
                  className="bg-page border-line-1 text-ink-1 w-full rounded-xl border px-3 py-2.5 text-[14px] outline-none"
                  placeholder={mediaT("tab.placeholder")}
                />
              </div>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    const next = renameDraft.trim();
                    if (!next) return;
                    const targetId = managingTab.id;
                    setManagingTab(null);
                    void onRenameTab(targetId, next).catch(() =>
                      toast({ type: "error", text: mediaT("save.failed") })
                    );
                  }}
                  className="bg-accent text-ink-inverse flex-1 rounded-xl py-2.5 text-[14px] font-semibold"
                >
                  {mediaT("tab.save")}
                </button>
                {noteItems.length > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetId = managingTab.id;
                      setManagingTab(null);
                      void flush().then(async ok => {
                        if (!ok) return;
                        switching.current = true;
                        try {
                          await onDeleteTab(targetId);
                        } catch {
                          toast({ type: "error", text: mediaT("delete.failed") });
                        } finally {
                          switching.current = false;
                        }
                      });
                    }}
                    className="bg-tag-5-soft text-tag-5 inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-[14px] font-semibold"
                  >
                    <Trash2 size={15} />
                    <span>{mediaT("delete")}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </BottomSheet>
      </div>
    );
  }
);
