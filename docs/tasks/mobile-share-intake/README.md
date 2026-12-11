# 移动端 OS 系统分享入口（文字 / URL / 图片 / 文件快速收入）

> 状态：接收与保存管线已实现，签名接入和真机验收待完成。iOS 系统可能拒绝从分享扩展打开主应用，失败时提示用户在一小时内打开 Tau 恢复暂存。

## 一句话目标

把 Tau 移动端现有的「单篇 Markdown 外部打开」（`incoming_file.rs` + `IncomingFileHost`）升级为统一的 **OS 系统分享快速收入管道**，支持从微信、浏览器、相册、文件管理等任意应用一键分享**文字、网页链接、单/多张图片、通用文件及 Markdown**，经轻量暖纸「保存到 Tau」底部 Sheet 秒速归档为**卡片、日记、待办、文章**或交给 **AI 整理（仅满血版）**，全程零 SQLite Schema 变更。

---

## 现状与复用盘点

| 层面               | 当前已有能力                                                                                                                                                         | 本期缺口与升级方向                                                                                                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Android 原生**   | `AndroidManifest.xml` + `MainActivity.kt` 仅声明 `ACTION_VIEW`（单篇 Markdown），复制进 `cacheDir/incoming/`，经 JNI `takeIncomingFile()` + `tau:incoming-file` 交付 | 新增 `ACTION_SEND` / `ACTION_SEND_MULTIPLE`（`text/plain`、`image/*`、`*/*`），支持文字 / URL / 单多图 / 通用文件打包为批次目录 + `manifest.json`，统一经 `takeIncomingShare()` 交付          |
| **iOS 原生**       | `Info.plist` 仅声明 `CFBundleDocumentTypes`（`.md`），经 `RunEvent::Opened` 走 `PendingIncomingFile`                                                                 | 新增轻量化原生 **iOS Share Extension**（`TauShareExtension`）+ **App Group** 共享容器 + URL Scheme（`tau://share?id=<batch>`），规避扩展 120 MB 内存限制，避免在扩展进程启动 WebView / SQLite |
| **Rust 接收层**    | `incoming_file.rs` 仅校验 `.md` 扩展名 + UTF-8 + 5 MB                                                                                                                | 扩展为统一 `incoming_share.rs`：单篇 `.md` 仍无缝路由现有 `MarkdownImportScreen`；其余文字/URL/图片/文件返回结构化 `IncomingShareBatch`，落库或取消后清理临时缓存                             |
| **前端承载与写入** | `IncomingFileHost` + `MarkdownImportScreen` + `createQuickCard` + `diaryUpsertEntry` + `todoCreateItem` + `articleCreate` + `uploadResource`                         | 升级为 `IncomingShareHost` + 统一暖纸 `BottomSheet`「保存到 Tau」（`ShareIntakeSheet`），直接复用现有 5 条本地写入链路、彩色 `@tau/themes` 标签与资源库上传                                   |

---

## 平台与版本边界

### 1. Android（`ACTION_SEND` / `ACTION_SEND_MULTIPLE`）

1. 用户在外部应用（微信、浏览器、相册、文件管理器）点击「分享 → Tau」。
2. `MainActivity` 接收 Intent，解析 `EXTRA_SUBJECT` / `EXTRA_TEXT` / `EXTRA_STREAM`，流式拷贝图片/文件进 `cacheDir/incoming-share/<batch-id>/`（单文件上限 50 MB、单批最多 9 张图 / 5 个文件，超限标记 `oversized` 不阻断其余合法项）。
3. 唤起 Tau 主窗口，直接在当前页面上方弹出暖纸「保存到 Tau」`BottomSheet`（单篇 `.md` 直达 `MarkdownImportScreen`）；保存成功后显示 Toast 并打开对应内容。

### 2. iOS（URL Scheme / 文档打开 + Share Extension）

- **交互定稿**：通过系统扩展上下文请求打开 Tau 主应用；系统允许时弹出统一「保存到 Tau」Sheet，拒绝时提示用户手动打开 Tau，主应用恢复 App Group 内的暂存清单。扩展不访问 `UIApplication`。
- **免额外签名能力（已启用）**：`apps/mobile/src-tauri/Info.ios.plist`（及本地 `gen/apple/Tau_iOS/Info.plist`）已注册 `tau://` URL Scheme（支持 `tau://share?id=<batch-id>` 与 `tau://share?text=...&url=...&title=...`）并扩展 `CFBundleDocumentTypes`（Markdown、图片、PDF、纯文本）。
- **系统分享面板扩展（`TauShareExtension` 源码已就绪，按签名边界安全留待 Xcode 启用）**：
  - 现有 `ExportOptions.plist` 使用手动签名（`signingStyle: manual`，仅绑定 `com.txiong.tau-mobile -> "Tau App Store"`），因此未直接改动 `Tau_iOS.entitlements` 或 `Tau.xcodeproj`，避免破坏现有发版流水线。
  - 扩展 Swift 源码、Info.plist 与 entitlements 已提交到 `apps/mobile/src-tauri/ios-share-extension/`。在 Apple Developer Portal 注册 App Group `group.com.txiong.tau-mobile` 与扩展签名 Profile `com.txiong.tau-mobile.share` 后，按以下 3 步即可在 Xcode 启用系统分享面板：
    1. 为主目标 `Tau_iOS` 添加 App Groups capability：`group.com.txiong.tau-mobile`。
    2. 新建 Share Extension target（Bundle ID `com.txiong.tau-mobile.share`），绑定 `apps/mobile/src-tauri/ios-share-extension/` 下的 `ShareViewController.swift`、`ShareIntakeSupport.swift`、`Info.plist`、`TauShareExtension.entitlements` 及三个 `.lproj/Localizable.strings` 资源。
    3. 在 `apps/mobile/src-tauri/ios-export.plist` 的 `provisioningProfiles` 中补充 `com.txiong.tau-mobile.share` 对应 Profile。

### 3. iOS 非满血版（`MOBILE_AI_ENABLED === false`）

- 「保存到 Tau」Sheet 内的核心本地去向（**卡片 / 日记 / 待办 / 文章**）在所有版本 100% 完整可用。
- 「交给 AI 整理 / 识图总结」次级按钮受 `MOBILE_AI_ENABLED` 编译期开关保护：**非满血版彻底不渲染、不静态引入任何 `aiChat` 模块**。

---

## 内容分流与默认去向规则

| 分享内容形态                                 | 自动识别策略                                                            | 默认去向               | 可切换去向                                           | 落库形态（零 Schema 变更）                                                          |
| -------------------------------------------- | ----------------------------------------------------------------------- | ---------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **纯文字 / 聊天转发 / 书摘**                 | 仅有文本，无有效 URL / 附件                                             | **卡片**               | 卡片 / 日记 / 待办 / 文章（长文时）/ AI 整理（满血） | Slate `paragraph` 块 + 用户补充说明 + 标签                                          |
| **网页链接（URL + 标题）**                   | 文本中提取 `http(s)://`，自动拆分标题与域名（兼容微信/Safari 混合文本） | **卡片**               | 卡片 / 日记 / 待办 / AI 总结（满血）                 | 顶部链接卡/可点 `link` 节点 + 补充批注 + 标签（离线立即可用，不阻塞抓取网页）       |
| **单图 / 多图（1–9 张）**                    | `image/*` 媒体流                                                        | **卡片**               | 卡片 / 日记 / AI 识图（满血）                        | 逐张走 `uploadResource` 入库 + Slate `image` 块 + 补充文字 + 标签                   |
| **单篇 Markdown 文件**                       | 扩展名为 `.md/.markdown/.mdown/.mkd/.mkdn` 且为单文件                   | **沿用现有暖纸预览页** | 卡片 / 文章 / 项目文档（`MarkdownImportScreen`）     | 完全复用 `parseIncomingMarkdown` 与现有导入流程                                     |
| **通用文件（PDF / 文档 / 音频 / 压缩包等）** | 非图片、非单篇 `.md` 的文件流                                           | **卡片**               | 卡片 / 日记                                          | 走 `uploadResource` 入库 + Slate `file-attachment` 块（复用附件分类图标）+ 补充文字 |

---

## 主流程（伪代码与分支）

```text
OS Share (Android Intent / iOS Share Extension)
  ├─ 拷贝媒体/文件到本机临时批次目录 (cacheDir / App Group)
  ├─ 校验单文件大小与数量上限 → 超限项标记 skippedReason，不中断其余合法项
  └─ 通知前端 (tau:incoming-share / 冷启动主动 take)
       │
       ▼
IncomingShareHost.takeIncomingShare()
  ├─ 资料库未初始化 (needsDatabase) → 暂存批次，引导建库后再弹出
  ├─ 单篇 .md 文件 → 等待 markdownImport 页面结果，确认后继续下一批
  └─ 其余文字 / URL / 图片 / 文件 → 弹出暖纸 ShareIntakeSheet
       ├─ 切换去向：卡片 / 日记 / 待办 / 文章
       ├─ 轻编辑：补充批注、删减多图、选彩色标签、选待办清单/截止日
       ├─ 仅满血版：次按钮「交给 AI 整理」→ 跳 aiChat 带入文本/图片附件
       └─ 主按钮「收入…」→ 互斥保存 + 确认领取 + 读取结束后清理暂存 + Toast + 打开保存结果
```

---

## 已确认决策

1. **统一直接打开 Tau 保存**：Android 直接打开 Tau；iOS 请求系统打开 Tau，若系统拒绝则保留暂存并提示手动打开，随后弹出「保存到 Tau」暖纸 Sheet（单篇 `.md` 直接进入既有 `MarkdownImportScreen`）。
2. **网页链接离线即存**：即时提取系统分享文本中的 URL、域名与标题，离线秒存不阻塞网络；满血版可选「交给 AI 总结链接」。
3. **保存后直达结果页**：写入完成后弹出成功 Toast、清理暂存目录，并直接打开新保存的卡片 / 日记 / 待办 / 文章。

## 实现索引

- **Rust 接收与入库**：`apps/mobile/src-tauri/src/incoming_share.rs`、`apps/mobile/src-tauri/src/lib.rs`、`apps/mobile/src-tauri/src/incoming_file.rs`
- **Android 原生**：`apps/mobile/src-tauri/gen/android/app/src/main/AndroidManifest.xml`、`MainActivity.kt`
- **iOS 原生与扩展源码**：`apps/mobile/src-tauri/Info.ios.plist`、`apps/mobile/src-tauri/ios-share-extension/`
- **前端承载与组件**：`apps/mobile/src/features/shareIntake/`（`IncomingShareHost.tsx`、`ShareIntakeSheet.tsx`、`shareContentBuilder.ts`、`shareAiHandoff.ts`、`i18n.ts` + 3 语 locale）、`apps/mobile/src/app/AppShell.tsx`、`apps/mobile/src/features/aiChat/ChatPage.tsx`

---

## 模块化交互设计稿

交互设计稿位于 [`mockup/`](./mockup/index.html)（分文件模块化编写，直接复用仓库 `@tau/themes` tokens，支持切换 5 大分享场景、Android / iOS 平台视角、满血 / iOS 非满血版与浅/深色主题）。预览方式见 [`mockup/README.md`](./mockup/README.md)。

## 待完成验收

- 配置扩展 target、App Group、三语资源及独立签名 Profile；保留主应用当前手动签名边界。
- 真机确认 iOS 扩展打开请求被拒绝时的提示、主应用启动恢复及一小时清理；确认 Android 冷启动、热启动、多批次与恶意 URI 拒绝。
- 用户验收暖纸面板及保存后的跳转。
