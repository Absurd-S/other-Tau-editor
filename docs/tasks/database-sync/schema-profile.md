# 主库复制范围与一次性整理草案

阅读入口：[任务总览](README.md)。本清单基于通用复制实现前的 113 张非系统表，并补入主库正文协同检查点；不包含视图、索引、虚拟索引、独立本机日志库和外部文件。当前schema52主库共 166 张表、171 个命名索引，新增的复制元数据（含本机原生捕获配置／批次／分片、兼容规则见证、未知状态保留盒、已知引用投影及设备水位／退役原件、本机缓存台账、滚动接纳见证、可重建的原包覆盖索引及本机回收参与状态）、本机正文意图／缓存确认、周期投影回执及日程来源回执不属于用户事实；`recovery_records`／`recovery_record_parts` 原始恢复材料参与复制，原编号只作来源证据，`operation_recovery` 保存原始活动包的时间及统计主体。`local_recovery_records`／`local_recovery_record_parts` 复用同一格式保全插件迁移前的私有原行，仅留本机。资源清单 `resource_blobs` 参与复制，本机就绪路径 `resource_local_files` 留本机，资源字节仍是独立文件。用户日程的规范记录另存于 `calendar_event_records`，相邻calendar-records声明自动装配为日程权威，读取事件与自动映射为本机投影。定义见 [复制架构](/docs/architecture/database-replication.md) 与 [正文存储](/docs/architecture/content-storage.md#标题与冷写意图)。模拟始终使用隔离副本，原资料库未写入。

这是覆盖全部表名的方案盘点，不是已经可编译的完整字段 profile。B2 仍需把每列、UNIQUE、CHECK、JSON／多态引用、触发器和所有实际生产者落实为同源声明与迁移；未核验项必须阻止正式启用，不能因为表在文档里出现就当作接线完成。

代码声明已开始落在对应 SQL 旁的 `.replication.ts`，由 schema 构建自动收集。待办／日历首批声明覆盖目录、父子树、正文引用、重复规则、完成槽位、历史分段／例外、日历时间与提醒多态拥有者；系统目录采用可选槽位；周期四表的规范权威、双端普通生产者和共同旧准备已接管，待办／规范日程五表也已接管，正文任务日程及番茄钟历史也已接管，执行计时留在本机。表级盘点不等于全库接线完成，实际审计保存在 `output/replica-business/main-policy-readiness.json`，启用门禁拒绝不完整清单。新增未分类表、声明对应表消失与空扫描的行为验证通过，不能把门禁本身当作同步功能已完成。

当前主库全部表已分类，余项与逐项阻塞只维护在[执行台账](pending-plan.md)。插件记录／实体／关联已接通通用声明、稳定引用、资源与两端实际生产者；旧meta／data及产品已有恢复快照由插件回调迁移，宿主只保全原行和原子接纳。创建回执已接管类型化请求参数、目标出生与单调退役；操作历史的跨端手动恢复已复用共同SQL快照、声明与来源执行日志。旧profile／未确认队列、真实全库产品与平台总验收仍是独立关口，正式门禁保持关闭。

## 范围标记

| 标记 | 含义                                                               |
| ---- | ------------------------------------------------------------------ |
| F    | 用户事实，参与复制；可含通用标量、集合、引用、不可变事件等类型     |
| C    | 协同权威状态，使用共用协同 codec；其物理投影不重复参与竞争         |
| P    | 可由保留事实确定重建的投影；不复制两端最终数值                     |
| L    | 本机／运行时／安全状态，留在设备上；保留现有数据，不因不复制而删除 |
| M    | 一张表中混合多类字段，或存量需拆出权威与本机部分；逐字段处理       |

不按 `config`、`meta`、`cache` 字样盲目分类。AI 产物、历史快照、随机抽取结果可能无法从现状重建，不能当作缓存。下表中的特殊处理是待实施要求。

## 逐表清单

| 表                                     | 范围 | 复制事实或一次性整理重点                                                                                                                 |
| -------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `articles`                             | F    | 稳定行身份；正文引用；标签／链接类型；保留软删除语义                                                                                     |
| `calendar`                             | F    | 正文槽位、分组引用与排序；用户可见／归档／置顶状态保留                                                                                   |
| `calendar_event`                       | P    | 从规范日程和本机标记来源物化，接收不重放提醒或活动                                                                                       |
| `calendar_event_records`               | F    | 日程规范事实、时间原子组、单份备注正文持有，旧来源由共同准备证明                                                                         |
| `calendar_event_origins`               | P    | 本机manual／todo／pomodoro来源回执，无法证明的legacy原行保留并报告                                                                       |
| `calendar_group`                       | F    | 父引用与排序；系统组用声明的逻辑键，不能两端各造一组                                                                                     |
| `cards`                                | F    | 稳定行身份、正文引用、标签和置顶                                                                                                         |
| `chat_group`                           | F    | 父引用、名称与用户排序                                                                                                                   |
| `chat_session`                         | M    | 会话身份／标题／分组／归档为事实；消息在外部文件；session_file、cwd 解析成本机定位，message_count 从消息派生                             |
| `chat_session_records`                 | F    | 原始JSONL、文件头和逐条原字节的内容寻址索引；载荷、附件与同会话历史均声明引用，旧路径附件的快照保留历史字节未验证标记                    |
| `chat_session_file_archives`           | F    | 已退出执行队列的文件事务原日志及原件资源外键；会话地址仅作历史证据，目录删除不释放原字节                                                 |
| `collaboration_bindings`               | M    | 外部共享文档绑定可保留；正文引用映射；凭据／本机连接不复制，不能创建第二权威                                                             |
| `compose_boards`                       | F    | 正文／页面引用、用户意图与 dismissed 状态                                                                                                |
| `content_ai_insights`                  | F    | 保存 AI 产物；源摘要／结果／模型／版本组成一致记录，不按本机缓存丢弃                                                                     |
| `content_ai_meta`                      | F    | 保存已生成 meta 与模型／摘要对应关系，不能误认为一定可重建                                                                               |
| `content_contract_definitions`         | M    | 完整协同状态内字典可重建；旧字典可能是唯一材料，基线准备前保留并阻止投影接管，摘要冲突仍拒绝                                             |
| `content_document_block_counts`        | P    | 从已接纳正文与契约维护计数规则／投影，不按末次写覆盖                                                                                     |
| `content_document_blocks`              | M    | 已建立权威协同状态后为投影；旧分块可能是唯一当前正文，基线准备前不能直接清理                                                             |
| `content_document_node_blocks`         | P    | 节点到块索引从同源正文重建                                                                                                               |
| `content_document_states`              | C    | 两端复用完整Yjs状态、稳定引用／资源codec与发布屏障；未归档输入保留原件并等待共同准备                                                     |
| `content_documents`                    | M    | document_id／协议／契约身份保留；本机 content_id 重映射；投影 revision 与迁移回执按本机职责整理                                          |
| `content_entity_relations`             | P    | 从正文规范引用重建，目标使用稳定身份；不单独合并两份关系投影                                                                             |
| `content_history_versions`             | F    | 既有历史；id 绑定 document_id/version_key，前序及撤销按身份引用，sequence 为本机投影                                                     |
| `content_history_resources`            | F    | 封口版本的原载荷／回放摘要、规范资源依赖及未知旧路径摘要；父版本删除时释放；来源、移动归档／预览／恢复沿共同依据核验，复制退役保留原载荷 |
| `content_document_history_receipts`    | L    | 本机历史已覆盖的检查点水位；不作为跨端事实                                                                                               |
| `content_links`                        | F    | 用户正文关联；补显式 PK，使用全局端点规范化无向边，再转本机端点顺序                                                                      |
| `content_pending_releases`             | L    | 本机延迟释放工作，不把本机待 GC 变成全球用户删除                                                                                         |
| `contents`                             | M    | 创建／更新时间与正文归属保留；content、count、ref_count为共同Yjs状态与持有声明的投影                                                     |
| `daily_notes`                          | F    | 保留现有独立记录身份和正文持有，不按同日擅自去重                                                                                         |
| `data_change_log`                      | L    | 本机订阅游标／通知，接收成功后产生自己的变化记录，不复制来源 seq                                                                         |
| `data_change_state`                    | L    | 本机通知清理水位与保留配置，不作共享业务事实                                                                                             |
| `data_table_pending_releases`          | L    | 本机延迟释放；不作为表格全局墓碑                                                                                                         |
| `data_table_queries`                   | M    | 查询定义为完整程序事实，不猜代码数字；table_id为类型化拥有者，本机修订由来源触发器与接收投影推进                                         |
| `data_table_views`                     | F    | 表引用为稳定身份；视图类型与配置整体竞争，列／行使用表内稳定字符串身份，排序为事实                                                       |
| `data_tables`                          | M    | 共同字段规则供双端codec；行列／换型／顺序增量合并，正文与历史资源耐久保留、关联目标重映射；active_view留本机                             |
| `database_item`                        | F    | 共享project编号池、描述契约／原件、data_table_id持有、查询／视图及动态表生命周期                                                         |
| `diary_entries`                        | M    | 日期自然身份、类型／日期原子组及word_count投影；兼容正文别名不重复持有，旧正文与图片沿共同准备接管                                       |
| `diary_segments`                       | F    | 独立片段身份、日记／正文持有及原子引用；空日期保留以接纳离线追加                                                                         |
| `diary_tag_settings`                   | F    | 用户标签颜色与排序；自然键重命名按语义迁移                                                                                               |
| `doc_task_calendar_link`               | M    | 日程自然身份与正文编号／出生时间引用、task／series快照已声明；规范日程引用、正文出生与系列／原日期整体校验；来源任务可在原正文中退役     |
| `doc_task_group_names`                 | F    | 活跃名称／出生弱引用与正文稳定分组绑定已接管；真实7条旧别名缺原分组出生，原行保留并阻止完整基线                                          |
| `doc_task_settings`                    | F    | 正文／task／kind逻辑槽位、允许退役待办及原子回执；转出实体／原文关联稳定来源去重，排除／转出与日程副作用同事务                           |
| `document_history_entries`             | L    | 本机待归档操作原件，统一捕获依赖；沿稳定版本身份归档，未完成时阻止正文发布，保留原行                                                     |
| `document_history_payloads`            | L    | 与本机entries配套的原分片；稳定归档及资源依据核验前保留，不作为第二套跨端历史                                                            |
| `document_task_identities`             | M    | 本机读取身份分批保全旧part／task来源；两端新建／拆分／复制由正文生产者补齐task_id，原权威结构与错误材料保留                              |
| `document_task_projection_errors`      | P    | 本机对当前正文的投影诊断，可重算；不成为全球错误状态                                                                                     |
| `document_task_projection_state`       | L    | 本机扫描水位、ready／epoch；接收后按本机投影进度推进                                                                                     |
| `entity_identities`                    | M    | 同对象可保留并发名称；local_id按生命期映射，来源删除退役已观察名称                                                                       |
| `entity_lineage`                       | F    | 类型化来源／目标及关系为逻辑键，端点弱引用、删除不级联；无法核验旧归属时保留原行证据                                                     |
| `excerpt`                              | F    | 摘录／备注／锚点／来源和软删除；外部来源键按类型保留                                                                                     |
| `excerpt_provider`                     | F    | 已保存的来源标签元信息，未知来源仍可读，不以本机是否安装扩展丢弃                                                                         |
| `flashcard_decks`                      | F    | 牌组配置、排序与meta完整原子保留；实际普通／插件入口没有隐式宿主来源引用                                                                 |
| `flashcard_references`                 | F    | 闪卡与正文持有；自定义参考沿共同正文／历史／附件及后台发布管道，事务故障与跨端释放已验证                                                 |
| `flashcard_reviews`                    | F    | 稳定评分与当时结果；版本1从封存起点重算，旧评分保留，复习及本人最新撤销受合并历史保护                                                    |
| `flashcards`                           | M    | 完整题目快照复用内联契约／资源校验；字典与题面共同竞争，旧文本原行保全，排期／摘要为共同投影                                             |
| `home_panel_layout`                    | F    | 用户面板顺序与隐藏参与同步，不误当本机布局尺寸                                                                                           |
| `item_reminder`                        | F    | owner 类型化引用 + offset 的成员键，删除后允许按集合规则重新添加                                                                         |
| `knowledge_ai_insights`                | F    | AI 生成产物与来源／成员／模型保留；members／parent／project 引用需声明                                                                   |
| `library_identity`                     | M    | source 与共同基线是共享身份；本机确认进度／恢复分支不能盲目照抄另一设备                                                                  |
| `migration_meta`                       | L    | 本机迁移／分配器信息；只由正常迁移维护，不能远端写入序列状态                                                                             |
| `operation`                            | F    | 不可变活动事件，稳定事件键；目标类型与全局引用一同保存，接收不产生第二次活动                                                             |
| `operation_recovery`                   | F    | 原始活动包引用、时间与统计主体；两端准备、共同分片及同来源／业务角色准入，跨版本队列迁移留全局门禁                                       |
| `operation_daily_counts`               | P    | 从保留活动重算；远端旧日期到达须失效旧物化水位，按稳定目标身份聚合                                                                       |
| `pdf_annotations`                      | F    | PDF拥有者与载荷原子组、稳定恢复键、逐条内联笔记及截图资源已接管；旧行准备见执行台账                                                      |
| `pdf_bookmarks`                        | F    | PDF 引用和用户书签载荷，保留稳定成员身份                                                                                                 |
| `pdfs`                                 | M    | 元信息、标签、批注归属与阅读进度保留；托管资源规范引用；页数与封面留本机，file_path 的本机解析不作跨端文件地址                           |
| `plugin_create_receipts`               | M    | 请求参数按SDK公开引用转换，目标与出生共同保留；退役单调合并，重复请求只读原结果，不重新执行创建                                          |
| `plugin_element_resources`             | F    | 库内保存的是节点资源字段声明，按plugin/type自然身份保留；声明与修订整体更新，不作为插件安装或执行授权                                    |
| `plugin_entities`                      | F    | plugin/kind/key逻辑身份并持有正文；插件声明meta类型和旧值迁移，已有恢复快照共用回调；停用后仍保留声明                                    |
| `plugin_entity_kinds`                  | F    | 保留用于解释既有插件实体的元信息；安装状态与执行权限另留本机                                                                             |
| `plugin_kv`                            | F    | SDK工作区私有值按plugin/key自然身份复制，值与修订整体更新；不猜JSON内编号，密钥由独立宿主密钥服务保存                                    |
| `plugin_links`                         | F    | 起点／目标是有类型稳定引用，role／data／排序保留；不全局替换数字                                                                         |
| `plugin_operations`                    | M    | 公开快照依SQL声明转换引用／正文／资源；跨端手动恢复使用接收端新凭据，来源执行日志保留且不自动执行                                        |
| `plugin_records`                       | F    | 宿主不透明记录ID；归属／集合／data／声明及创建／修订整体竞争，orphaned_time留本机；插件声明引用／资源并迁移旧值                          |
| `plugin_ref_grants`                    | L    | 本机授权安全事实，不因收到另一设备数据而授予本机插件额外权限                                                                             |
| `pomodoro_calendar_mapping`            | F    | 历史会话与规范日程的类型化来源事实；读取端不再次生成                                                                                     |
| `pomodoro_presets`                     | F    | 用户预设、归档与排序                                                                                                                     |
| `pomodoro_sessions`                    | M    | 已完成会话、暂停与绑定是事实；进行中计时执行权留来源设备，远端不自动启动第二个计时器                                                     |
| `project`                              | F    | 共享project编号池、描述契约／原件、树根顺序引用、归档／置顶及一致打开进度                                                                |
| `project_item`                         | F    | 树关系与排序沿共同记录集合合并；正文／白板／多媒体引用分型，正文标题为动态投影，其余名称保留事实                                         |
| `publish_history`                      | F    | 新账目按目标摘要／输出路径定位并声明来源弱引用；旧无目标账目原值保留，远端清理仅依据本机目标release状态                                  |
| `publish_selections`                   | F    | 用户发布选择和目标路径规则，content_type/content_id 是类型化引用                                                                         |
| `resource_sync_blacklist`              | F    | 库内逻辑文件名为用户排除槽位，核验原件后映射resource_id；两端字节管道遵循，未知旧项保留NULL                                              |
| `resource_blobs`                       | F    | 不可变分片清单和内容身份；字节由文件端口传输，原文件名及本机路径不参与身份                                                               |
| `resource_local_files`                 | L    | 本机完整校验后的就绪路径，不作为其他端已就绪的依据                                                                                       |
| `schema_meta`                          | L    | 本机实际结构元信息；通过 app 迁移更新，不由复制包当作 DDL 写入                                                                           |
| `statistic`                            | F    | 历史日统计快照可能无法由今天的数据恢复，保留记录，不当作可清空缓存                                                                       |
| `task_assistant_content_pin`           | L    | 同库出生匹配pin计入正文持有，本机保留不传播                                                                                              |
| `task_assistant_operation`             | M    | SQLite快照、任务身份及幂等沿通用声明转换；未完成操作只由来源执行，手动恢复允许跨端                                                       |
| `todo_calendar_mapping`                | P    | 本机自动标记来源；未知旧来源保留并报告，不将用户日程降级为缓存                                                                           |
| `todo_group`                           | F    | 分组、排序、归档与系统组逻辑身份                                                                                                         |
| `todo_item`                            | F    | 目录／父子／标签／状态、描述正文持有；普通生产者、截止／周期安排与本机自动标记已接管                                                     |
| `todo_note_link`                       | F    | 待办／正文关系、标题与排序                                                                                                               |
| `todo_occurrence_override`             | F    | 稳定待办生命期／series／日期键；完成组与改期独立合并，双端完成／跳过／撤销沿原事务                                                       |
| `todo_recurrence`                      | P    | 本机当前规则，按历史与日期上下文投影；孤立旧规则原行保留并报告缺口                                                                       |
| `todo_recurrence_completion`           | P    | 从规范例外投影完成／跳过及记录创建时间，不成为竞争事实                                                                                   |
| `todo_recurrence_history`              | F    | 待办出生复合引用、生效日逻辑槽位、完整规则codec及来源时间，双端普通入口与共同旧行准备                                                    |
| `todo_schedule_occurrence`             | F    | 规范日程和系列稳定引用、原日期原子组；共同校验目标待办及出生，拒绝串绑                                                                   |
| `transcriptions`                       | M    | 文本、分段、词级时间、语言和模型为事实；来源资源化并类型化宿主引用；旧API借用ref_count留本机，不相加                                     |
| `vibe_learning_project`                | F    | 共享project编号池、描述契约／原件、原子打开状态及共同会话删除；旧学习原件保留待资源组接管                                                |
| `vibe_learning_resources`              | M    | 原件和转换文件沿共同资源管道；笔记来源为正文持有，材料／来源地址类型化，缩略图与转录原值保全；索引与路径留本机                           |
| `video_note_item`                      | F    | 视频笔记／正文引用与标题，稳定条目身份                                                                                                   |
| `video_notes`                          | F    | 元信息、说明、转录、摘要、亮点与洞察均为保存资料；AI 产物不是随意丢弃的缓存                                                              |
| `vl_note`                              | F    | 学习项目拥有者及正文持有；普通创建／生成／改名／删除进入原捕获，正文、历史与资源复用共同管道                                             |
| `vl_quiz_item`                         | F    | 复用完整题目快照和双端共同旧内联准备；题面／补充说明字典与资源一体保存，题型／答案不跨版本拼接                                           |
| `vl_quiz_record`                       | F    | 项目／题集／成绩／答案／时间整体保存，itemId为弱引用；五类作答为文字／选项／布尔值，不解释其文字为资源地址                               |
| `vl_quiz_set`                          | F    | 项目与资料弱引用类型化；题集删除和项目级业务清理沿原事务保存，原转换材料独立保全                                                         |
| `walk_daily_decks`                     | F    | 自然日期键；items／游标／时间原子竞争，旧牌堆原JSON留底后清理失联项，基线绑定当前目标                                                    |
| `walk_visits`                          | F    | 多态弱目标、计数／时间／屏蔽；旧足迹原行留底后清理，首次基线绑定当前稳定身份                                                             |
| `web_clip`                             | F    | 正文持有及URL为原子对，标题可独立更新，网页拥有者删除时按共同持有规则释放                                                                |
| `web_link`                             | F    | 用户链接与来源类型                                                                                                                       |
| `web_note`                             | F    | 项目条目／正文引用与用户笔记                                                                                                             |
| `web_page`                             | F    | URL 自然身份、原始／自定义标题等保存元信息                                                                                               |
| `web_view_preference`                  | F    | 用户偏好的正文引用参与同步；与本机窗口尺寸区别处理                                                                                       |
| `weread_config`                        | L    | 已退役来源的配置原样保留，未知凭据不外传；本任务不借机删表                                                                               |
| `weread_notebook`                      | F    | 已退役业务的历史用户资料保留并可搬运；不要求恢复后台采集任务                                                                             |
| `white_board_content_pending_releases` | L    | 本机白板内容释放队列，不等于全局用户删除                                                                                                 |
| `white_board_contents`                 | M    | 有page_key的名称／快照由文档投影；无槽位旧SQL值原样竞争；img留本机，ref_count由共同拥有者派生                                            |
| `white_boards`                         | M    | 标签为集合；document_id绑定规范文档后投影标题／快照／页列表；旧目录保留有序类型化页引用及原快照，活动页留本机                            |
| `whiteboard_document_pages`            | P    | 从已接纳白板状态重建页面关系、可见性和顺序，保留稳定 page 身份                                                                           |
| `whiteboard_documents`                 | C    | 同代Yjs合并、跨代完整基线；资源不可变别名引用共同原件；board_id本机映射，revision／contracts／snapshot为投影                             |
| `whiteboard_entity_relations`          | P    | 从白板规范实体引用重建，校验目标存在，不猜本机编号                                                                                       |
| `workspace_preferences`                | F    | 按键声明隐藏功能集合，其余键保留原文本寄存器；按连接读取依赖刷新，合法并发清单不截断                                                     |

## 一次性整理的重点

### 身份与引用

现有整数主键保留本机地址，全局身份按 [存储契约](storage-contract.md) 处理。所有真实外键外，还要补齐以下常见位置：

- `operation`、`item_reminder`、`plugin_links` 等判别类型 + 对象编号。
- 项目树 children／parents／projects、学习资源列表、AI members 等 JSON 集合。
- 正文／白板／表格内部引用，以及撤销材料、活动载荷与外部 SDK 不透明引用。
- 日历系统组、插件逻辑 key、日期文档等自然逻辑唯一对象，不能因为物理 PK 不同而复制两份。

真实外键缺失不代表没有引用。声明与迁移先在临时旧库样本验证，再通过正常 app 升级应用；旧数据无法证明含义时保留并报告，不全局替数字或默默跳过。

### 事实、派生与运行状态

分离不是删除。派生表在转换前必须有完整事实来源；没有就先保留，不用“理论可计算”作数据丢失理由。`statistic`、`walk_daily_decks`、AI 生成结果、转录与用户历史尤需保留。

已完成的用户操作历史可以复制；正在执行的助理任务、计时器、撤销租约、阶段回执不应让远端自动继续执行。收到一个待办完成记录也不应重新调用一次“完成待办”的业务命令。数据安装与动作执行分开，避免重复提醒、发布或 AI 任务。

投影包括计数与统计算法的稳定身份口径。`operation_daily_counts` 已保存当地日期区间与时区，来源触发器和显式接收投影在同事务失效受影响日期，读取先按类型与本机目标地址去重，NULL 独立。稳定活动目标和历史生命期仍需接管，不能把当前数字地址当作共享身份，也不复制某台设备的最终 count；当前事实与门禁见 [复制架构](/docs/architecture/database-replication.md#元数据)。

### 插件自有数据

同步提供方与业务插件不是同一个角色。提供方永远只传字节；业务插件使用宿主现有的持久数据能力。普通标量／文档／引用使用标准 SDK 类型后直接获得同步。

任意 JSON 里偷藏的本机路径、密钥和编号无法自动推断。存量 SDK 存储需要一次性明确 workspace／device／secret 范围和引用 codec；插件负责声明与旧格式迁移，宿主只执行共同机制。完整约束见[业务插件与宿主](README.md#业务插件与宿主的约束)。未安装业务插件的数据仍保留，远端数据也不会替代本机执行授权。

### 删除与清理

用户删除产生稳定墓碑，设备缓存清理、孤儿扫描、引用归零与待释放队列不是同一件事。一个设备看不到所有远端持有者，不能把本机 `ref_count=0` 直接广播为全局删除。第一版保留规范内容、历史与未确认事件，先证明所有权和恢复，再设计全局 GC。

## 循环字段与旧材料保全

`pomodoro_presets` 的 `rounds`、`break_min`、`long_break_min`、`auto_advance` 以及 `pomodoro_sessions` 的 `cycle_id`、`cycle_round` 均由两端活跃循环生产者使用，当前schema保留这些列。普通准备与显式入口不再执行旧列删除；已有原始恢复记录、schema_meta证据、未知列及未确认队列原样保留。原先退役准备的消费者与退出边界见[结果记录](b2-results.md#循环字段生产者恢复后的准备边界)。完整旧profile和队列升级仍是独立全局任务。

## 覆盖与迁移验收

1. 从实际 schema 重新枚举，检查扫描非空、表名逐一且无重复；生产 profile 还需覆盖每列、触发器与非默认约束。
2. 每项 F／C／M 都能解释权威来源、身份、引用、合并、删除与升级；P 有重建样本，L 有不复制的具体原因。
3. 在带真实旧数据的临时库迁移，比较迁移前后可见资料、稳定引用、历史与保留材料；不是只比较行数。
4. 双端不同本机编号交换后，引用、排序与统计语义一致；不存在凭编号恰好存在就串绑另一对象。
5. 按 [数据库手册](/docs/guides/db-change-manual.md) 更新 schema 版本、保数据迁移、两端常量与 AI schema 文档并执行 build／check／prepare。

独立日志库、索引、资源与 AI 会话文件的范围另见 [正文、白板与文件](documents.md)。本清单不把主库外的数据排除出最终产品目标。
