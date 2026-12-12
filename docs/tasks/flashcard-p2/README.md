# 闪卡 P2 差异化能力升级

状态：已实现，待视觉验收

目标：围绕 Tau 独有的知识工作区底座（KL-031 块级/材料定位、PDF 精读、浏览器伴读、插件 TTS、停靠式 `RightChatPanel` 与现有闪卡 MCP 工具），落地三项真正拉开差距的差异化能力，继续保持**零主库 SQL Schema 变更**与双端同步兼容（明确排除图片遮挡）。

## 交互设计稿

[mockup.html](./mockup.html)（6 个可交互场景，1:1 对齐真实桌面端与移动端暖纸视觉，支持明/暗主题、零原生 `<select>`）。

## 范围与核心设计

### ① 编辑器 / PDF / 伴读划词制卡与块级回跳

- **三入口原地捕获**：
  - Slate 编辑器选区浮动条新增「划词制卡」（默认把选中词自动设为挖空、所在整段作语境，也可切换问答/双向/AI 提炼）；
  - PDF 精读 `FloatToolbar` 文本模式新增「划词制卡」，自动绑定 `MaterialRef{ kind: "pdf-annotation", id }` 与页码；
  - 浏览器伴读选区浮条支持一键发往指定卡组，保留网页标题、片段、URL 与已剪藏 `web-clip` 关联。
- **块级回跳与原处语境抽屉**：
  - 在 `flashcards.data.sourceAnchor` 存结构化出处锚点（`entity` 带 `EntityRef + EntityLocation{block}`、`material` 带 `MaterialRef{pdf-annotation | web-clip | excerpt}`、或 `web-url`）；
  - 复习翻面先在右侧非模态 `ReferenceDrawer` 展示命中的原文块及前后语境；点击「跳回原处 ↗」复用现有 `openEntity` / `openMaterial` 直达高亮块或 PDF 标注页，顶栏提供一键返回保活的复习队列。

### ② 分组 Cloze / 双向卡 / TTS（不做图片遮挡）

- **分组 Cloze（c1 / c2 / c3）**：支持按组号拆分为多张独立排期的同源子卡（共享 `data.siblingGroupId` 与 `data.clozeGroup`），同时保留「全部同屏考」兼容旧卡；同日评分任一子卡时在同事务自动给其余同源卡写入 `buriedUntil = nextStudyDayStart`（复用 P1 搁置机制防剧透）。
- **双向卡（正反联动）**：问答题勾选「同时生成反向卡」即创建共享 `siblingGroupId` 的正反两张独立 FSRS 卡片，编辑任一面可选同步更新反向卡，同样支持同日自动搁置。
- **TTS 语音朗读**：接入 Tau 现有插件 TTS（`plugin-tts` / `tts_settings`），未配置插件时优雅降级至系统 Web Speech；复习页支持快捷键 `R` 重播、语速切换，调度设置支持「正面自动朗读 / 翻面自动朗读」。

### ③ AI 制卡可控化 + 去重 & AI 助手薄弱点诊断联动

- **AI 制卡可控化与去重**：生成前支持目标卡组、粒度（精简/标准/深度）、题型多选、考察风格与补充要求；生成后自动与目标卡组及子树已有闪卡比对，标出「全新 / 高度相似 / 重复」，相似卡展开原卡（含当前 FSRS 稳定度）对照并提供**「跳过」「合并补充到原卡（保留原 FSRS 记忆进度）」「仍作为新卡加入」**。
- **停靠式 AI 助手薄弱点诊断（三工具职责专一，零双轨写入）**：
  - 入口：闪卡总览/概况抽屉点「让 AI 诊断薄弱点」→ 调用现有 `sendToChat` 展开右侧唯一 `RightChatPanel` 发起诊断；
  - `flashcard_query`（已有，扩展 `scope: "diagnosis"`，`read`）：**只查数据**（真实保留率、水蛭卡、近 14 天错题与出处），纯展示折叠摘要；
  - `flashcard_prepare_practice`（唯一新增，`read`，仅 `{ title, cardIds }` 两个必填字段）：**只组临时练习队列**（校验 `cardIds` 真实存在，零写库），注册 `ToolCard` 渲染器提供「开始专练 N 张（不改排期）」按钮；
  - `flashcard_manage`（已有，`write`）：**唯一写入口**（拆卡、补对比卡、暂停原水蛭卡全走这里及 Tau 统一审批流），补齐 `FlashcardOperationRenderer` 展示变更结果与直达查看。

## 已确认边界与剩余待定取舍

- **已确认**：移除图片遮挡；AI 助手薄弱点诊断按「查（`flashcard_query`）/ 练（`flashcard_prepare_practice`）/ 写（`flashcard_manage`）」单一职责拆分，不设旁路提案写入。
- **剩余 3 个小取舍待确认**：
  1. **同源子卡存储模型**：继续零 SQL Schema 变更（多行独立 `flashcards` + `data.siblingGroupId`），还是引入父表？
  2. **AI 制卡去重引擎**：默认「本地题干归一化词面相似度 + 已开向量索引时叠加语义检索」，还是先做纯本地词面？
  3. **AI 制卡入库方式**：保持「生成后在弹窗内确认去重与合并再写入」，还是「全新卡直接入库、仅留撞题卡待处理」？
