# 移动端核心体验补强（标签筛选 / 搜索升级 / AI 写笔记 / 项目文章引用修复）

状态：方案与交互稿待评审，尚未进入代码实现  
目标：在不依赖跨分支「增量自动同步」的前提下，补齐移动端 4 项高频日用能力断层，并严格遵循 iOS 非满血版（`MOBILE_AI_ENABLED === false`）的编译期与界面裁剪契约（「阅读态划词制卡」暂缓，留待后续迭代）。  
交互设计稿：[mockup/index.html](./mockup/index.html)（模块化多文件原生 HTML/CSS/JS，支持实时切换「完整版 / iOS 非满血版」「浅色暖纸 / 深色烛光夜」与全部 5 个可交互场景）。

---

## 一、范围与 iOS 非满血版（无 AI）约束总览

| 序号 | 能力项                         | 完整版（Android / `TAU_MOBILE_ENABLE_AI=1`）                                                                              | iOS 非满血版（`MOBILE_AI_ENABLED=false`）                                                                                                     | 涉及 Schema 变更                                        |
| ---- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| 1    | **卡片 / 文章标签筛选**        | 顶栏右上角展示全局 `+`（或平板端新建按钮），内容区顶部增加横向柔彩标签筛选条 + 层级标签抽屉                               | 底部 Dock 中央保留 `+`，卡片库顶栏显示「新建卡片 +」；标签筛选功能 100% 一致                                                                  | **零变更**（聚合查询现有 JSON `tags`）                  |
| 2    | **全局搜索类型筛选与即时检索** | 180ms 防抖即时出结果、单行可横滑类型筛选 chips + 命中计数、关键词高亮                                                     | 100% 一致（纯本地 FTS5 / LIKE；AI 专属插件实体已由宿主裁剪，不出现在类型条中）                                                                | **零变更**（复用已有 `search.rs` `types` 参数并补计数） |
| 3    | **AI 写卡片 / 日记工具**       | 对话工具新增 `create_card`、`create_diary_moment`（及只读 `query_diary`），走 `ApprovalCard` 审批与 `ResultCard` 查看直达 | **编译期彻底排除**：所有实现仅挂在 `services/aiChat/` 与 `features/aiChat/`（随 `pages.ai.disabled.ts` 整枝剥离），零入口、零注册、零打包残留 | **零变更**（复用卡片/日记现有主库写入）                 |
| 4    | **修复项目文章引用打开**       | 修复列表点击、树抽屉点击与 `⋯` 菜单打开 `refType === "article"`；补齐文章引用徽章与删除原文章后的优雅错误页               | 100% 一致                                                                                                                                     | **零变更**                                              |

> 附带核查项（实现期顺带收口）：检查 `FlashcardStatsPage` / `CardCreatePage` / `CardEditPage` 的 AI 诊断与 AI 制卡入口，确认在 `MOBILE_AI_ENABLED === false` 下均已静默隐藏（遵循「不渲染而非置灰」原则）。

---

## 二、模块方案与接口设计

### 1. 卡片 / 文章标签筛选

- **现有入口与缺口**：
  - 卡片列表走 `CardsLibraryPage` → `useCardsQuery` → `tauri.getCardsOverview` → Rust `query_cards_overview`（仅支持 `page / pageSize / query`）。
  - 文章列表走 `ArticlesPage` → `useArticlesQuery` → `tauri.articleList` → Rust `article_list`（仅支持 `offset / limit`）。
  - 桌面端卡片与文章均支持 `/` 分隔的层级标签（选父标签自动匹配 `parent` 与 `parent/*`）。
- **新增 / 调整模块**：
  - **Rust 侧**：
    - `database/query.rs`：新增 `query_card_tags` 命令（返回 `{ tag, count }[]`，按使用频次降序）并给 `CardsOverviewPayload` 增加可选 `tag: Option<String>`、`untagged: Option<bool>`；选中父标签时匹配 `value = ?1 OR value LIKE ?1 || '/%'`（转义 `%`/`_`/`\`）。
    - `database/article.rs`：对称新增 `article_list_tags` 命令，给 `ArticleListPayload` 增加可选 `tag` / `untagged`。
  - **前端共享 UI**：
    - 新增轻量组件 `features/cards/components/ContentTagFilterBar.tsx`（卡片库与文章库共用）：
      - 位于内容区顶部（不另开第二条固定顶栏，贴合 `DiaryHomePage` 与 `docs/preferences.md`）。
      - 展示 `全部` + 高频标签 chips（带数量）+ 右侧「全部标签」按钮。
      - **标签柔彩体系**：不写死随机色板，直接按一级根标签名（`tag.split("/")[0]`）确定性映射到 `@tau/themes` 的 5 组柔彩令牌（`--tau-tag-1` ~ `--tau-tag-5` 及对应 `*-soft`），同层级父子标签保持同色系；未选中态带柔彩圆点与同色 `#`（对齐日记页标签条语言），选中态切换为该色系淡底胶囊，且筛选条、标签抽屉与卡片/文章内标签共用同一色系。
      - 点击「全部标签」弹出 `ContentTagTreeSheet`（`BottomSheet`；平板自动居中），支持层级展开、标签内搜索和「无标签」筛选。
      - 选中深层子标签时，该标签以激活态胶囊置顶展示在筛选条首位并带 `×` 一键清除。
- **失败与边界行为**：
  - 标签列表拉取失败时记录 `console.warn` 并降级隐藏筛选条，不阻塞主列表浏览。
  - 当前筛选标签下的最后一条卡片/文章被移除标签或删除后，展示友好空态并提供「清除筛选」按钮；切库时自动清空当前选中标签。

### 2. 全局搜索类型筛选与即时检索

- **现有入口与缺口**：
  - `SearchPage.tsx` 需回车触发，`search.page.tsx` 未传 `types`，无命中词高亮；但 `database/search.rs` 的 `query_unified_search` 已支持 `types: Option<&[String]>`。
- **新增 / 调整模块**：
  - **Rust 侧**（`database/search.rs`）：
    - `UnifiedSearchResponse` 新增 `typeCounts: HashMap<String, u64>`（在同一查询路径聚合各类型命中总数，仅按 `query` 计算，不因当前选中某个 `type` 而归零其他类型的计数）。
    - `query_unified_search` 在 `query` 非空时同时返回当前过滤后的 `items` + `total` 及全类型 `typeCounts`。
  - **前端侧**（`SearchPage.tsx` + `search.page.tsx`）：
    - **即时防抖**：输入停止 180ms 自动检索；监听 `compositionstart` / `compositionend`，中文拼音输入法组字期间不发请求；保留 `searchSeqRef` 丢弃乱序旧响应。
    - **历史记录去噪**：仅在用户显式按回车 / 点键盘搜索键，或点击某条搜索结果时写入搜索历史，避免中间态残词污染历史列表。
    - **单行类型筛选条**：搜索框下方固定单行横滑 chips（`全部 / 卡片 / 文章 / 项目 / 日记 / 闪卡 / 待办 / 日程` + 仅当有可见插件实体时出现对应类型）；有搜索词时各 chip 右侧显示 `tabular-nums` 命中数。
    - **零命中切换引导**：当总命中 > 0 但当前选定类型命中为 0 时，空态直接提供「在全部结果中查看 N 条」按钮。
    - **关键词高亮**：纯函数 `highlightMatch(text, query)` 在标题与摘要中用暖纸 accent-soft 高亮命中词。

### 3. AI 写卡片 / 日记工具（仅满血版，编译期隔离）

- **跨端契约对齐**：严格沿用桌面端 MCP 工具名、参数语义与风险等级：
  - `create_card`（`risk: "write"`）：`{ markdown: string, tags?: string[] }` → Markdown 转 Slate → 调用 `tauri.createQuickCard`（补齐 `tags` 入参）→ 刷新卡片列表缓存 → 返回 `{ cardId, contentId, tags, excerpt }`。
  - `create_diary_moment`（`risk: "write"`）：`{ markdown: string, date?: string (YYYY-MM-DD), tags?: string[] }` → 校验日期与标签 → Markdown 转 Slate → 在目标日期新建日记片段（遵循“朋友圈式每条独立 segment”原则，不覆盖已有片段）→ 新标签自动写入 `diary_tag_settings` → 刷新日记查询缓存 → 返回 `{ segmentId, diaryId, contentId, date, tags, excerpt }`。
  - `query_diary`（`risk: "read"`）：`{ startDate?, endDate?, tag?, keyword?, limit? }` → 方便 AI 在代写日记前先回顾近期日记或已有日记标签，不重复记录。
- **新增 / 调整模块（全部位于 `aiChat` 隔离目录内）**：
  - `services/aiChat/noteTools.ts`：定义上述 3 个 `HostTool` 并注册到 `hostTools.ts`，同步更新 `buildChatSystemPrompt()` 说明手机端已支持代建卡片与记录日记（修改前会请用户确认）。
  - `features/aiChat/tools/`（`presenters.ts`、`approvalPreview.ts`、`ApprovalCard.tsx`、`ResultCard.tsx`、`detailBodies.tsx`、`results.ts`）：
    - **查看闭环**：
      - 查询工具 `query_diary` 渲染为淡墨 `ToolRow`，点开 `ToolDetailSheet` 展示近期日记条与标签及折叠 `RawData`；
      - 写入审批卡（`ApprovalCard`）在同底色 `GROUP` 描边容器中用 `MarkdownRenderer` 渲染正文（超长带渐隐 + 「查看全文」`BottomSheet`）；
      - 写入结果卡（`ResultCard`）点击「查看 ›」直达 `contentDetail`（卡片/日记详情页），点击卡片主体或「详情」打开 `ToolDetailSheet`（完整排版 + 折叠 `RawData`）。
    - **纠正闭环**：
      - **写入前给意见让 AI 修改**：审批卡底部（及全文预览 Sheet 内）提供「提意见修改」入口，打开同纸面清透 `BottomSheet`（含快捷意见短语 + 输入框，绝不让用户手改原始 Markdown）；提交后先拒绝当前待执行调用，再自动把用户修改意见发回对话，由模型按反馈重拟新一轮草稿再次发起确认；
      - **写入后快捷修正与撤销**：写入落地后内容归用户，结果卡提供「查看 ›」直达详情页编辑、「改标签」（轻量 `BottomSheet` 即时写库）与一键「撤销写入」（调用删除命令撤回刚创建的卡片/日记片段并切为划掉态，避免误点允许的心理负担）。
  - **iOS 非满血版硬隔离校验**：
    - `noteTools.ts` 仅被 `services/aiChat/hostTools.ts` 引用，而整个 `aiChat` 分支仅经 `pages.ai.ts` 进入打包图；当 `TAU_MOBILE_ENABLE_AI=0`（iOS 默认）时 Vite 将 `@/pages.ai` 别名为 `pages.ai.disabled.ts`，确保零代码、零入口进入 iOS 包。
    - 卡片/日记的底层写入命令若需补参数（如 `create_quick_card` 支持 `tags`），属于普通本地业务命令，保留在常规层供全端共用。

### 4. 修复项目文章引用打开

- **根因定位**：
  1. `ProjectDetailPage.tsx` 的 `openItem()` 仅处理了 `refType === "card"`，遗漏 `refType === "article"`。
  2. 节点列表行仅对卡片引用渲染 `卡片` 胶囊，未对文章引用渲染对称的 `文章` 胶囊（`bg-tag-5-soft text-tag-5`）。
  3. 叶子节点 `⋯` 菜单（`ActionSheet`）只按 `projectItemType === "document"` 派发到 `onOpenDocEditor`，对卡片/文章引用未路由到对应详情页。
  4. `ArticleEditorScreen`（`articleEditor.page.tsx`）仅判 `if (!article)` 显示骨架屏，未区分 `isError`（例如引用的原文章已被删除），会导致永久加载骨架。
- **调整点**：
  - `projectDetail.page.tsx`：新增 `onOpenArticle={articleId => navigator.push("articleEditor", { articleId })}`。
  - `ProjectDetailPage.tsx`：
    - `openItem(item)` 顺序：`children.length > 0` 下钻 → `refType === "card" && refId > 0` 开卡片 → `refType === "article" && refId > 0` 开文章 → `projectItemType === "document" && contentId > 0` 开项目文档 → 其余不可打开类型弹 `toast`。
    - 列表行补齐文章引用徽章；叶子节点 `⋯` 菜单按 `refType` 展示「打开文章 / 打开卡片 / 打开编辑」并走正确跳转；若某文章/卡片引用节点同时挂有子节点，进入子层级页头补「打开当前文章 / 打开当前卡片」快捷入口。
  - `articleEditor.page.tsx`：处理 `useArticleQuery` 失败态（文章不存在/已删除时展示 `ErrorScreen` + 返回按钮，而非死骨架）。

---

## 三、核心流程与伪代码

### 流程 A：标签筛选与即时分类搜索

```text
卡片 / 文章标签筛选:
  进入页面 → 并行拉取列表与聚合标签 (query_card_tags / article_list_tags)
  点击标签胶囊或抽屉内标签 (tag):
    ├── tag == "all"      → 清空筛选
    ├── tag == "untagged" → 传 untagged=true，查 JSON tags 为空数组的条目
    └── 选定层级标签      → 传 tag，Rust 侧匹配 value = ?1 OR value LIKE ?1 || '/%'
  渲染层统一由 tagTone(tag.split("/")[0]) 映射至 --tau-tag-1..5 柔彩令牌

全局搜索即时检索:
  onInput(text):
    if (isComposingIME) return
    debounce(180ms) → seq = ++searchSeqRef
    res = await searchAllContent({ query: text, types: activeType == "all" ? undefined : [activeType], page: 1 })
    if (seq != searchSeqRef) return
    渲染结果（关键词暖纸高亮）+ 用 res.typeCounts 更新单行类型 chips 计数
  onEnter / onClickResult:
    写入搜索历史（防抖中间态不写入）
```

### 流程 B：AI 写卡片 / 日记审批与落库（仅满血版）

```text
用户发消息（如“把刚聊的三个要点存成卡片，标签放工作/架构”）
  → 模型发起 tool_call: create_card({ markdown, tags }) [risk = "write"]
  → MobileAiService 挂起执行，渲染 ApprovalCard（展示正文预览 + 标签）
     ├── 用户点「拒绝」 → 返回 cancelled，模型询问是否修改
     └── 用户点「允许 / 本次不再询问」
           → markdownToSlate(markdown)
           → tauri.createQuickCard({ content, tags, count })
           → invalidateCardsCache()
           → 返回 { cardId, contentId, tags, excerpt }
           → 对话内渲染 ResultCard（点击「查看 ›」→ push("contentDetail", { cardId })）
```

---

## 四、待与用户确认的 2 个设计取舍

1. **卡片 / 文章标签筛选的选中模式**：推荐采用**单选层级标签**（与桌面端一致：选父标签 `工作` 自动包含 `工作/架构` 等子标签，另提供「无标签」筛选），还是希望像日记页一样做平铺多选 OR？
2. **AI 写笔记工具边界**：本期建议先提供**无覆写风险的新建类工具**（`create_card`、`create_diary_moment` + 只读 `query_diary`），不直接放开 AI 覆盖已有卡片正文（避免和本机未投影编辑并发冲突），是否符合预期？
