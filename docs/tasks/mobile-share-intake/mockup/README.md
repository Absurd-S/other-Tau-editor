# 移动端 OS 系统分享入口 · 交互设计稿

模块化静态 HTML/CSS/JS 高保真交互原型，直接引用仓库 `packages/themes/src/tokens.css`（并自带同名 fallback）。

## 预览方式

在仓库根目录启动本地静态服务后用浏览器打开：

```bash
python3 -m http.server 4174
# 浏览器访问：http://localhost:4174/docs/tasks/mobile-share-intake/mockup/
```

## 可交互体验项

1. **5 大分享场景**：`文字 / 转发`、`网页链接`、`单图 / 多图`、`文件 / Markdown`、`iOS 扩展 & 异常态`。
2. **双平台视角**：切换 `Android`（系统 Sharesheet → 主 App 底部 Sheet）与 `iOS`（系统 Share Sheet → 原生轻量扩展卡 / 唤起主 App Sheet）。
3. **版本切换**：切换 `满血版 (AI)` 与 `iOS 非满血 (无 AI)`，观察「交给 AI 整理 / 识图」入口彻底消失，仅保留核心本地归档能力。
4. **真实主题切换**：支持 `暖纸浅色 (Paper)` 与 `深色模式 (Dark)`。
5. **完整闭环**：从外部应用触发系统分享 → 点选 Tau → 切换去向（卡片 / 日记 / 待办 / 文章）→ 编辑批注、增删彩色标签、移除单张图片 → 保存落库 → 弹出带「查看」的 Toast 并进入真实落库预览。
