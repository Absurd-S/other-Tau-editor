# 移动端高频闭环「最后一公里」补强（内容分享导出 / 卡片置顶排序 / 番茄绑定 / 脉络连通）

状态：全量方案已实现并完成双端原生编译校验（卡片置顶与排序 / 脉络跨实体直达与死链治理 / 番茄钟绑定待办与日程及 Android 实时横幅 / 本地内容分享与长图导出 / `share.taunote.app` 单篇公开分享与 6 位配对码），待真机视觉验收后收尾归档  
目标：在不涉及主库 SQL Schema 变更的前提下，补齐移动端 4 项高频日常闭环断点，严格遵循暖纸设计语言、既有 Sheet/导航规范及 iOS 非满血版（`MOBILE_AI_ENABLED === false`）的编译期隔离契约（「阅读态划词制卡」按要求暂不纳入本期）。  
交互设计稿：[mockup/index.html](./mockup/index.html)（模块化原生 HTML/CSS/JS，复用 `@tau/themes` 暖纸浅/深双主题，支持实时切换「完整版 / iOS 非满血版」与 4 大模块的完整交互流程）。

---

## 一、范围与 iOS 非满血版（无 AI）约束总览

| 序号 | 能力项                       | 完整版（Android / `TAU_MOBILE_ENABLE_AI=1`）                                                                                                                                                | iOS 非满血版（`MOBILE_AI_ENABLED=false`）                                                                              | Schema 变更 |
| ---- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------- |
| 1    | **内容输出与分享**           | 卡片 / 文章 / 项目文档 `⋯` 菜单新增「分享与导出 ›」：复制 Markdown、导出 `.md` 系统分享、长图预览导出（样式/边距/署名可调）、单篇公开链接（复用 `share.taunote.app` 快照协议与 6 位配对码） | **100% 一致**（纯本地导出 + 匿名空间公开分享，不依赖 AI）                                                              | **零变更**  |
| 2    | **卡片置顶与排序**           | 卡片库标题下方元信息行内嵌排序触发器（`N 张卡片 · 最近创建 ▾`，支持 4 项排序且置顶始终排前）、卡片置顶徽标、详情 `⋯` 菜单与列表长按置顶                                                     | **100% 一致**（复用已有 `cards.is_top` 列与 SQL 排序）                                                                 | **零变更**  |
| 3    | **番茄钟绑定待办 / 日程**    | 待办详情 / 日程详情一键「开始专注」（弹预设菜单，进行中切换为「专注于此 / 专注中」）、番茄页「专注于…」选择器、沉浸页绑定胶囊与完成时顺手勾选待办                                           | **100% 一致**（复用 `pomodoro_sessions.bound_todo_id / bound_event_id / bound_title`）                                 | **零变更**  |
| 4    | **脉络跨实体直达与死链修复** | `ContextSheet` 补齐 `diary-moment`、`flashcard`、`calendar-event`、`chat-session` 跳转；修复桌面专属/已删条目误显右箭头、点击关抽屉无响应的死链问题，改为原位只读/摘录预览                  | **严格隔离**：`chat-session` 来源行静默降级为只读（无右箭头、零引入 `aiChat` 模块）；日记/闪卡/日程/待办跳转 100% 一致 | **零变更**  |

---

## 二、模块方案与现有代码复用

### 1. 内容输出与分享

- **现有入口与缺口**：
  - 卡片详情 [contentDetail.page.tsx](/apps/mobile/src/features/cards/pages/contentDetail.page.tsx) 的 `⋯` 菜单仅有「复制纯文本」，文章 [articleEditor.page.tsx](/apps/mobile/src/features/articles/pages/articleEditor.page.tsx) 与项目文档 [projectDocEditor.page.tsx](/apps/mobile/src/features/projects/pages/projectDocEditor.page.tsx) 均无导出与分享出口。
  - 移动端已具备完整的 Markdown 序列化管线 [editorMarkdown.ts](/apps/mobile/src/services/editorMarkdown.ts)（`mobileMarkdown`）；桌面端已有样式体系 [ContentExportModal](/apps/desktop/src/components/ContentExportModal/index.tsx) 与单篇公开分享协议 [public-sharing/README.md](/docs/tasks/public-sharing/README.md)。
- **模块划分与交互**：
  - **收口入口**：三类内容详情页的 `⋯` `ActionSheet` 统一新增「分享与导出 ›」项，打开专属 `ShareExportSheet`（`BottomSheet`），避免拉长原有操作菜单。
  - **本地输出组**：
    - `复制 Markdown`：直接通过 `mobileMarkdown` 导出并写入剪贴板，Toast 提示。
    - `导出 Markdown 文件`：Rust 将 `.md` 写入临时分享目录并调起系统分享面板（Android `ACTION_SEND` + `FileProvider` / iOS `UIActivityViewController`）。
    - `导出长图`：推入全屏 `contentImageExport` overlay 页（复刻桌面样式族 × 明暗、边距、标题/日期/署名开关），底部单主按钮「系统分享」+ 次按钮「保存到相册」。
    - `复制纯文本`：收拢保留在此处（减少主菜单噪音）。
  - **单篇公开链接组**（可选分期，见下方待决项）：
    - 未公开：展示剩余空间额度（10 MB 口径）与「发布公开链接」确认流（正文 + 平台托管图片大小估算）；未配对设备提供 6 位配对码授权入口。
    - 已公开：展示 `share.taunote.app/<shareId>` 状态卡，提供「复制链接」「更新快照」「取消分享」。

### 2. 卡片置顶与排序

- **现有入口与缺口**：
  - Rust [query.rs](/apps/mobile/src-tauri/src/database/query.rs#L184) 已按 `ORDER BY c.is_top DESC, c.create_time DESC` 排序，但缺少前端排序参数、`update_card_top` 命令与卡片置顶标识。
  - 桌面端 [listModel.ts](/apps/desktop/src/features/cards/listModel.ts) 定义了 4 种排序：`created`（最近创建）、`updated`（最近编辑）、`words`（字数最多）、`links`（连接最多），置顶卡片在任意排序下均置顶。
- **模块划分与交互**：
  - **Rust 侧**：`CardsOverviewPayload` 新增可选 `sort: Option<String>`（`created | updated | words | links`），固定 `c.is_top DESC` 为第一排序键；新增 `update_card_top(id, is_top)` 命令并刷新列表缓存。
  - **列表页**：[CardsLibraryPage.tsx](/apps/mobile/src/features/cards/CardsLibraryPage.tsx) 保持原有双层结构不增行，将排序触发器内嵌到标题下方元信息行（`N 张卡片 · 最近创建 ▾`），点击弹出排序 `ActionSheet`（带 `CheckBubble`，按资料库记忆本地偏好）；非默认排序时该文字切为柔和强调色。
  - **卡片视觉与操作**：置顶卡在头部时间行左侧展示暖纸柔彩置顶微标（非置顶卡零占位）；操作入口为详情页 `⋯` 菜单「置顶 / 取消置顶」及列表**长按卡片**呼出的快捷 `ActionSheet`（严守「常态零占位」原则，不在每张卡片上挂 `⋯` 按钮）。

### 3. 番茄钟绑定待办 / 日程

- **现有入口与缺口**：
  - 数据库 `pomodoro_sessions` 表已包含 `bound_event_id`、`bound_todo_id`、`bound_title` 三列（`50_learning.sql`），桌面端已实现 [FocusStartButton.tsx](/apps/desktop/src/features/pomodoro/components/FocusStartButton.tsx) 与 [BindPicker.tsx](/apps/desktop/src/features/pomodoro/components/BindPicker.tsx)。
  - 移动端 Rust `pomodoro_active.rs` / `pomodoro_history.rs` 尚未读写这三列，前端 [TodoDetailPage.tsx](/apps/mobile/src/features/todo/TodoDetailPage.tsx)、[CalendarEventDetailPage.tsx](/apps/mobile/src/features/calendar/CalendarEventDetailPage.tsx)、[PomodoroPage.tsx](/apps/mobile/src/features/pomodoro/PomodoroPage.tsx) 与 [FocusImmersivePage.tsx](/apps/mobile/src/features/pomodoro/FocusImmersivePage.tsx) 均未接入绑定。
- **模块划分与交互**：
  - **Rust 侧**：
    - `pomodoro_start_session` 增加可选 `target: { kind: "todo", todoId } | { kind: "event", eventId }`，启动时解析并快照标题（待办来源的日程自动反查待办，对齐桌面 `resolveBinding`）；
    - 新增 `pomodoro_update_binding(target | null)`（专注中切换/解除绑定）与 `pomodoro_summary_by_target`（返回某待办/日程的累计专注次数与时长）；
    - 结束落库时写入 `bound_event_id / bound_todo_id / bound_title`，Android 实时横幅副标题同步展示绑定目标。
  - **域外入口（待办详情 & 日程详情）**：
    - 信息区新增轻量「专注」行/胶囊：展示累计专注（有记录时显示如 `已专注 2 次 · 50 分钟`）及右侧动作：
      - 无活动番茄 → 「开始专注」→ 弹预设选择 `ActionSheet`（遵循桌面裁决：不自动挑预设）→ 启动并进入沉浸页；
      - 有活动番茄且绑了别的任务 → 「关联当前专注」→ 切换绑定并 Toast 反馈；
      - 有活动番茄且已绑本项 → 强调色实时胶囊 `专注中 18:42 ›` → 直达沉浸页。
  - **番茄主页 & 沉浸页**：
    - `PomodoroPage` 预设区上方新增「专注于…」选择条，点开 `BindTargetSheet`（搜索框 + 今日日程 + 未完成待办 + 不关联）；
    - `FocusImmersivePage` 进度环下方展示可点按的绑定目标胶囊（随时切换/解除绑定）；若绑定了未完成待办，倒计时完成庆祝态提供轻量次按钮「勾选该待办完成」。

### 4. 脉络跨实体直达与死链修复

- **现有入口与缺口**：
  - [open.ts](/apps/mobile/src/features/context/open.ts) 仅允许打开 `card / article / project-item / plugin-entity`（及 `ContextNodeRow` 的 `todo`）。
  - [ContextSheet.tsx](/apps/mobile/src/features/context/ContextSheet.tsx#L161-L179) 对所有 `ContextLineageItem / ContextUsage` 一律渲染可点击按钮与右箭头 `›`，导致点击日记片段、闪卡、AI 对话、PDF 标注、Notebook 笔记时，抽屉关闭但页面毫无反应。
  - [entity_context.rs](/apps/mobile/src-tauri/src/database/entity_context.rs) 已经返回了 `diary-moment` 的 `diary: { date, momentId }` 与 `contentId`、`flashcard` 的 `nodeId`、`chat-session` 的 `nodeId`；仅需补查 `flashcard` 所属 `deckId`（与存在性）、`chat-session` 的 `scope`（只允许打开 `main-chat / content-chat`）、以及 `calendar_event_note_link` 反查关联日程进「被使用」。
- **模块划分与交互**：
  - **新增可跳转类型**：
    - `diary-moment` → 推入 `contentDetail`（`contentId` + `fromDiary: true` + `diaryDate`）；
    - `flashcard` → 推入 `flashcardCardEdit`（`deckId` + `cardId`）；
    - `calendar-event`（新增进入「被使用」）→ 推入 `calendarEventDetail`（`eventId`）；
    - `chat-session`（仅 `MOBILE_AI_ENABLED` 且作用域为 `main-chat / content-chat`）→ 推入 `aiChat` / `aiContentChat` 续聊；非满血版编译期静态裁剪该分支，自动降级只读。
  - **只读与死链治理**：
    - 引入 `canOpenContextNode(item)` 统一判定：不可跳条目（桌面专属的 PDF 标注 / Notebook / 音视频笔记，或原实体已删除，或 iOS 无 AI 版的对话来源）不再渲染右箭头 `›`，行尾改为淡墨说明（`桌面端查看` / `已删除`）；
    - 携带原文摘录或外链的材料（如 `pdf-annotation`、`excerpt`、`web-clip`）点按时在当前 `ContextSheet` 内原位展开轻摘录预览块（有外链时提供「打开链接」），不关闭浮层、不制造死链黑洞。

---

## 三、主流程伪代码

```text
1. 内容输出与分享:
   详情页顶栏 ⋯ → 「分享与导出 ›」 → ShareExportSheet
     ├── 复制 Markdown    → mobileMarkdown.export(content) → clipboard → Toast
     ├── 导出 .md 分享    → Rust 写临时 .md → 系统原生分享面板
     ├── 导出长图         → push("contentImageExport") → 选主题/边距/显示项 → 渲染 PNG → 分享/存相册
     └── 公开链接         → [未配对] 6 位配对码授权
                         → [未发布] 估算空间占用(≤10MB) → 发布快照 → 展示短链
                         → [已发布] 复制链接 / 更新快照 / 取消分享

2. 卡片置顶与排序:
   CardsLibraryPage:
     点副标题右侧「最近创建 ▾」 → 排序 ActionSheet(created/updated/words/links)
       → 持久化按库偏好 → query_cards_overview(sort) [SQL 固定 is_top DESC 优先]
     长按卡片 / 详情页 ⋯ → 「置顶卡片 / 取消置顶」
       → update_card_top(id, next) → 刷新卡片列表与详情缓存 → Toast

3. 番茄钟绑定待办 / 日程:
   TodoDetail / CalendarEventDetail:
     if activeSession && activeSession.boundTo(self):
       点「专注中 18:42 ›」 → push("pomodoroFocus")
     else if activeSession:
       点「关联当前专注」 → pomodoro_update_binding(self) → Toast
     else:
       点「开始专注」 → 选预设 ActionSheet → pomodoro_start_session(presetId, target=self) → push("pomodoroFocus")

   FocusImmersivePage:
     环下方展示绑定胶囊 → 点击弹 BindTargetSheet 切换/解除绑定
     倒计时完成 && boundTodo 未完成 → 庆祝态附「顺便完成该待办」次按钮

4. 脉络跨实体直达:
   ContextSheet 点击条目(item):
     if openableOnCurrentBuild(item):
       onClose() → navigator.push(targetPage, params)
     else if item.hasExcerptOrUrl:
       原位展开摘录预览（含外链按钮），不关闭 Sheet
     else:
       只读行无右箭头（显示「桌面端查看」或「已删除」）
```

---

## 四、待与用户确认的 3 个设计取舍

1. **「公开分享（`share.taunote.app`）」是否纳入同一批实现，还是拆两阶段？**
   - **推荐**：第一阶段先落 **纯本地输出闭环**（复制 Markdown / 导出 `.md` 系统分享 / 长图预览与导出），第二阶段再补移动端 `share.taunote.app` 公开分享与 6 位配对码（因为公开分享还涉及 Rust 侧匿名凭证存储、10 MB 配额与动态插件快照收集，体量独立）。设计稿中已把两者完整呈现，方便一并评审。
2. **卡片库排序入口位置**：
   - **推荐**：直接并入标题下方元信息行（`N 张卡片 · 最近创建 ▾`），与现有 `CardsLibraryPage` 保持完全一致的双层顶栏高度，不新增中间行，也不挤占右上角双按钮和下方标签条。
3. **番茄完成庆祝页的「顺便勾选待办完成」**：
   - 当专注绑定了未完成待办、倒计时自然结束时，在庆祝页「再来一轮 / 休息一下」下方附一个轻量动作「标记「xxx」已完成」，不自动勾选（避免尚未做完被误勾），是否符合预期？

---

## 五、实现进度与验收记录

- **卡片置顶与排序**：已完成。Rust 补齐 4 项排序（`created`/`updated`/`words`/`links`，固定 `c.is_top DESC` 优先）与 `update_card_top`；前端落位按库持久化偏好、标题下方内嵌排序触发器（`N 张卡片 · 最近创建 ▾`）、列表与详情页「已置顶」徽标、卡片长按快捷菜单与详情页置顶开关。
- **脉络跨实体直达与死链治理**：已完成。修复 `entity_context.rs` 对 UUID `chat-session` 解析失败缺陷，补齐 `flashcard` 所属 `deckId`、`calendar-event` 被使用反查与 `pdf-annotation`/`excerpt` 摘录及安全外链；前端打通日记/闪卡/日程/对话直达，非 AI 版（`MOBILE_AI_ENABLED=false`）严格零引入 `aiChat` 且 `chat-session` 降级显示「仅来源记录」，桌面独占/已删条目改只读无右箭头，摘录浮层内原位展开（带「查看摘录 / 收起」及无外链时的「需桌面端定位原文」提示）。
- **番茄钟绑定待办 / 日程与 Android 实时横幅**：已完成。Rust 读写 `bound_event_id`/`bound_todo_id`/`bound_title`，支持启动绑定、运行中 `pomodoro_update_binding` 改绑、落库标题刷新、日历事件写 `🍅 绑定标题` 及 `pomodoro_summary_by_target` 按目标统计；Android `PomodoroLiveModels.kt` / `PomodoroLiveService.kt` 接入 `boundTitle` 优先显示（附 Robolectric 单测）；前端接入待办/日程详情页三态 `FocusBindCard`（含暂停态与运行中改绑提示）、番茄主页带类型图标/副标题/一键清除的 `专注于…` 选择条、沉浸页竖屏绑定胶囊 + 横屏目标展示、历史记录展示与完成庆祝态可撤销勾选待办卡片。
- **内容输出、长图导出与单篇公开分享**：已完成。本地侧提供 Rust `content_export.rs` + Android `FileProvider`/`MediaStore` JNI（已登记 `proguard-jni.pro`）+ iOS `ShareBridge.swift`、`ShareExportSheet` 与 `contentImageExport` 全屏长图预览页（含顶饰细线、日期字数开关、自定义阅读字体 WOFF2 嵌入）；公开分享侧提供 Rust `src-tauri/src/public_share/` 全协议实现（匿名设备 `0600` 隔离存储、空间查询/认领、6 位配对码轮询、图片魔数校验与 `tau-share-resource://` 改写、插件锁定/占位、断网操作查询、10 MB 配额）与前端 `PublicShareSection` 及卡片/文章/项目文档详情页可点击 `已公开 · vN` 徽章。
