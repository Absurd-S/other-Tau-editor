import type { Disposable, JsonValue } from "./contract";

// 上传信号在宿主和插件层可能被合并，只给本次上传的请求传递原生取消范围。
export const uploadRequests = new WeakMap<AbortSignal, string>();

export interface UploadFile {
  /** 提供方收到宿主唯一命名后的文件；uploadRemote的调用者传原始文件名。 */
  name: string;
  mimeType: string;
  content: Uint8Array;
}
export interface UploadProviderDefinition {
  id: string;
  name: string;
  /** 仅使用宿主下发的任务 fetch，遵守会话取消和截止时间。未声明时仅前台运行。 */
  readonly background?: "scoped-fetch-v1";
  /** 返回可供正文直接引用的HTTP(S)地址，不返回临时签名URL。 */
  upload(
    file: UploadFile,
    config: JsonValue,
    signal: AbortSignal,
    fetch?: typeof globalThis.fetch
  ): Promise<string>;
}
export interface PluginUpload {
  register(definition: UploadProviderDefinition): Disposable;
  /** 使用用户当前远端配置；本地模式明确失败，不自动选择其他存储。 */
  uploadRemote(file: UploadFile, options?: { signal?: AbortSignal }): Promise<string>;
  /**
   * 按用户当前的资源存储（本地库或资源上传插件）保存文件，与正文里插入图片走同一条路径；返回的地址
   * 可写入正文，或交给 useResource / MediaAudio 播放。宿主不支持时抛 UPLOAD_UNAVAILABLE 开头的错误。
   */
  save(file: UploadFile, options?: { signal?: AbortSignal }): Promise<string>;
}
