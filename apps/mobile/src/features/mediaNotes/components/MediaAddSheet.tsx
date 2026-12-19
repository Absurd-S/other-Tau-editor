import { mediaT } from "../i18n";
import {
  captureContentWriteContext,
  assertContentWriteContext,
} from "../../../services/content-write-context";
import { ErrorBoundary } from "@tau/ui";
import { useSyncExternalStore, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AudioLines,
  ChevronRight,
  FileAudio,
  FileVideo,
  Globe,
  Mic,
  Puzzle,
  Upload,
  X,
} from "lucide-react";
import type {
  AudioPickerSelection,
  AudioProviderDefinition,
  JsonValue,
  VideoPickerSelection,
  VideoProviderDefinition,
} from "@tau/plugins";
import { useAppContext } from "../../../app/AppContext";
import { useMobilePlugins } from "../../../app/plugins/context";
import {
  readMobileMediaPluginConfig,
  validateMediaSelection,
  saveMobileMediaPluginConfig,
  type MobileMediaProviderRegistration,
} from "../../../app/plugins/media-providers";
import type { MediaNoteDetailResponse, MediaNoteKind } from "../../../services/mediaNotes";
import * as tauri from "../../../services/tauri";
import { buildMobilePluginAudioMeta, buildMobilePluginVideoMeta } from "../model";
import { useMediaNoteMutations } from "../queries";
import { useWindowClass } from "../../../router/windowClass";
import { Z_INDEX } from "../../../router/zIndex";
import { useSheetBackDismiss } from "../../../router/useSheetBackDismiss";
import BottomSheet from "../../../components/BottomSheet";
import { toast } from "../../../components/toast";

type ActivePluginPicker =
  | {
      kind: "video";
      reg: MobileMediaProviderRegistration<VideoProviderDefinition>;
    }
  | {
      kind: "audio";
      reg: MobileMediaProviderRegistration<AudioProviderDefinition>;
    };

interface MediaAddSheetProps {
  open: boolean;
  onClose: () => void;
  onCreated: (detail: MediaNoteDetailResponse, options?: { startRecording?: boolean }) => void;
  onOpenPluginSettings: (pluginId: string) => void;
}

const AUDIO_EXT_RE = /\.(mp3|m4a|wav|ogg|flac|aac|opus|wma)$/i;

function probeFileDurationMs(file: File, kind: MediaNoteKind): Promise<number | null> {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const el = document.createElement(kind === "video" ? "video" : "audio");
    el.preload = "metadata";
    const done = (val: number | null) => {
      URL.revokeObjectURL(url);
      resolve(val);
    };
    const timer = window.setTimeout(() => done(null), 4000);
    el.onloadedmetadata = () => {
      window.clearTimeout(timer);
      const sec = el.duration;
      done(Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : null);
    };
    el.onerror = () => {
      window.clearTimeout(timer);
      done(null);
    };
    el.src = url;
  });
}

function stripFileExt(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(0, idx) : name;
}

export function MediaAddSheet(props: MediaAddSheetProps) {
  const { open, onClose, onCreated, onOpenPluginSettings } = props;
  const app = useAppContext();
  const runtime = useMobilePlugins();
  const mutations = useMediaNoteMutations();
  const windowClass = useWindowClass();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [busyText, setBusyText] = useState<string | null>(null);
  const [remoteMode, setRemoteMode] = useState(false);
  const [remoteUrl, setRemoteUrl] = useState("");
  const [remoteTitle, setRemoteTitle] = useState("");
  const [remoteKind, setRemoteKind] = useState<MediaNoteKind>("video");

  const [activePicker, setActivePicker] = useState<ActivePluginPicker | null>(null);
  const [pickerConfig, setPickerConfig] = useState<JsonValue>({});
  const [pickerLocked, setPickerLocked] = useState(false);

  const videoProviders = useSyncExternalStore(
    cb => runtime?.video.onChange(cb) ?? (() => {}),
    () => runtime?.video.listRegistrations()
  );
  const audioProviders = useSyncExternalStore(
    cb => runtime?.audio.onChange(cb) ?? (() => {}),
    () => runtime?.audio.listRegistrations()
  );
  const pickerRef = useRef(activePicker);
  pickerRef.current = activePicker;
  useEffect(() => {
    if (
      activePicker &&
      runtime?.[activePicker.kind].getRegistration(activePicker.reg.pluginId) !== activePicker.reg
    )
      setActivePicker(null);
  }, [activePicker, runtime, videoProviders, audioProviders]);
  const assertPicker = (picker: ActivePluginPicker | null) => {
    if (
      !picker ||
      pickerRef.current !== picker ||
      runtime?.[picker.kind].getRegistration(picker.reg.pluginId) !== picker.reg
    )
      throw new Error("MEDIA_PROVIDER_GONE");
  };

  useSheetBackDismiss(Boolean(activePicker) && !pickerLocked, () => setActivePicker(null));

  const handleQuickRecord = async () => {
    if (busyText) return;
    setBusyText(mediaT("record.preparing"));
    try {
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const title = mediaT("record.name", {
        value: `${now.getMonth() + 1}-${now.getDate()} ${pad(now.getHours())}:${pad(
          now.getMinutes()
        )}`,
      });
      const created = await mutations.create.mutateAsync({
        kind: "audio",
        title,
        metaInfo: { type: "recording", resourcePath: "" },
      });
      onClose();
      onCreated(created, { startRecording: true });
    } catch {
      toast({ type: "error", text: mediaT("record.createFailed") });
    } finally {
      setBusyText(null);
    }
  };

  const handleImportFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || busyText) return;
    const files = Array.from(fileList);
    setBusyText(mediaT("import.files", { value: files.length }));
    try {
      const context = await captureContentWriteContext();
      let firstCreated: MediaNoteDetailResponse | null = null;
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const isAudio =
          file.type.startsWith("audio/") ||
          (!file.type.startsWith("video/") && AUDIO_EXT_RE.test(file.name));
        const kind: MediaNoteKind = isAudio ? "audio" : "video";
        setBusyText(mediaT("import.file", { value: i + 1, total: files.length, name: file.name }));
        const [uploadedPath, durationMs] = await Promise.all([
          tauri.importMediaOriginal(file, context),
          probeFileDurationMs(file, kind),
        ]);
        assertContentWriteContext(context);
        const created = await mutations.create.mutateAsync({
          kind,
          context,
          title: stripFileExt(file.name) || file.name,
          durationMs,
          metaInfo: {
            type: "local",
            filePath: uploadedPath,
            fileName: file.name,
          },
        });
        if (!firstCreated) firstCreated = created;
      }
      if (firstCreated) {
        toast({
          type: "success",
          text:
            files.length > 1
              ? mediaT("import.count", { value: files.length })
              : mediaT("import.success"),
        });
        onClose();
        if (files.length === 1) {
          onCreated(firstCreated);
        }
      }
    } catch (error) {
      console.error("[mobile-media-add] import local file failed", error);
      toast({ type: "error", text: mediaT("import.failed") });
    } finally {
      setBusyText(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleCreateRemote = async () => {
    const url = remoteUrl.trim();
    if (!/^https?:\/\//i.test(url)) {
      toast({ type: "warning", text: mediaT("url.invalid") });
      return;
    }
    setBusyText(mediaT("adding"));
    try {
      const title =
        remoteTitle.trim() ||
        decodeURIComponent(url.split("/").pop()?.split("?")[0] || "") ||
        (remoteKind === "video" ? mediaT("online.video") : mediaT("online.audio"));
      const created = await mutations.create.mutateAsync({
        kind: remoteKind,
        title,
        metaInfo: {
          type: "remote",
          url,
        },
      });
      setRemoteMode(false);
      setRemoteUrl("");
      setRemoteTitle("");
      onClose();
      onCreated(created);
    } catch {
      toast({ type: "error", text: mediaT("url.failed") });
    } finally {
      setBusyText(null);
    }
  };

  const openPluginPicker = (picker: ActivePluginPicker) => {
    setPickerConfig(structuredClone(readMobileMediaPluginConfig(picker.reg.pluginId, picker.kind)));
    setPickerLocked(false);
    setActivePicker(picker);
    onClose();
  };

  const handleVideoPluginConfirm = async (
    reg: MobileMediaProviderRegistration<VideoProviderDefinition>,
    selection: VideoPickerSelection
  ) => {
    assertPicker(activePicker);
    selection = validateMediaSelection(selection);
    const context = await captureContentWriteContext();
    let firstCreated: MediaNoteDetailResponse | null = null;
    for (const item of selection.items) {
      assertPicker(activePicker);
      assertContentWriteContext(context);
      const meta = buildMobilePluginVideoMeta(reg.pluginId, item.ref, item.title, item.cover);
      if (item.url && !meta.url) meta.url = item.url;
      meta.providerName = reg.definition.name;
      const created = await mutations.create.mutateAsync({
        kind: "video",
        context,
        checkActive: () => assertPicker(activePicker),
        title: item.title || reg.definition.name,
        coverPath: item.cover,
        metaInfo: meta,
      });
      assertPicker(activePicker);
      if (!firstCreated) firstCreated = created;
    }
    setActivePicker(null);
    toast({
      type: "success",
      text:
        selection.items.length > 1
          ? mediaT("video.count", { value: selection.items.length })
          : mediaT("added.video"),
    });
    if (selection.items.length === 1 && firstCreated) {
      onCreated(firstCreated);
    }
  };

  const handleAudioPluginConfirm = async (
    reg: MobileMediaProviderRegistration<AudioProviderDefinition>,
    selection: AudioPickerSelection
  ) => {
    assertPicker(activePicker);
    selection = validateMediaSelection(selection);
    const context = await captureContentWriteContext();
    let firstCreated: MediaNoteDetailResponse | null = null;
    for (const item of selection.items) {
      assertPicker(activePicker);
      assertContentWriteContext(context);
      const meta = buildMobilePluginAudioMeta(reg.pluginId, item.ref, item.title, item.cover);
      if (item.url && !meta.url) meta.url = item.url;
      meta.providerName = reg.definition.name;
      const created = await mutations.create.mutateAsync({
        kind: "audio",
        context,
        checkActive: () => assertPicker(activePicker),
        title: item.title || reg.definition.name,
        author: item.author,
        coverPath: item.cover,
        metaInfo: meta,
      });
      assertPicker(activePicker);
      if (!firstCreated) firstCreated = created;
    }
    setActivePicker(null);
    toast({
      type: "success",
      text:
        selection.items.length > 1
          ? mediaT("audio.count", { value: selection.items.length })
          : mediaT("added.audio"),
    });
    if (selection.items.length === 1 && firstCreated) {
      onCreated(firstCreated);
    }
  };

  const renderPluginPickerOverlay = () => {
    if (!activePicker || typeof document === "undefined") return null;
    const isLarge = activePicker.reg.definition.pickerSize === "lg";
    const isCompact = windowClass === "compact";

    const panelClass = isCompact
      ? isLarge
        ? "bg-surface rounded-t-sheet absolute inset-x-0 bottom-0 flex h-[92dvh] flex-col shadow-float"
        : "bg-surface rounded-t-sheet absolute inset-x-0 bottom-0 flex max-h-[82dvh] flex-col shadow-float"
      : isLarge
        ? "bg-surface rounded-3xl absolute top-1/2 left-1/2 flex h-[min(82dvh,680px)] w-[min(90vw,660px)] -translate-x-1/2 -translate-y-1/2 flex-col shadow-float"
        : "bg-surface rounded-3xl absolute top-1/2 left-1/2 flex max-h-[80dvh] w-[min(90vw,500px)] -translate-x-1/2 -translate-y-1/2 flex-col shadow-float";

    const saveConfig = async (next: JsonValue) => {
      assertPicker(activePicker);
      await saveMobileMediaPluginConfig(
        activePicker.reg.pluginId,
        next,
        activePicker.kind,
        app.syncSettings.updateSetting
      );
      assertPicker(activePicker);
      setPickerConfig(next);
    };

    const closePicker = () => {
      if (pickerLocked) return;
      setActivePicker(null);
    };

    return createPortal(
      <div className="fixed inset-0" style={{ zIndex: Z_INDEX.POPOVER + 2 }}>
        <div className="bg-overlay absolute inset-0" onClick={closePicker} />
        <div
          className={panelClass}
          style={isCompact ? { paddingBottom: "var(--mobile-overlay-bottom)" } : undefined}
        >
          <div className="border-line-1 flex shrink-0 items-center justify-between border-b px-4 py-3">
            <div className="text-ink-1 flex items-center gap-2 text-[15px] font-bold">
              {activePicker.kind === "video" ? (
                <FileVideo size={17} className="text-accent" />
              ) : (
                <FileAudio size={17} className="text-tag-2" />
              )}
              <span>{activePicker.reg.definition.name}</span>
            </div>
            <button
              type="button"
              disabled={pickerLocked}
              onClick={closePicker}
              className="text-ink-2 active:bg-press grid h-8 w-8 place-items-center rounded-full disabled:opacity-40"
              aria-label={mediaT("close")}
            >
              <X size={18} />
            </button>
          </div>

          <div
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4"
            data-allow-touchmove="true"
          >
            <ErrorBoundary key={activePicker.reg.pluginId}>
              {activePicker.kind === "video" ? (
                <activePicker.reg.definition.picker
                  context={activePicker.reg.context}
                  config={pickerConfig}
                  saveConfig={saveConfig}
                  openSettings={() => {
                    setActivePicker(null);
                    onOpenPluginSettings(activePicker.reg.pluginId);
                  }}
                  multiple
                  embedded={false}
                  setLocked={setPickerLocked}
                  onConfirm={selection => handleVideoPluginConfirm(activePicker.reg, selection)}
                  onCancel={closePicker}
                />
              ) : (
                <activePicker.reg.definition.picker
                  context={activePicker.reg.context}
                  config={pickerConfig}
                  saveConfig={saveConfig}
                  openSettings={() => {
                    setActivePicker(null);
                    onOpenPluginSettings(activePicker.reg.pluginId);
                  }}
                  multiple
                  embedded={false}
                  setLocked={setPickerLocked}
                  onConfirm={selection => handleAudioPluginConfirm(activePicker.reg, selection)}
                  onCancel={closePicker}
                />
              )}
            </ErrorBoundary>
          </div>
        </div>
      </div>,
      document.body
    );
  };

  return (
    <>
      <BottomSheet
        open={open}
        title={remoteMode ? mediaT("url.add") : mediaT("add.media")}
        onClose={() => {
          setRemoteMode(false);
          onClose();
        }}
        dismissible={!busyText}
      >
        {busyText ? (
          <div className="text-ink-2 py-8 text-center text-[14px] font-medium">{busyText}</div>
        ) : remoteMode ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setRemoteKind("video")}
                className={`rounded-xl py-2 text-[13px] font-semibold ${
                  remoteKind === "video" ? "bg-accent-soft text-accent-text" : "bg-hover text-ink-2"
                }`}
              >
                {mediaT("url.video")}
              </button>
              <button
                type="button"
                onClick={() => setRemoteKind("audio")}
                className={`rounded-xl py-2 text-[13px] font-semibold ${
                  remoteKind === "audio" ? "bg-accent-soft text-accent-text" : "bg-hover text-ink-2"
                }`}
              >
                {mediaT("url.audio")}
              </button>
            </div>
            <div className="space-y-1">
              <label className="text-ink-2 block text-[12px]">{mediaT("url.direct")}</label>
              <input
                type="url"
                value={remoteUrl}
                onChange={e => {
                  const val = e.target.value;
                  setRemoteUrl(val);
                  if (AUDIO_EXT_RE.test(val)) setRemoteKind("audio");
                }}
                placeholder="https://..."
                className="border-line-1 bg-hover text-ink-1 w-full rounded-xl border px-3 py-2.5 text-[14px] outline-none"
              />
            </div>
            <div className="space-y-1">
              <label className="text-ink-2 block text-[12px]">{mediaT("title.optional")}</label>
              <input
                type="text"
                value={remoteTitle}
                onChange={e => setRemoteTitle(e.target.value)}
                placeholder={mediaT("file.auto")}
                className="border-line-1 bg-hover text-ink-1 w-full rounded-xl border px-3 py-2.5 text-[14px] outline-none"
              />
            </div>
            <div className="flex gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setRemoteMode(false)}
                className="bg-hover text-ink-2 rounded-xl px-4 py-2.5 text-[14px] font-semibold"
              >
                {mediaT("back")}
              </button>
              <button
                type="button"
                onClick={() => void handleCreateRemote()}
                className="bg-accent text-ink-inverse flex-1 rounded-xl py-2.5 text-[14px] font-semibold"
              >
                {mediaT("add")}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2">
              <button
                type="button"
                onClick={() => void handleQuickRecord()}
                className="bg-hover active:bg-press flex w-full items-center gap-3 rounded-2xl px-3.5 py-3 text-left transition-colors"
              >
                <span className="bg-tag-5-soft text-tag-5 grid h-10 w-10 shrink-0 place-items-center rounded-xl">
                  <Mic size={19} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-ink-1 text-[14.5px] font-bold">{mediaT("record.now")}</div>
                  <div className="text-ink-3 text-[12px]">{mediaT("record.hint")}</div>
                </div>
                <ChevronRight size={17} className="text-ink-3 shrink-0" />
              </button>

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="bg-hover active:bg-press flex w-full items-center gap-3 rounded-2xl px-3.5 py-3 text-left transition-colors"
              >
                <span className="bg-accent-soft text-accent-text grid h-10 w-10 shrink-0 place-items-center rounded-xl">
                  <Upload size={19} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-ink-1 text-[14.5px] font-bold">{mediaT("import.local")}</div>
                  <div className="text-ink-3 text-[12px]">{mediaT("import.hint")}</div>
                </div>
                <ChevronRight size={17} className="text-ink-3 shrink-0" />
              </button>

              <button
                type="button"
                onClick={() => setRemoteMode(true)}
                className="bg-hover active:bg-press flex w-full items-center gap-3 rounded-2xl px-3.5 py-3 text-left transition-colors"
              >
                <span className="bg-tag-3-soft text-tag-3 grid h-10 w-10 shrink-0 place-items-center rounded-xl">
                  <Globe size={19} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-ink-1 text-[14.5px] font-bold">{mediaT("url.remote")}</div>
                  <div className="text-ink-3 text-[12px]">{mediaT("url.hint")}</div>
                </div>
                <ChevronRight size={17} className="text-ink-3 shrink-0" />
              </button>
            </div>

            {((videoProviders ?? []).length > 0 || (audioProviders ?? []).length > 0) && (
              <div className="space-y-2">
                <div className="text-ink-3 px-1 text-[12px] font-semibold">{mediaT("plugins")}</div>
                <div className="space-y-2">
                  {(videoProviders ?? []).map(reg => (
                    <button
                      key={`video:${reg.pluginId}`}
                      type="button"
                      onClick={() => openPluginPicker({ kind: "video", reg })}
                      className="bg-hover active:bg-press flex w-full items-center gap-3 rounded-2xl px-3.5 py-3 text-left transition-colors"
                    >
                      <span className="bg-info-soft text-info grid h-10 w-10 shrink-0 place-items-center rounded-xl">
                        <Puzzle size={18} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-ink-1 text-[14.5px] font-bold">
                          {reg.definition.name}
                        </div>
                        <div className="text-ink-3 text-[12px]">{mediaT("plugins.video")}</div>
                      </div>
                      <ChevronRight size={17} className="text-ink-3 shrink-0" />
                    </button>
                  ))}
                  {(audioProviders ?? []).map(reg => (
                    <button
                      key={`audio:${reg.pluginId}`}
                      type="button"
                      onClick={() => openPluginPicker({ kind: "audio", reg })}
                      className="bg-hover active:bg-press flex w-full items-center gap-3 rounded-2xl px-3.5 py-3 text-left transition-colors"
                    >
                      <span className="bg-tag-2-soft text-tag-2 grid h-10 w-10 shrink-0 place-items-center rounded-xl">
                        <AudioLines size={18} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-ink-1 text-[14.5px] font-bold">
                          {reg.definition.name}
                        </div>
                        <div className="text-ink-3 text-[12px]">{mediaT("plugins.audio")}</div>
                      </div>
                      <ChevronRight size={17} className="text-ink-3 shrink-0" />
                    </button>
                  ))}
                </div>
              </div>
            )}

            <input
              ref={fileInputRef}
              type="file"
              accept="video/*,audio/*,.mp4,.mov,.m4v,.webm,.mp3,.m4a,.wav,.ogg,.flac"
              multiple
              className="hidden"
              onChange={e => void handleImportFiles(e.target.files)}
            />
          </div>
        )}
      </BottomSheet>

      {renderPluginPickerOverlay()}
    </>
  );
}
