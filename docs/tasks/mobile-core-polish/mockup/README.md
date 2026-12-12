# 移动端核心体验补强 · 可交互设计稿

零构建纯原生 HTML/CSS/JS 模块化原型，直接在浏览器打开即可体验。

## 预览方式

- 直接双击打开 `docs/tasks/mobile-core-polish/mockup/index.html`，或在仓库根目录运行：
  ```bash
  python3 -m http.server 8766 --directory docs/tasks/mobile-core-polish/mockup
  ```
  浏览器访问 `http://localhost:8766`。

## 顶部工作台能力

- **版本切换**：一键切换「完整版（含 AI）」与「iOS 非满血版（无 AI）」，实时核对底栏（✦ vs ＋）、顶栏新建入口与 AI 写笔记工具的编译期裁剪边界。
- **双主题切换**：暖纸浅色 / 烛光夜深色（对齐 `@tau/themes` 令牌）。
- **5 个可交互场景 + 子状态**：卡片标签筛选、文章标签筛选、搜索类型筛选与即时检索、AI 写卡片/日记工具、修复项目文章引用打开。

## 模块清单

| 文件               | 职责                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------ |
| `index.html`       | 工作台与手机外框 HTML 壳层（直接引用 `packages/themes/src/tokens.css`）                    |
| `tokens.css`       | 与 `packages/themes/src/tokens.css` 1:1 同步的独立服务兜底令牌                             |
| `base.css`         | 移动端尺度变量、工作台顶栏、手机外框、底部 Dock 与右侧说明栏                               |
| `components.css`   | 标签柔彩条、卡片/文章/项目行、搜索高亮与通用表单控件                                       |
| `sheets.css`       | 1:1 还原真实 `BottomSheet` / `ActionSheet` / `StructureTreeSheet` / `ToolDetailSheet` 样式 |
| `ai-tools.css`     | 1:1 还原真实 `ToolTimeline` / `ApprovalCard` / `ResultCard` / `ChatComposer` 样式          |
| `icons.js`         | 轻量线性 SVG 图标库                                                                        |
| `data.js`          | 真实知识库演示数据                                                                         |
| `scene-tags.js`    | 场景 1 & 2：卡片与文章柔彩层级标签筛选与 `BottomSheet` 标签抽屉                            |
| `scene-search.js`  | 场景 3：即时防抖检索、单行类型筛选条与关键词高亮                                           |
| `scene-ai.js`      | 场景 4：AI 写卡片/日记工具完整查看与纠正闭环（含 iOS 非满血隔离对照）                      |
| `scene-project.js` | 场景 5：项目文章引用打开修复（真实 `StructureTreeSheet` 与 `ActionSheet`）                 |
| `app.js`           | 状态管理、事件派发、场景与版本切换控制器                                                   |
