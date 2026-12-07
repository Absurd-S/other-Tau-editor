import type { MobilePluginRuntime } from "@/app/plugins/runtime";
import type { Navigator } from "@/router/navigatorTypes";
import {
  applyPendingMobilePlugins,
  installMobilePlugin,
  readMobilePlugins,
  setMobilePluginEnabled,
  verifyMobilePlugin,
  type PluginInstallSource,
} from "@/services/plugins";
import {
  createQuickCard,
  getCardDetail,
  getCardsOverview,
  getContentDetail,
  resolveLibraryResource,
} from "@/services/tauri";
import { mobileMarkdown } from "@/services/editorMarkdown";
import { captureContentWriteContext } from "@/services/content-write-context";
import { readMobileReplicaControl } from "@/services/replica-control";
import { describeMobileReplicaLibrary } from "@/services/replica-registration";
import { getIdentifier } from "@tauri-apps/api/app";
import { pendingRecordings, recordingDocumentKey } from "@/services/recording";
import { fetchValidationControl } from "./control";

declare const __TAU_REPLICA_APPLICATION_URL__: string;
declare const __TAU_REPLICA_APPLICATION_RECORDING__: boolean;
declare const __TAU_REPLICA_APPLICATION_CAPTURE__: boolean;
declare const __TAU_REPLICA_APPLICATION_MEDIA__: boolean;
declare const __TAU_REPLICA_APPLICATION_CAPACITY__: boolean;
declare const __TAU_REPLICA_APPLICATION_PLUGIN_SDK__: boolean;
const phaseKey = "tau-replica-application-phase";
const marker = "普通移动应用自动同步正文";
const peerMarker = "普通移动应用配对回传正文与搜索更新";
const pause = () => new Promise(resolve => setTimeout(resolve, 100));
async function until<T>(read: () => T | undefined | false | Promise<T | undefined | false>) {
  for (let count = 0; count < 900; count++) {
    const value = await read();
    if (value) return value;
    await pause();
  }
  throw new Error(`普通应用验收等待超时：${document.body.innerText.slice(-1800)}`);
}
function visible(element: HTMLElement) {
  return element.getClientRects().length > 0;
}
async function click(label: string) {
  (
    await until(() =>
      [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        element => visible(element) && !element.disabled && element.textContent?.trim() === label
      )
    )
  ).click();
}
function fill(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype =
    element instanceof HTMLInputElement
      ? HTMLInputElement.prototype
      : HTMLTextAreaElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (!setter) throw new Error("输入框不支持原生赋值");
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

async function validateNativeMedia(
  cardId: number,
  report: (status: string, extra?: object) => Promise<unknown>
) {
  const { Editor: SlateEditor, Transforms } = await import("slate");
  const { ELEMENT_TO_NODE } = await import("slate-dom");
  const { IResourceService } = await import("@tau/shared/host-services");
  const { openLocalMediaPicker } = await import("@tau/editor/extensions/media");
  const { ReactEditor } = await import("slate-react");
  const { captureInsertionSubmission } = await import("@tau/editor/api");
  const { readResourceBytes } = await import("@/services/tauri");
  const sha = async (bytes: ArrayBuffer) =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map(value => value.toString(16).padStart(2, "0"))
      .join("");
  type Material = {
    kind: "image" | "video" | "file";
    name: string;
    mime: string;
    bytes: number;
    sha256: string;
    reference?: string;
    selectedBytes?: number;
    selectedSha256?: string;
  };
  const control = (offline?: boolean) =>
    fetch(
      `${__TAU_REPLICA_APPLICATION_URL__}/validation/transport`,
      offline === undefined ? undefined : { method: "POST", body: JSON.stringify({ offline }) }
    ).then(response => {
      if (!response.ok) throw new Error("验收服务控制失败");
      return response.json() as Promise<{ offline: boolean }>;
    });
  await click("编辑");
  const currentEditor = () => {
    const element = [...document.querySelectorAll<HTMLElement>("[data-slate-editor]")].find(
      visible
    );
    const node = element && ELEMENT_TO_NODE.get(element);
    return SlateEditor.isEditor(node) && !ReactEditor.isReadOnly(node) ? node : false;
  };
  let editor = await until(currentEditor);
  const key = "tau-replica-native-multimedia";
  let materials: Material[];
  const saved = localStorage.getItem(key);
  if (saved) materials = JSON.parse(saved) as Material[];
  else {
    const response = await fetch(`${__TAU_REPLICA_APPLICATION_URL__}/fixtures/manifest`);
    if (!response.ok) throw new Error("多媒体验收清单读取失败");
    materials = (await response.json()) as Material[];
    const files: File[] = [];
    for (const material of materials) {
      const fetched = await fetch(
        `${__TAU_REPLICA_APPLICATION_URL__}/fixtures/${encodeURIComponent(material.name)}`
      );
      if (!fetched.ok) throw new Error("验收原件读取失败");
      const bytes = await fetched.arrayBuffer();
      if (bytes.byteLength !== material.bytes || (await sha(bytes)) !== material.sha256)
        throw new Error("验收原件摘要不符");
      files.push(new File([bytes], material.name, { type: material.mime }));
    }
    await control(true);
    await report("media-provider-offline");
    for (const [index, material] of materials.entries()) {
      const previous = localStorage.getItem(`${key}:${material.name}`);
      if (previous) Object.assign(material, JSON.parse(previous));
      if (material.reference) {
        if (!JSON.stringify((await getCardDetail(cardId)).content).includes(material.reference))
          throw new Error("重试的原附件不在原正文中，保留材料等待核对");
      } else {
        editor = await until(currentEditor);
        Transforms.insertNodes(
          editor,
          { type: "paragraph", children: [{ type: "formatted", text: "" }] },
          { at: [editor.children.length], select: true }
        );
        await report("media-target", { kind: material.kind });
        editor = await until(currentEditor);
        Transforms.select(editor, SlateEditor.end(editor, []));
        const target = captureInsertionSubmission(editor);
        const reason = target.check();
        target.dispose();
        if (reason) throw new Error(`真实媒体插入目标不可用：${reason}`);
        if (material.kind === "file") {
          const reference = await editor.getService(IResourceService).upload(files[index]);
          Transforms.insertNodes(
            editor,
            [
              {
                type: "file-attachment",
                filePath: reference,
                fileName: material.name,
                fileType: material.mime,
                size: material.bytes,
                children: [{ type: "formatted", text: "" }],
              },
              { type: "paragraph", children: [{ type: "formatted", text: "" }] },
            ] as Parameters<typeof Transforms.insertNodes>[1],
            { at: [editor.children.length] }
          );
        } else {
          // 仅提供系统文件选择边界；上传、插入、正文保存与原生捕获使用实际生产实现。
          let upload: Promise<unknown> | undefined;
          const clickInput = HTMLInputElement.prototype.click;
          HTMLInputElement.prototype.click = function () {
            if (this.type !== "file") return clickInput.call(this);
            const selected = new DataTransfer();
            selected.items.add(files[index]);
            this.files = selected.files;
            upload = Promise.resolve(
              this.onchange?.call(this, new Event("change", { bubbles: true }))
            );
          };
          try {
            openLocalMediaPicker(editor, material.kind);
          } finally {
            HTMLInputElement.prototype.click = clickInput;
          }
          if (!upload) throw new Error("实际文件选择回调未执行");
          await upload;
        }
        const reference = await until(async () => {
          const content = (await getCardDetail(cardId)).content as Array<Record<string, unknown>>;
          const node = content.find(
            n => n.type === (material.kind === "file" ? "file-attachment" : material.kind)
          );
          const value =
            node?.[
              material.kind === "image" ? "url" : material.kind === "file" ? "filePath" : "src"
            ];
          return typeof value === "string" && value.startsWith("tau-resource:") ? value : false;
        });
        material.reference = reference;
      }
      const reference = material.reference;
      if (!reference) throw new Error("实际媒体缺少持久引用");
      if (material.kind === "image") {
        const original = Uint8Array.from(
          atob(await readResourceBytes(await resolveLibraryResource(reference))),
          value => value.charCodeAt(0)
        );
        const digest = await sha(original.buffer);
        if (digest !== material.sha256) {
          const { getMobileSettingByPath } = await import("@/services/mobileSettingsBridge");
          if (
            !getMobileSettingByPath<boolean>("imageBed.enableCompression") ||
            String.fromCharCode(...original.subarray(0, 4)) !== "RIFF" ||
            String.fromCharCode(...original.subarray(8, 12)) !== "WEBP"
          )
            throw new Error("图片在未启用压缩或未知转换中改变了原件");
          material.selectedBytes = material.bytes;
          material.selectedSha256 = material.sha256;
          material.bytes = original.length;
          material.sha256 = digest;
          material.mime = "image/webp";
        }
      }
      localStorage.setItem(`${key}:${material.name}`, JSON.stringify(material));
      await report("media-inserted", { material });
    }
    localStorage.setItem(key, JSON.stringify(materials));
    await report("media-offline-saved", { materials });
  }
  await until(async () => !(await control()).offline);
  const image = await until(() =>
    [...document.querySelectorAll<HTMLImageElement>("[data-slate-editor] img")].find(
      x =>
        x.complete &&
        x.naturalWidth > 0 &&
        x.naturalHeight > 0 &&
        Math.abs(x.naturalWidth / x.naturalHeight - 16 / 9) < 0.01
    )
  );
  const video = await until(() =>
    [...document.querySelectorAll<HTMLVideoElement>("[data-slate-editor] video")].find(
      x => x.readyState >= 1 && x.videoWidth === 640 && x.videoHeight === 360 && x.duration > 1
    )
  );
  video.muted = true;
  await video.play();
  await until(() => video.currentTime > 0.1);
  video.pause();
  const current = (await getCardDetail(cardId)).content;
  if (!JSON.stringify(current).includes(materials.find(x => x.kind === "file")!.name))
    throw new Error("普通附件未保存在正文");
  const decoded = [];
  for (const material of materials) {
    const local = await resolveLibraryResource(material.reference!);
    const base64 = await readResourceBytes(local);
    const bytes = Uint8Array.from(atob(base64), x => x.charCodeAt(0));
    if (bytes.length !== material.bytes || (await sha(bytes.buffer)) !== material.sha256)
      throw new Error("原生资源回读原字节不符");
    if (material.kind !== "file") {
      const element = material.kind === "image" ? image : video;
      const actual = await fetch(element.currentSrc);
      if (!actual.ok) throw new Error("播放器字节回读失败");
      const original = await actual.arrayBuffer();
      if ((await sha(original)) !== material.sha256) throw new Error("显示或播放未使用对应原件");
      decoded.push({
        kind: material.kind,
        bytes: original.byteLength,
        mime: actual.headers.get("content-type"),
      });
    }
  }
  await report("media-passed", {
    materials,
    decoded,
    videoSeconds: video.duration,
    playedThroughSeconds: video.currentTime,
    filePickerBoundarySupplied: true,
  });
}

async function validateNativeInputs(
  cardId: number,
  report: (status: string, extra?: object) => Promise<unknown>
) {
  const { getRecordingState, finishEditorRecording } =
    await import("@/features/cards/recording/recordingSession");
  const press = async (selector: string) =>
    (
      await until(() => [...document.querySelectorAll<HTMLButtonElement>(selector)].find(visible))
    ).click();
  let hidden = false;
  const visibility = () => {
    if (document.visibilityState === "hidden") hidden = true;
  };
  document.addEventListener("visibilitychange", visibility);
  try {
    await click("编辑");
    const before = await getCardDetail(cardId);
    const recordingKey = "tau-replica-native-capture";
    if (!localStorage.getItem(recordingKey)) {
      const documentKey = recordingDocumentKey(await getContentDetail(before.contentId));
      if (!documentKey || (await pendingRecordings(documentKey)).length)
        throw new Error("真实录音前存在未确认材料，保留原件等待原找回流程");
      await press('button[aria-label="插入"]');
      await press('button[data-insert-kind="record"]');
      await until(() => getRecordingState()?.phase === "recording");
      hidden = false;
      await report("native-recording-live", { recordingId: getRecordingState()?.id });
      await until(
        () =>
          hidden &&
          document.visibilityState === "visible" &&
          (getRecordingState()?.elapsedMs ?? 0) >= 5000
      );
      await finishEditorRecording();
      const saved = await getCardDetail(cardId);
      const prior = new Set(before.content.filter(n => n.type === "audio").map(n => n.src));
      const added = saved.content.find(n => n.type === "audio" && !prior.has(n.src));
      if (added?.type !== "audio" || !added.src.startsWith("tau-resource:"))
        throw new Error("真实麦克风录音没有经普通正文保存为托管资源");
      localStorage.setItem(recordingKey, added.src);
    }
    const expectedAudio = (await getCardDetail(cardId)).content.filter(
      n => n.type === "audio"
    ).length;
    const audio = await until(() => {
      const elements = [...document.querySelectorAll<HTMLAudioElement>("audio")];
      return elements.length >= expectedAudio && elements.every(a => a.readyState >= 1)
        ? elements
        : false;
    });
    const playback: Array<{ sha256: string; bytes: number; seconds: number; mime: string | null }> =
      [];
    for (const element of audio) {
      const response = await fetch(element.currentSrc);
      if (!response.ok) throw new Error("真实WebView无法回读录音播放字节");
      const bytes = await response.arrayBuffer();
      const size = bytes.byteLength;
      const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
        .map(value => value.toString(16).padStart(2, "0"))
        .join("");
      const decoded = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(bytes);
      if (!decoded.length || !(decoded.duration > 0)) throw new Error("真实WebView录音解码失败");
      playback.push({
        sha256,
        bytes: size,
        seconds: decoded.duration,
        mime: response.headers.get("content-type"),
      });
    }
    await report("native-recording-decoded", {
      reference: localStorage.getItem(recordingKey),
      playback,
    });

    if (!localStorage.getItem("tau-replica-native-dictation-cancel")) {
      await press('button[aria-label="语音输入"]');
      const mic = await until(() =>
        document.querySelector<HTMLButtonElement>("[data-voice-panel] button[aria-pressed]")
      );
      mic.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      const { speechWorkspaceT } = await import("@/features/speechInput/workspace.binding");
      await until(
        () =>
          mic.getAttribute("aria-pressed") === "true" &&
          !document
            .querySelector("[data-voice-panel]")
            ?.textContent?.includes(speechWorkspaceT("voice.connecting"))
      );
      await report("native-dictation-listening");
      await until(() => document.querySelector("[data-dictation-preview]")?.textContent?.trim());
      hidden = false;
      const original = JSON.stringify((await getCardDetail(cardId)).content);
      await report("native-dictation-preview");
      await until(
        () =>
          hidden &&
          document.visibilityState === "visible" &&
          !document.querySelector("[data-dictation-preview]") &&
          mic.getAttribute("aria-pressed") === "false"
      );
      if (JSON.stringify((await getCardDetail(cardId)).content) !== original)
        throw new Error("后台取消的识别预览被误写入正文");
      localStorage.setItem("tau-replica-native-dictation-cancel", "confirmed");
    }
    await report("native-inputs-passed");
  } finally {
    document.removeEventListener("visibilitychange", visibility);
  }
}

/** 专用原生应用与健康新库；仅替换发布许可，保留全部声明和数据保护。 */
export async function validateReplicaApplication(
  runtime: MobilePluginRuntime,
  navigator: Navigator,
  database: string,
  sources: readonly PluginInstallSource[]
) {
  const role = __TAU_REPLICA_APPLICATION_CAPACITY__
    ? "capacity"
    : database === "source.db"
      ? "source"
      : "peer";
  const checks: string[] = [];
  const request = async (path: string, value?: unknown) => {
    const response = await fetchValidationControl(
      new URL(path.replace(/^\//, ""), __TAU_REPLICA_APPLICATION_URL__),
      {
        ...(value === undefined
          ? {}
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(value),
            }),
      }
    );
    if (!response.ok) throw new Error(`验收控制通道失败：${response.status}`);
    return response.json();
  };
  const report = (status: string, extra: object = {}) =>
    request(`/validation/report/${role}`, { status, database, checks, ...extra });
  const control = async () => {
    const context = await captureContentWriteContext(database);
    return readMobileReplicaControl({ context, check: () => undefined });
  };
  const find = async (text: string) => {
    const page = await getCardsOverview({ page: 1, pageSize: 30, query: text });
    return page.items.find(card => JSON.stringify(card.content).includes(text));
  };
  try {
    if ((await getIdentifier()) !== "com.txiong.tau-replica-acceptance")
      throw new Error("普通同步验收只能运行于专用应用");
    const installation = JSON.stringify(sources);
    if (__TAU_REPLICA_APPLICATION_CAPACITY__) {
      if (sources.length !== 1 || sources[0].id !== "validation.replica-bytes")
        throw new Error("容量验收需要已核验的隔离字节存储包");
      const installed = (await readMobilePlugins()).packages.find(
        item => item.id === sources[0].id
      );
      if (
        !installed?.artifact ||
        !installed.enabled ||
        installed.pending ||
        installed.blocked ||
        installed.error ||
        installed.currentVersion !== sources[0].version
      )
        throw new Error("容量验收的预置字节存储包缺失或未就绪");
      await verifyMobilePlugin(
        installed.artifact,
        runtime.environment.getSnapshot(),
        runtime.appVersion
      );
      checks.push("预置字节存储包完整性、普通冷启动加载；不计下载安装验收");
    } else if (localStorage.getItem(phaseKey) !== installation) {
      if (sources.length !== 1 || sources[0].id !== "validation.replica-bytes")
        throw new Error("完整应用验收需要隔离字节存储包");
      for (const source of sources) {
        await installMobilePlugin(source, runtime.environment.getSnapshot(), runtime.appVersion);
        await applyPendingMobilePlugins();
        await setMobilePluginEnabled(source.id, true);
      }
      localStorage.setItem(phaseKey, installation);
      window.location.reload();
      return;
    }
    if (!runtime.isPluginActive("validation.replica-bytes"))
      throw new Error("字节存储没有随普通插件会话启动");
    checks.push(
      __TAU_REPLICA_APPLICATION_CAPACITY__
        ? "已安装插件会话冷启动注册字节提供方"
        : "普通插件包安装、校验与冷启动注册字节提供方"
    );
    if (__TAU_REPLICA_APPLICATION_CAPACITY__ || __TAU_REPLICA_APPLICATION_PLUGIN_SDK__) {
      const { validateReplicaCapacity } = await import("./replication-capacity");
      await validateReplicaCapacity(runtime, navigator, database, __TAU_REPLICA_APPLICATION_URL__);
      return;
    }
    navigator.push("settingsModule", { module: "database" });
    if (database === "paired.db") {
      await until(async () => (await control()).runtime.phase === "idle");
      const card = await until(() => find(marker));
      navigator.push("contentDetail", { cardId: card.id });
      await until(() => document.body.textContent?.includes(marker) || false);
      checks.push("配对切库后普通后台自动恢复、实际正文页面");
      const displayed = await getCardDetail(card.id);
      const audioCount = displayed.content.filter(node => node.type === "audio").length;
      if (audioCount) {
        await until(() => {
          const elements = [...document.querySelectorAll<HTMLAudioElement>("audio")];
          return (
            elements.length >= audioCount &&
            elements.every(element => element.readyState >= 1 && Number.isFinite(element.duration))
          );
        });
        checks.push("实际WebView播放器取得已同步音频的元数据");
      }
      if (__TAU_REPLICA_APPLICATION_RECORDING__) {
        const detail = await getCardDetail(card.id);
        const documentKey = recordingDocumentKey(await getContentDetail(detail.contentId));
        if (!documentKey) throw new Error("录音原正文身份缺失");
        if (!localStorage.getItem("tau-replica-application-recording")) {
          const pending = await pendingRecordings(documentKey);
          if (pending.length !== 1 || pending[0].title !== "录音同步验收")
            throw new Error("没有找到原作用域的录音，或错误匹配了其他材料");
          await click("插入到原位置");
          await until(async () => !(await pendingRecordings(documentKey)).length);
          const saved = await getCardDetail(card.id);
          const audio = saved.content.find(node => node.type === "audio");
          if (audio?.type !== "audio" || !audio.src.startsWith("tau-resource:"))
            throw new Error("录音未通过共同资源准备写入正文");
          localStorage.setItem("tau-replica-application-recording", audio.src);
        }
        checks.push("普通录音找回、原正文保存确认与托管资源接管");
      }
      const peerKey = `tau-replica-application-peer-card:${peerMarker}`;
      if (!localStorage.getItem(peerKey)) {
        const created = await createQuickCard({
          content: mobileMarkdown.importFromMarkdown(peerMarker),
          count: peerMarker.length,
        });
        localStorage.setItem(peerKey, String(created.id));
      }
      await until(async () => (await control()).runtime.phase === "idle");
      await report("paired", {
        sourceCardId: card.id,
        peerCardId: Number(localStorage.getItem(peerKey)),
      });
      if (__TAU_REPLICA_APPLICATION_CAPTURE__) await validateNativeInputs(card.id, report);
      if (__TAU_REPLICA_APPLICATION_MEDIA__) await validateNativeMedia(card.id, report);
      return;
    }
    if (role === "source") {
      let status = await control();
      if (!status.registration) {
        await click("启用自动同步");
        status = await until(async () => {
          const value = await control();
          return value.registration?.enabled ? value : false;
        });
      }
      await until(async () => (await control()).runtime.phase === "idle");
      checks.push("普通同步设置启用、默认后台装配与全规则登记");
      if (!localStorage.getItem("tau-replica-application-source-card")) {
        const card = await createQuickCard({
          content: mobileMarkdown.importFromMarkdown(marker),
          count: marker.length,
        });
        localStorage.setItem("tau-replica-application-source-card", String(card.id));
      }
      await until(async () => (await control()).runtime.phase === "idle");
      const context = await captureContentWriteContext(database);
      const pairing = await describeMobileReplicaLibrary({ context, check: () => undefined });
      await request("/validation/pairing", { pairing });
      await report("source-ready", { pairing });
      const peer = await until(() => find(peerMarker));
      const detail = await getCardDetail(peer.id);
      if (!JSON.stringify(detail.content).includes(peerMarker)) throw new Error("回传正文不一致");
      checks.push("另一设备普通快速收集增量回传，正文可读取");
      if (__TAU_REPLICA_APPLICATION_RECORDING__) {
        const original = await until(() => find(marker));
        const source = await getContentDetail(original.contentId);
        if (!source.librarySourceId) throw new Error("录音接收库来源缺失");
        const sourceId = source.librarySourceId;
        const reference = await until(async () => {
          const saved = await getCardDetail(original.id);
          const audio = saved.content.find(node => node.type === "audio");
          return audio?.type === "audio" && audio.src.startsWith("tau-resource:")
            ? audio.src
            : false;
        });
        await until(async () => {
          const context = await captureContentWriteContext(database);
          try {
            return (await resolveLibraryResource(reference, { context, sourceId })) || false;
          } catch (error) {
            if (String(error).includes("RESOURCE_PENDING")) return false;
            throw error;
          }
        });
        checks.push("来源设备普通接收录音节点及原资源字节");
      }
      await click("暂停自动同步");
      await until(async () => !(await control()).registration?.enabled);
      await click("恢复自动同步");
      await until(async () => (await control()).runtime.phase === "idle");
      checks.push("普通设置暂停和恢复原登记");
      await report("passed", { peerCardId: peer.id });
      return;
    }
    const pairing = await until(async () => {
      const value = await request("/validation/pairing");
      return typeof value.pairing === "string" ? value.pairing : false;
    });
    const fields = await until(() => {
      const name = [...document.querySelectorAll<HTMLInputElement>("input")].find(
        element =>
          visible(element) && element.closest("label")?.textContent?.includes("本机资料库名称")
      );
      const code = [...document.querySelectorAll<HTMLTextAreaElement>("textarea")].find(
        element => visible(element) && element.closest("label")?.textContent?.includes("配对信息")
      );
      return name && code ? { name, code } : false;
    });
    fill(fields.name, "paired");
    fill(fields.code, pairing);
    checks.push("普通同步设置填写另一设备配对信息");
    await report("pairing-started");
    await click("添加资料库");
  } catch (error) {
    await report("failed", {
      error: error instanceof Error ? error.message : JSON.stringify(error),
    });
  }
}
