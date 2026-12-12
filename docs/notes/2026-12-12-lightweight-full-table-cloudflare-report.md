# Cloudflare 公网三端轻量全表压测

2026-12-12（上海时间），`codex/tau-auto-sync`。从 `218561ab3` 开始，主测复验含 `cd2375f1a`、`915866844`，另以 `0300365fa` 进行三端暂停恢复补测。**101 / 104 张事实表有数据（97.12%），每端 282 行。A↔B、A↔iPhone 的 104 张表均为 0 差异。** 仍需关注手机写入的公网等待时间。

在 `https://sync.taunote.app` 使用本轮专属空间。两套 Electron 进程分别使用独立的 HOME 与应用目录。通过 USB 在 iPhone 16 安装独立签名的测试包（无共享 App Group，Rust release、opt-level=3，开启应用开发断言和 AI）。三端预装同一同步插件，按正式复制配置自动同步，轮询间隔 300 秒。测试驱动调用渲染端命令、主进程受管业务接口和手机原生入口。AI 消息、洞察、转写和发布历史用合成输入测试保存，不调用外部模型、实际发布或提交工单。音视频用远程地址建笔记，未播放。外部测试资料地址被隔离策略拦截，不计联网解析成功。未使用历史库，未做大附件或长周期回收。

## 主测结果

- A 开启前自动生成 `backup/before-incremental-sync.db`，`PRAGMA quick_check` 返回 `ok`。收到准备、远端检查、检查点上传、应用和资源同步进度，最终空闲且 WSS 已连接。真实配对码加入 B 用时 9,234 ms，手机 14,377 ms（含 USB 回执），两端都收到 `reading-manifest`、`downloading`、`installing`、`registering` 四阶段进度。公网回读 1 个压缩分片，SHA-256 正确，独立 zlib 解压后由 3,817 字节还原到 46,213 字节、25 行。
- 桌面 A 写入文章、项目、双向链接、剪藏、每日笔记、数据表与闪卡，B 写入日记、标签设置、漫步、日历组与会话组。两端暂停同步后分别编辑同一卡片的开头和结尾，向同一白板添加图形和富文本，并给同一闪卡不同评分。恢复后首尾标记和原文完整、双方节点共存、两笔评分保留。两张卡片批量改标签并置顶，对端读到后批量删除，最终无残行。断开 B 的同步网络连接，观察到 reconnecting，两侧各写一张卡，恢复后 22.3 秒内互相读到。手机有 hidden / visible 切换记录，恢复后读到离线卡片。
- 真机创建待办组、任务、笔记关联、每日重复、完成及跳过例外，绑定任务完成 5 分钟专注，桌面收到会话和日历映射。桌面补充日程、正文任务及重复实例排期。插件 KV 双向可读，手机和桌面事件适配器均收到 `origin.kind === "sync"` 的实体、记录事件。
- AI 的两棵会话树都可独立重建。桌面与手机从同一会话追加的两条分支均保留。共 18 行记录，2 个头部、15 条常规消息均内联，只有 1 条 66,890 字节的消息外置。最终 `resource_blobs` 共 7 行，含 PDF、TXT、PNG 各 1 行，手机删除会话的归档材料 3 行，超限消息 1 行。普通消息新增小对象为 0。各端当前选中分支可以不同，同一会话列表的本机消息数曾显示 3 / 4 / 4，分支树中 10 条消息三端齐全。
- 默认 on-demand 下 B 已收到图片引用且没有本地文件回执，显式解析 68 字节 PNG 用时 1,269 ms，iPhone 用时 2,192 ms，两端文件的 SHA-256 均与源文件一致。PDF 在 B 被后台索引提前读取。诊断摘要取 128 个事件，未检出测试凭据、空间名、地址、路径或所测正文片段。按真实 4,000 字符上限调用本地反馈生成器，超长输入截断并带省略标记，结果 3,535 字符，保留用户补充空间。

## 公网时延与冷重开

从控制端发出业务写入到接收端只读查询首次看见唯一标签，WSS 已连接，未手动触发同步。按最近秩计算 P95。9 次合计中位 / P95 为 **11,954 / 52,336 ms**。其中桌面互传 7 次为 **10,346 / 16,093 ms**。手机两次均为发出方向，包含 USB 调用和后台排队，样本不足以推算稳定性能。

| 方向           | 各次耗时（ms）                 |
| -------------- | ------------------------------ |
| A → B          | 11,954、15,951、16,093、10,346 |
| B → A          | 9,248、9,431、8,237            |
| iPhone → A / B | 48,243、52,336                 |

三端空闲后结束旧进程，保留身份和资料库冷重开。通过首页设置隐藏今日漫步，控制无新业务写入。桌面数据库就绪取应用 `database-ready` 阶段计时，空闲耗时从发起启动到首次读到 idle、connected、无待发，包含观测开销。HTTP 只计同步域名，启动前后复制事件数均为 210。

| 端     | 数据库就绪 ms | 到空闲 ms | 同步 HTTP | PUT | 完整映像校验 |
| ------ | ------------: | --------: | --------: | --: | ------------ |
| A      |           441 |    35,377 |       265 |   0 | 命中         |
| B      |           585 |    32,840 |       263 |   0 | 命中         |
| iPhone |    未单独采样 |   153,034 |       328 |   0 | 桌面专用     |

## 缺陷与回归

- `cd2375f1a` 修复正常退出未关闭主库、业务事件临时对象阻断映像校验。修复前冷重开虽无 PUT，两台桌面均无校验命中。修复后退出等待关库，仅接受由空临时库安装且结构未变的事件对象。回归覆盖退出取消与重试、额外临时视图和等长库外改写。
- `915866844` 修复纯接收只推进白板文档修订的问题。修复前冷开审计在 B 检出文档修订 5、页面缓存 4，回归用例也复现 3 对 2。修复后旧缓存重开恢复到 5，B 保持租约接收 A 新编辑后文档和页面均为 7，保留来源时间，无额外编辑事件。最终再次冷重开并重审。
- `0300365fa` 修复 iPhone 暂停报 `REPLICA_BACKGROUND_CLOSE_FAILED`。WebKit 终止 Worker 后可能短暂持有 OPFS 文件句柄，导致删除规划目录报 `NoModificationAllowedError`。仅对这一占用错误做有限重试，持续占用和权限错误仍上报。真机断网时已复验暂停。允许联网后重新配对，暂停期间新建一张卡，两台桌面均未提前收到。恢复后 A、B 各收到一次，手机回到空闲并再次成功暂停，残留规划目录为 0。期间一次 USB 读状态超时，重读成功。补测新库无历史版本，两组 104 张表对账、元数据核对和单卡当前正文重放均通过，数据与耗时不并入主测。
- 复制包、桌面和移动端类型检查，数据库、白板、桌面启动与插件进程边界检查通过。退出与事件 48 个用例、登记和冷开 2 个用例、白板 10 个用例、移动端生命周期与调度 9 个用例通过。跳过的环境门控用例未计入。

## 快照与逐表审计

桌面用 SQLite 一致性备份，手机用原生冻结接口并复核 USB 导出摘要。审计以只读不可变方式打开文件，前后 SHA-256 不变，三份 quick_check 通过，外键错误为 0。按 `packages/db-schema/src/main-replication.ts` 的声明对 175 张表分类，按 `(scope ?? "fact") === "fact"` 筛选出 104 张，与 `replication-baseline.json` 的事实表集合一致。按稳定身份、外键重映射和事实字段比较。本机编号、路径和投影列单独处理。每组对账核对 286 个逻辑身份、1,266 个字段和 269 个引用。未用运行时的空闲状态作为一致性判据。

独立重放每端 29 篇当前正文、8 个历史版本、2 份白板。校验 2 个页面映射和 1 条白板实体关系。热力图 PN-Counter 按日期和对象在各端独立去重，再按本机 actor 核对，分别得到 49、24、10，共 4 个日桶、合计 83，逐桶一致。`operation` 明细为 52 / 28 / 14 条，归属各自本机且两两无交集。三端各自产生 111 / 61 / 38 条复制事件。`weread_config`、`document_history_*` 属于本机范围。

覆盖按新库最终非空并完成三端对账计，含初始化和业务联动产生的行。3 张空表不计入覆盖，均保留在对账清单中。

- `collaboration_bindings` 需要向独立在线协作服务发布共享正文，本轮只授权同步服务。
- `content_history_retirements` 需要历史版本进入回收退役阶段，轻量新库无到期版本。
- `weread_notebook` 保留旧微信读书笔记本材料。当前摘录入口写入 `excerpt`，未找到在新库创建旧笔记本的生产写入路径。

| 同步事实表                     | 每端行数 | A↔B 差异 | A↔iPhone 差异 |
| ------------------------------ | -------: | -------: | ------------: |
| `articles`                     |        1 |        0 |             0 |
| `audio_note_entries`           |        1 |        0 |             0 |
| `audio_note_sources`           |        1 |        0 |             0 |
| `calendar`                     |        4 |        0 |             0 |
| `calendar_event_exception`     |        1 |        0 |             0 |
| `calendar_event_note_link`     |        1 |        0 |             0 |
| `calendar_event_records`       |        5 |        0 |             0 |
| `calendar_event_recurrence`    |        1 |        0 |             0 |
| `calendar_group`               |        3 |        0 |             0 |
| `cards`                        |       19 |        0 |             0 |
| `chat_group`                   |        1 |        0 |             0 |
| `chat_session`                 |        2 |        0 |             0 |
| `chat_session_file_archives`   |        1 |        0 |             0 |
| `chat_session_records`         |       18 |        0 |             0 |
| `collaboration_bindings`       |        0 |        0 |             0 |
| `compose_boards`               |        1 |        0 |             0 |
| `content_ai_insights`          |        1 |        0 |             0 |
| `content_ai_meta`              |        1 |        0 |             0 |
| `content_document_states`      |       29 |        0 |             0 |
| `content_documents`            |       29 |        0 |             0 |
| `content_history_resources`    |        8 |        0 |             0 |
| `content_history_retirements`  |        0 |        0 |             0 |
| `content_history_versions`     |        8 |        0 |             0 |
| `content_import_origins`       |        1 |        0 |             0 |
| `content_links`                |        1 |        0 |             0 |
| `contents`                     |       29 |        0 |             0 |
| `daily_notes`                  |        1 |        0 |             0 |
| `data_table_queries`           |        1 |        0 |             0 |
| `data_table_views`             |        2 |        0 |             0 |
| `data_tables`                  |        2 |        0 |             0 |
| `database_item`                |        2 |        0 |             0 |
| `diary_entries`                |        1 |        0 |             0 |
| `diary_segments`               |        2 |        0 |             0 |
| `diary_tag_settings`           |        3 |        0 |             0 |
| `doc_task_calendar_link`       |        1 |        0 |             0 |
| `doc_task_group_names`         |        1 |        0 |             0 |
| `doc_task_settings`            |        1 |        0 |             0 |
| `ebook_annotations`            |        1 |        0 |             0 |
| `ebook_bookmarks`              |        1 |        0 |             0 |
| `ebooks`                       |        1 |        0 |             0 |
| `entity_identities`            |        5 |        0 |             0 |
| `entity_lineage`               |        1 |        0 |             0 |
| `excerpt`                      |        1 |        0 |             0 |
| `excerpt_provider`             |        1 |        0 |             0 |
| `flashcard_decks`              |        1 |        0 |             0 |
| `flashcard_references`         |        1 |        0 |             0 |
| `flashcard_reviews`            |        2 |        0 |             0 |
| `flashcards`                   |        1 |        0 |             0 |
| `home_panel_layout`            |        1 |        0 |             0 |
| `item_reminder`                |        1 |        0 |             0 |
| `knowledge_ai_insights`        |        1 |        0 |             0 |
| `library_identity`             |        1 |        0 |             0 |
| `operation_daily_actor_counts` |        4 |        0 |             0 |
| `pdf_annotations`              |        1 |        0 |             0 |
| `pdf_bookmarks`                |        1 |        0 |             0 |
| `pdfs`                         |        1 |        0 |             0 |
| `plugin_create_receipts`       |        1 |        0 |             0 |
| `plugin_element_resources`     |        1 |        0 |             0 |
| `plugin_entities`              |        2 |        0 |             0 |
| `plugin_entity_kinds`          |        1 |        0 |             0 |
| `plugin_kv`                    |        2 |        0 |             0 |
| `plugin_links`                 |        1 |        0 |             0 |
| `plugin_operations`            |        1 |        0 |             0 |
| `plugin_records`               |        1 |        0 |             0 |
| `pomodoro_calendar_mapping`    |        1 |        0 |             0 |
| `pomodoro_presets`             |        1 |        0 |             0 |
| `pomodoro_sessions`            |        1 |        0 |             0 |
| `project`                      |        1 |        0 |             0 |
| `project_item`                 |        1 |        0 |             0 |
| `publish_history`              |        1 |        0 |             0 |
| `publish_selections`           |        1 |        0 |             0 |
| `recovery_record_parts`        |        1 |        0 |             0 |
| `recovery_records`             |        1 |        0 |             0 |
| `resource_blobs`               |        7 |        0 |             0 |
| `resource_sync_blacklist`      |        1 |        0 |             0 |
| `statistic`                    |        3 |        0 |             0 |
| `task_assistant_operation`     |        4 |        0 |             0 |
| `todo_group`                   |        6 |        0 |             0 |
| `todo_item`                    |        3 |        0 |             0 |
| `todo_note_link`               |        1 |        0 |             0 |
| `todo_occurrence_override`     |        2 |        0 |             0 |
| `todo_recurrence_history`      |        1 |        0 |             0 |
| `todo_schedule_occurrence`     |        1 |        0 |             0 |
| `transcriptions`               |        1 |        0 |             0 |
| `vibe_learning_project`        |        1 |        0 |             0 |
| `vibe_learning_resources`      |        1 |        0 |             0 |
| `video_note_item`              |        1 |        0 |             0 |
| `video_notes`                  |        1 |        0 |             0 |
| `vl_note`                      |        1 |        0 |             0 |
| `vl_quiz_item`                 |        1 |        0 |             0 |
| `vl_quiz_record`               |        1 |        0 |             0 |
| `vl_quiz_set`                  |        1 |        0 |             0 |
| `walk_daily_decks`             |        1 |        0 |             0 |
| `walk_visits`                  |        1 |        0 |             0 |
| `web_clip`                     |        1 |        0 |             0 |
| `web_link`                     |        1 |        0 |             0 |
| `web_note`                     |        1 |        0 |             0 |
| `web_page`                     |        1 |        0 |             0 |
| `web_view_preference`          |        1 |        0 |             0 |
| `weread_notebook`              |        0 |        0 |             0 |
| `white_board_contents`         |        2 |        0 |             0 |
| `white_boards`                 |        1 |        0 |             0 |
| `whiteboard_documents`         |        2 |        0 |             0 |
| `workspace_preferences`        |        2 |        0 |             0 |

## 清理

两轮分别使用独立的 48 字节随机凭据，均只授权本轮测试空间。停止隔离桌面及控制进程，清除测试包专用同步登记，卸载手机测试包并按 Bundle ID 复查。主测与补测分别删除 318、23 个云端对象。临时部署仅能清理本空间的鉴权接口，删除 636、46 条变更及对应游标下界。两轮均复查对象、变更、读写租约、回收队列、连接和 R2 前缀为空。恢复测试前 Worker 版本及 Secret 配置，两份旧凭据访问均返回 401，`/healthz`、`/readyz` 均返回 200。

隔离桌面的 Electron Local Storage 数据库日志中存在插件配置的凭据副本。启动和应用运行日志、脱敏诊断及本报告未检出凭据。隔离配置、数据库、快照和临时构建已清除。
