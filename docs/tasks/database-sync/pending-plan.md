# 同步主线执行计划与待接管台账

本台账记录交付顺序和销项状态；具体阻塞语义以各行链接的 SQL 相邻声明为准。盘点基线为 `7034527ee`，原有91项中已关闭pdf_bookmarks和pdf_annotations，剩余89项；部分已有局部实现和验证，不能据此视为从零未做。

## 当前纠偏阶段

**已完成：第一阶段架构瘦身，本批一次提交。** 移除独立准入JSON与共享回调，基线前互锁收敛至主库schema_meta且不阻止普通结构升级；撤回官网抢跑说明；零引用复核后退役早期探针，将现役验证工具迁出spikes；单表pending与独立全局上线门禁分开。已跑通宿主和缓存恢复保留。

第一阶段结束即按2a → 2b → 2c → 3 → 4／5 → 6／1 → 旧资料／队列统一迁移 → 全库总验收的顺序推进。第二阶段冻结宿主、崩溃状态机、文件锁与新磁盘协议扩建；功能提交必须实际减少pending，或完成明确的旧资料／主库外文件／总验收闭环。复用既有精简定向测试，大型多端压力及独立全库回放只在阶段关口执行。每轮报告关闭表名与数量变化、冗余收敛、定向验证及缺口、下一组具体表名。

中断前的PDF实现已从Git stash恢复到当前工作区，stash仍保留备份；书签与批注已完成表内闭环。实际schema已推进到38，148表／153索引；pdfs继续保留pending，普通全库门禁关闭。

## 完成情况总览

| 主线                 | 已完成或已验证                                                                                           | 剩余完成条件                                                               | 状态                           |
| -------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------ |
| 通用同步底座         | 共用引擎、相邻声明、字节提供方、捕获／队列／合并、故障与增量对账已有证据                                 | 完整现有资料的声明与生产者全部接入                                         | 内核阶段完成，全范围接线未完成 |
| 桌面正式宿主         | 普通登记恢复、统一连接、窗口提供方、耐久配对发布、原连接接管及设置启停／状态已接                         | 完整窗口／编辑会话、多库产品压力、全部资料准入与平台验收                   | 部分完成                       |
| 移动正式宿主         | WASM／Rust持久捕获、旧队列保护、普通登记恢复、独立基线／耐久发布、设置配对、普通切库及启停／状态已接     | 正向产品配对验证、完整AppShell／真机流程及全部资料准入                     | 部分完成                       |
| 旧资料与队列         | 旧主库隔离升级保全、已知缓存原位升级、完整原包、两端草稿接纳／去重、活动视图保护和关闭正文来源发现已验证 | 有见证工作区原件已恢复；缺见证旧包、旧profile、未确认复制日志及主库外资料  | 部分完成                       |
| 业务资料与历史／资源 | 正文／白板／表格、若干业务与附件已有局部多端原位接收及历史回放证据                                       | 下列各组的全部生产者、引用、历史和资源生命周期                             | 部分完成；按组销项             |
| 正式全库验收与交付   | 已有局部真实资料、规模及故障压力；分批相关检查通过                                                       | 完整真实全库、普通入口多端混合压力、全部资源原字节、平台矩阵与最终文档退役 | 未完成                         |

## 当前执行顺序

1. 已完成有原会话见证的工作区级旧缓存恢复：两端双正文实际恢复、COMMIT失败与重试、原件及历史独立对账见[证据](b2-results.md#工作区原件的原会话见证与跨端恢复)。该子项未关闭任何全范围pending声明。
2. 普通移动开库的已有登记恢复已接入并定向验证，见[证据](b2-results.md#正式移动宿主普通开库接入)。首次加入的原子基线、两端普通启停／配对装配已有定向证据；完整生命周期和真机验收继续保留缺口，主线转入资料生产者与旧材料接管。
3. 进入下表各资料组，按依赖串行推进。每组使用“调查真实消费者 → 实现／旧材料迁移 → 定向业务与故障验收 → 独立对账 → 更新条目并提交”的同一循环。
4. 完成全部资料后执行正式入口下的真实全库多端混合／规模／故障验收，以及最终平台、构建、文档和任务退役。各资料组的定向验收在组内完成。完整桌面构建已暴露x64包保留SQLite arm64预构建文件的产物检查失败；该全局打包缺口不能按渲染／Electron编译通过销项，见[构建证据](b2-results.md#pdf对话逐条原件与桌面登记准备)。

## 已完成子项：移动首次加入基线

- 调查已完成：共用检查点支持分页读取及空目标安装；现有移动首次基线只允许元数据create，缺少受限字节读取、原子业务基线安装和就绪通知。
- 已实现并定向验证：复用共同检查点解析与SQL安装规划，工作线程只请求所属资料库的检查点字节；原生以原水位、空事实及无旧复制材料复核，同事务安装事实、身份、分配水位和捕获。
- 定向验收已完成：非空／旧队列、坏清单／分页、并发及错误规划、语句／COMMIT失败、取消、崩溃／丢确认及重开；原件、当前事实、引用和两次实际SQL修改的历史已独立对账。证据见[首次加入](b2-results.md#移动首次加入的原子事实基线与原件保全)。这不等同普通产品配对、真实全库或合法容量边界验收。

## 已完成子项：普通移动后台作用域排空

- 已把原本分离的通知与宿主effect合为一个租约；通知订阅先于连接，新作用域等待旧订阅、迟到连接及在途字节调用排空。旧回调不能释放后继宿主，清理失败阻止并行创建。
- 5项定向行为、移动类型／生产前端构建和相关检查通过，见[后台租约证据](b2-results.md#普通移动后台作用域的串行排空)。本批不改主库或原队列，不涉及新的资料销项。
- 普通切库服务已接输入准备／复核、后台和本机请求排空以及统一IPC准入，并从实际AppShell调用；本机正文、快速收集和未成功收尾会话已有准备登记，多视图字段由共同绑定冲刷。定向证据见[切库屏障](b2-results.md#普通移动切库服务与本机正文准备)。下一步继续共享协作／录音等剩余真实消费者和普通启用／配对；完整AppShell／真机流程、全部生产者仍未完成。

## 紧接着的最小工作集

1. **已实现普通产品启停／配对装配；完整生命周期验收仍待闭环。** 两端登记请求与恢复已共用完整门禁；空目标已能随基线取得来源身份，旧登记附加代次发现，结构见证防止省略非空事实表，见[来源配对](b2-results.md#普通配对登记与空目标来源身份)。两端独立候选准备已排除默认用户事实，见[候选准备](b2-results.md#配对新库的独立候选与默认事实边界)；移动候选已通过受限工作线程与连接租约安装基线，7种场景及独立对账见[候选基线](b2-results.md#移动独立候选的原子基线与连接租约)。桌面候选亦已完成共同隔离规划和原子安装，12场景及既有增量保全见[桌面候选基线](b2-results.md#桌面独立候选的完整原子基线)；桌面耐久发布的13项契约及五处真实强杀后恢复也已通过，见[桌面发布](b2-results.md#桌面候选的耐久发布与死亡进程恢复)。
   两端发布均保留候选id为最终本机代次，按耐久归属恢复固定目标，正式标记最后提交，重开不再初始化旧候选。移动已补同卷完整目录落位、普通主库路径解析和旧整库覆盖互锁；4处真实SIGKILL及原生19项契约、独立原字节／捕获对账见[移动发布](b2-results.md#移动候选的耐久发布与统一路径)。两端设置已接共用耐久配对请求、保留／恢复和普通切库接纳，阶段故障及独立对账见[配对流程](b2-results.md#耐久配对请求与普通设置入口)。桌面普通开库入口已支持原连接、既有预编译／绑定语句和事务函数在首次启用时接入捕获，确认失败的原基线恢复及独立对账见[原连接接管](b2-results.md#桌面首次启用的既有连接与语句接管)。桌面普通设置已接启用、暂停／恢复与状态，以及旧整库文件租约互锁，见[桌面启停](b2-results.md#桌面普通启停状态与整库互锁)。移动准入与普通启停／状态已接，原生互锁、暂停离线队列、恢复丢回执及新暂停竞态的定向验证和独立对账见[移动启停](b2-results.md#移动普通启停状态与原生准入互锁)；完整AppShell、移动正向产品配对、实际编辑会话和真机仍未证明。普通LibraryCreation生成新id并在preparing重试分配新暂存目录的语义只适用于普通空库，不用于配对基线。

2. **IN_PROGRESS：批次2a的实际资源生产者与旧材料接管。** 普通启停装配已完成定向验证，继续进入资源／外部资料与来源生命周期的实际消费者调查和逐项闭环。完整产品启用依赖后续资料声明接管；两端完整窗口、AppShell、关闭／切库／重开和真机缺口继续保留，不以重复底座验收代替资料销项。
3. 按2a／2b／2c及后续资料组闭环实际生产者和旧材料，逐项取得销项证据；每组同时做必要业务、故障及独立对账，全部齐备后再做正式全库总验收。

共享协作消费者已核对：session_store独立于活动主库，原生project_content_snapshot在事务内校验library_identity来源，不符返回library；不能仅因前台manager是单例就判定跨库写入并销毁会话。共享输入、录音和完整产品验收尚未整体证明，继续保留具体缺口；本次核对不关闭pending。

## 处理批次

批次表示执行先后及依赖，不是日历交付承诺；2a／2b／2c属于共用能力和完整旧资料接管阶段。

| 批次 | 范围                               | 待闭环项 | 处理时间与依赖                                                                                                       |
| ---- | ---------------------------------- | -------: | -------------------------------------------------------------------------------------------------------------------- |
| 1    | 正式宿主与稳定身份                 |        2 | 普通登记、配对、启停装配已有定向证据；完整产品、多库、旧材料与平台验收仍未完成。                                     |
| 2a   | 资源、外部资料与来源生命周期       |       14 | 当前主线；先补共用资源与来源处理器，再随正文和业务接入逐项对账；缺原件的项目保留明确缺口。                           |
| 2b   | 正文、历史、关系与完整拥有者       |       22 | 紧接共用资源处理器；补实际生产者、持有／释放和旧历史接管。涉及“全部拥有者”的条目随后续业务接入回填，最终总对账销项。 |
| 2c   | 持久会话、助理、操作历史与本机边界 |        8 | 与完整旧资料接管同阶段推进，处理JSONL／磁盘材料、旧profile与未确认队列；先分清用户事实、凭据和本机执行权。           |
| 3    | 白板、表格、项目与动态拥有者       |       12 | 共用正文／资源能力可复用后，沿实际编辑、删除／恢复和动态引用入口逐组接入。                                           |
| 4    | 待办、日历、周期与计时             |       15 | 前述基础接管后，统一规范权威、旧出生证据、周期／发生状态和实际生产者，再做多端混合业务验收。                         |
| 5    | 学习、闪卡、测验与漫步             |       11 | 复用已完成的资源／正文／日程处理器，补各实际写入口、旧排期基线及题面／答案中的引用和原件。                           |
| 6    | 插件持久资料                       |        5 | 复用稳定实体、正文、资源和执行权边界，闭环隐式引用、撤销材料、幂等请求及目标生命期。                                 |

## 销项与进度更新

- 先逐项核对现有实现和证据，将宽泛原因拆成仍缺少的具体子项；有完整证据的项目在对应实现批次销项。
- 每项必须核验：当前事实／拥有者／引用、全部实际生产者、旧资料及未确认队列、历史与资源生命周期、两端普通宿主、直接相关故障和独立对账。按适用范围明确证据；不适用需说明理由。
- 每批结束更新完成工作、实际关闭条目、剩余缺口、提交与证据路径。只有局部证据时，更新子项进度并保留原 pending。
- 资料／环境缺失的项目记录具体阻塞，继续其他可执行项目；缺少原件、未执行的平台和场景保持未完成。
- 当前进行中为批次2a的资源生产者与旧材料接管；正式宿主未完成的完整产品／平台验收仍保留，不重复底座验证代替资料销项。pdf_bookmarks和pdf_annotations已销项，89条声明继续保留pending；唯一进行中为pdfs的对话JSONL与持久资源接管；两端旧原件及旧对话普通登记准备已接通。移动AI目录写入和既有文件日志恢复已接统一捕获，配对库沿统一路径写原发布库，见[目录捕获证据](b2-results.md#移动会话文件日志恢复与目录生产者捕获)。旧对话复用共同逐条转换，桌面见[原件证据](b2-results.md#pdf对话逐条原件与桌面登记准备)，移动分页提交及真实材料见[移动准备](b2-results.md#移动pdf旧对话普通登记与逐批保全)。两端运行时JSONL追加已复用现有资源调度进入共同捕获，实际SDK与原生Store追加、原件及旧事实不重发见[运行时证据](b2-results.md#两端pdf对话运行时自动增量捕获)。目录的类型化拥有者与本机路径投影已接共同声明／投影，Node与WASM同号碰撞和移动原生捕获复验见[归属证据](b2-results.md#pdf对话类型化拥有者与本机目录投影)。真实库9份远程PDF缺少原件快照，扩大拥有者资源验收在此拒绝，已记录材料缺口并继续可执行工作。桌面未打开会话已接共同SDK文件转换、附件引用映射及重复捕获去重，见[SDK接收](b2-results.md#桌面未打开pdf对话的sdk文件接收)。桌面活动SDK已接既有串行修改入口，唯一后继推进、并发分支、输入保护和界面迟到读取见[活动接收](b2-results.md#桌面活动pdf对话接收与本机输入保全)。移动文件接收及来源认回已复用共同转换和既有AI上传／运行互斥，原文件前缀、计数故障重试与协议不重发见[移动接收](b2-results.md#移动pdf对话文件接收与原件认回)。移动活动页纯读刷新及缺件恢复已有[定向证据](b2-results.md#移动pdf对话活动页面与迟到读取)。发送准备竞争已补[回执与草稿保全](b2-results.md#移动接收竞争的发送回执与草稿保全)。桌面PDF／单对话删除已补最后追加保全和提交后清理，见[删除保全](b2-results.md#pdf删除前的对话保全与提交后清理)。后台索引已接托管原件及文件到齐通知，见[索引读取](b2-results.md#pdf后台索引的托管原件与到齐通知)。两端目录消失后的剩余文件追加与重开已补[定向证据](b2-results.md#pdf目录删除后的剩余文件追加与重开)。删除后的运行／收养准入、旧日志保全及两端发送失败的输入保护已有[定向证据](b2-results.md#pdf删除后的运行准入与旧日志保全)。已删除拥有者下可辨认的旧文件日志已补[原字节归档与重试](b2-results.md#pdf删除后的未确认文件日志归档)。首次建档日志在目录缺失后的重试已补[定向证据](b2-results.md#pdf首次建档日志与目录删除)。列表原件就绪与缩略图重试已补[消费者证据](b2-results.md#pdf列表的原件就绪与缩略图重试)。异步写回来源及本机派生页数已补[定向证据](b2-results.md#pdf异步写回的来源与本机派生值)。正常删除的新备份持有已补[生产者证据](b2-results.md#正常删除pdf对话的备份持有)。下一步处理旧全局备份的资料库归属、无元数据旧日志与协议恢复语义；局部SDK与界面验证不等于完整会话同步。

## 单表核对口径

当前实际catalog为148表、全部已分类，89张表仍保留pending；PDF三表已补policy，不能把增加声明当作业务销项。单表阻塞不再包含普通宿主／真机矩阵、全库总验收或其他业务全部拥有者；这些要求只保留在独立全局门禁和最终验收任务。

| 表／最小组                                          | 现有实现可复用                           | 仅在所属批次核对的表内缺口                                     |
| --------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------- |
| library_identity                                    | 来源登记、基线与配对装配                 | 旧来源／基线保全，复制／分支时来源与本机代次分离               |
| content_documents／content_document_states          | 共同正文存储、投影及局部原位接收         | 正文各写入口、旧起点、未归档输入及内嵌依赖的闭环               |
| content_history_versions／content_history_resources | 版本链、资源准入、实际历史回放与移动编排 | 旧版本／旧路径接纳、缺原件保留、逐入口发布／回收水位           |
| operation_recovery                                  | 两端原始行准备、分片与完整包准入         | 原始恢复包来源证明和准备／确认入口复核，不再等待“完整主库服务” |
| document_task_identities                            | 现有task投影与本机映射                   | task_id来源及旧投影保全；不能以重建清空代替                    |

其余表的具体剩余语义以各行链接的相邻pending为准，进入业务组后核对实际消费者和既有证据；不能仅凭文字收敛删除pending。

## 逐项台账

“待复核／闭环”表示当前声明仍阻止完整准入，具体已实现部分将在该项调查时核对并补证。代码链接指向本次核对的声明位置。

### 1 · 正式宿主与稳定身份

共同子项“普通移动开库的已有登记恢复”已接入并定向验证；首次加入原子基线已定向验证；普通启用／配对、全部身份生产者及完整产品验收未完成，两项均继续pending。

| 项目                                                                                         | 完成情况                                                         |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| [library_identity](/packages/db-schema/schema/main/11_content_contracts.replication.ts#L62)  | 来源、登记、两端基线及耐久发布已验证；完整产品宿主／旧材料未完成 |
| [entity_identities](/packages/db-schema/schema/main/11_content_contracts.replication.ts#L75) | 待复核／闭环                                                     |

### 2a · 资源、外部资料与来源生命周期

本组唯一进行中是pdfs，具体当前位置及证据见上方执行口径。书签与批注已销项；两端旧原件／对话准备、自动JSONL捕获和SDK文件接收已完成定向子项。桌面PDF及单个PDF对话删除已补最后追加保全、SQL原子删除和提交后文件清理，见[删除保全](b2-results.md#pdf删除前的对话保全与提交后清理)；后台索引已接托管原件、旧本库路径及文件到齐通知，见[索引读取](b2-results.md#pdf后台索引的托管原件与到齐通知)。两端已补目录消失后的文件追加捕获与重开，见[剩余原件](b2-results.md#pdf目录删除后的剩余文件追加与重开)。删除后的运行／收养准入、旧日志保全与输入保护已补[定向证据](b2-results.md#pdf删除后的运行准入与旧日志保全)。已删除拥有者下可辨认的旧文件日志已有[原字节归档与重试](b2-results.md#pdf删除后的未确认文件日志归档)。仍需接管其余PDF资源消费者、已完成删除备份及PDF拥有者／会话目录的协议恢复语义；缺少拥有者元数据的更早删除日志保留原件并等待显式迁移；现有产品没有整份PDF撤销删除入口，不新增恢复界面来替代这些验收。真实副本含两份实际PDF对话，但9份远程PDF历史原件快照仍缺，真实拥有者验收在此拒绝；不能把原件准备或局部文件接收算作pdfs完成。

旧同步删会话入口removeByDomain仍由audio-note、video-note和vibe-learning-project使用，保留这三处消费者；按各自业务组迁移后再复核消费者清零并删除，不把PDF的新删除语义推定为它们已完成接管。

| 项目                                                                                       | 完成情况                                                       |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| [pdfs](/packages/db-schema/schema/main/10_core.replication.ts)                             | 进行中：资源消费者、删除／恢复及真实拥有者验收                 |
| [pdf_annotations](/packages/db-schema/schema/main/10_core.replication.ts)                  | 已闭环：旧节点／资源与键准备、原行保全、删除恢复及原连接消费者 |
| [pdf_bookmarks](/packages/db-schema/schema/main/10_core.replication.ts)                    | 已闭环：拥有者、载荷、并发删除、原操作载荷与两端旧行保全       |
| [video_note_item](/packages/db-schema/schema/main/10_core.replication.ts#L219)             | 待复核／闭环                                                   |
| [video_notes](/packages/db-schema/schema/main/10_core.replication.ts#L220)                 | 待复核／闭环                                                   |
| [audio_note_sources](/packages/db-schema/schema/main/10_core.replication.ts#L223)          | 待复核／闭环                                                   |
| [audio_note_entries](/packages/db-schema/schema/main/10_core.replication.ts#L232)          | 待复核／闭环                                                   |
| [web_link](/packages/db-schema/schema/main/40_resource.replication.ts#L77)                 | 待复核／闭环                                                   |
| [web_clip](/packages/db-schema/schema/main/40_resource.replication.ts#L81)                 | 待复核／闭环                                                   |
| [web_note](/packages/db-schema/schema/main/40_resource.replication.ts#L85)                 | 待复核／闭环                                                   |
| [web_view_preference](/packages/db-schema/schema/main/40_resource.replication.ts#L89)      | 待复核／闭环                                                   |
| [entity_lineage](/packages/db-schema/schema/main/40_resource.replication.ts#L93)           | 待复核／闭环                                                   |
| [publish_selections](/packages/db-schema/schema/main/40_resource.replication.ts#L111)      | 待复核／闭环                                                   |
| [publish_history](/packages/db-schema/schema/main/40_resource.replication.ts#L113)         | 待复核／闭环                                                   |
| [resource_sync_blacklist](/packages/db-schema/schema/main/40_resource.replication.ts#L115) | 待复核／闭环                                                   |
| [transcriptions](/packages/db-schema/schema/main/40_resource.replication.ts#L118)          | 待复核／闭环                                                   |

### 2b · 正文、历史、关系与完整拥有者

| 项目                                                                                                          | 完成情况     |
| ------------------------------------------------------------------------------------------------------------- | ------------ |
| [contents](/packages/db-schema/schema/main/10_core.replication.ts#L119)                                       | 待复核／闭环 |
| [content_documents](/packages/db-schema/schema/main/11_content_contracts.replication.ts#L66)                  | 待复核／闭环 |
| [content_document_states](/packages/db-schema/schema/main/11_content_contracts.replication.ts#L70)            | 待复核／闭环 |
| [content_entity_relations](/packages/db-schema/schema/main/11_content_contracts.replication.ts#L79)           | 待复核／闭环 |
| [content_contract_definitions](/packages/db-schema/schema/main/11_contract_definitions.replication.ts#L6)     | 待复核／闭环 |
| [content_document_blocks](/packages/db-schema/schema/main/13_content_blocks.replication.ts#L6)                | 待复核／闭环 |
| [document_history_entries](/packages/db-schema/schema/main/13_content_blocks.replication.ts#L11)              | 待复核／闭环 |
| [document_history_payloads](/packages/db-schema/schema/main/13_content_blocks.replication.ts#L13)             | 待复核／闭环 |
| [content_history_retirements](/packages/db-schema/schema/main/14_content_history_versions.replication.ts#L40) | 待复核／闭环 |
| [content_history_resources](/packages/db-schema/schema/main/14_content_history_versions.replication.ts#L48)   | 待复核／闭环 |
| [content_history_versions](/packages/db-schema/schema/main/14_content_history_versions.replication.ts#L53)    | 待复核／闭环 |
| [content_import_origins](/packages/db-schema/schema/main/15_content_import_origins.replication.ts#L10)        | 待复核／闭环 |
| [cards](/packages/db-schema/schema/main/10_core.replication.ts#L164)                                          | 待复核／闭环 |
| [articles](/packages/db-schema/schema/main/10_core.replication.ts#L168)                                       | 待复核／闭环 |
| [daily_notes](/packages/db-schema/schema/main/10_core.replication.ts#L177)                                    | 待复核／闭环 |
| [diary_entries](/packages/db-schema/schema/main/10_core.replication.ts#L181)                                  | 待复核／闭环 |
| [diary_segments](/packages/db-schema/schema/main/10_core.replication.ts#L185)                                 | 待复核／闭环 |
| [content_links](/packages/db-schema/schema/main/20_content.replication.ts#L42)                                | 待复核／闭环 |
| [compose_boards](/packages/db-schema/schema/main/10_core.replication.ts#L156)                                 | 待复核／闭环 |
| [knowledge_ai_insights](/packages/db-schema/schema/main/10_core.replication.ts#L157)                          | 待复核／闭环 |
| [content_ai_insights](/packages/db-schema/schema/main/10_core.replication.ts#L148)                            | 待复核／闭环 |
| [collaboration_bindings](/packages/db-schema/schema/main/10_core.replication.ts#L171)                         | 待复核／闭环 |

### 2c · 持久会话、助理、操作历史与本机边界

| 项目                                                                                              | 完成情况     |
| ------------------------------------------------------------------------------------------------- | ------------ |
| [chat_session](/packages/db-schema/schema/main/20_content.replication.ts#L18)                     | 待复核／闭环 |
| [task_assistant_content_pin](/packages/db-schema/schema/main/51_task_assistant.replication.ts#L6) | 待复核／闭环 |
| [task_assistant_operation](/packages/db-schema/schema/main/51_task_assistant.replication.ts#L11)  | 待复核／闭环 |
| [operation](/packages/db-schema/schema/main/10_core.replication.ts#L191)                          | 待复核／闭环 |
| [operation_daily_counts](/packages/db-schema/schema/main/10_core.replication.ts#L215)             | 待复核／闭环 |
| [statistic](/packages/db-schema/schema/main/10_core.replication.ts#L218)                          | 待复核／闭环 |
| [operation_recovery](/packages/db-schema/schema/main/59_operation_recovery.replication.ts#L4)     | 待复核／闭环 |
| [workspace_preferences](/packages/db-schema/schema/main/10_core.replication.ts#L189)              | 待复核／闭环 |

### 3 · 白板、表格、项目与动态拥有者

| 项目                                                                                                      | 完成情况     |
| --------------------------------------------------------------------------------------------------------- | ------------ |
| [white_board_contents](/packages/db-schema/schema/main/10_core.replication.ts#L116)                       | 待复核／闭环 |
| [white_boards](/packages/db-schema/schema/main/10_core.replication.ts#L161)                               | 待复核／闭环 |
| [whiteboard_documents](/packages/db-schema/schema/main/12_whiteboard_documents.replication.ts#L28)        | 待复核／闭环 |
| [whiteboard_document_pages](/packages/db-schema/schema/main/12_whiteboard_documents.replication.ts#L32)   | 待复核／闭环 |
| [whiteboard_entity_relations](/packages/db-schema/schema/main/12_whiteboard_documents.replication.ts#L36) | 待复核／闭环 |
| [data_tables](/packages/db-schema/schema/main/20_content.replication.ts#L43)                              | 待复核／闭环 |
| [data_table_views](/packages/db-schema/schema/main/20_content.replication.ts#L47)                         | 待复核／闭环 |
| [data_table_queries](/packages/db-schema/schema/main/20_content.replication.ts#L49)                       | 待复核／闭环 |
| [project](/packages/db-schema/schema/main/30_project.replication.ts#L4)                                   | 待复核／闭环 |
| [project_item](/packages/db-schema/schema/main/30_project.replication.ts#L5)                              | 待复核／闭环 |
| [database_item](/packages/db-schema/schema/main/31_module_split.replication.ts#L35)                       | 待复核／闭环 |
| [vibe_learning_project](/packages/db-schema/schema/main/31_module_split.replication.ts#L39)               | 待复核／闭环 |

### 4 · 待办、日历、周期与计时

| 项目                                                                                                   | 完成情况     |
| ------------------------------------------------------------------------------------------------------ | ------------ |
| [todo_item](/packages/db-schema/schema/main/50_learning.replication.ts#L240)                           | 待复核／闭环 |
| [doc_task_settings](/packages/db-schema/schema/main/50_learning.replication.ts#L288)                   | 待复核／闭环 |
| [doc_task_group_names](/packages/db-schema/schema/main/50_learning.replication.ts#L310)                | 待复核／闭环 |
| [todo_recurrence](/packages/db-schema/schema/main/50_learning.replication.ts#L324)                     | 待复核／闭环 |
| [todo_recurrence_completion](/packages/db-schema/schema/main/50_learning.replication.ts#L351)          | 待复核／闭环 |
| [todo_calendar_mapping](/packages/db-schema/schema/main/50_learning.replication.ts#L367)               | 待复核／闭环 |
| [calendar_event](/packages/db-schema/schema/main/50_learning.replication.ts#L422)                      | 待复核／闭环 |
| [pomodoro_sessions](/packages/db-schema/schema/main/50_learning.replication.ts#L465)                   | 待复核／闭环 |
| [pomodoro_calendar_mapping](/packages/db-schema/schema/main/50_learning.replication.ts#L507)           | 待复核／闭环 |
| [doc_task_calendar_link](/packages/db-schema/schema/main/51_task_assistant.replication.ts#L16)         | 待复核／闭环 |
| [todo_schedule_occurrence](/packages/db-schema/schema/main/51_task_assistant.replication.ts#L46)       | 待复核／闭环 |
| [todo_recurrence_history](/packages/db-schema/schema/main/51_task_assistant.replication.ts#L66)        | 待复核／闭环 |
| [todo_occurrence_override](/packages/db-schema/schema/main/51_task_assistant.replication.ts#L80)       | 待复核／闭环 |
| [document_task_identities](/packages/db-schema/schema/main/53_document_task_changes.replication.ts#L6) | 待复核／闭环 |
| [calendar_event_records](/packages/db-schema/schema/main/58_calendar_event_records.replication.ts#L33) | 待复核／闭环 |

### 5 · 学习、闪卡、测验与漫步

| 项目                                                                                       | 完成情况     |
| ------------------------------------------------------------------------------------------ | ------------ |
| [walk_visits](/packages/db-schema/schema/main/50_learning.replication.ts#L138)             | 待复核／闭环 |
| [walk_daily_decks](/packages/db-schema/schema/main/50_learning.replication.ts#L142)        | 待复核／闭环 |
| [flashcard_decks](/packages/db-schema/schema/main/50_learning.replication.ts#L146)         | 待复核／闭环 |
| [flashcards](/packages/db-schema/schema/main/50_learning.replication.ts#L165)              | 待复核／闭环 |
| [flashcard_reviews](/packages/db-schema/schema/main/50_learning.replication.ts#L183)       | 待复核／闭环 |
| [flashcard_references](/packages/db-schema/schema/main/50_learning.replication.ts#L193)    | 待复核／闭环 |
| [vibe_learning_resources](/packages/db-schema/schema/main/50_learning.replication.ts#L197) | 待复核／闭环 |
| [vl_note](/packages/db-schema/schema/main/50_learning.replication.ts#L201)                 | 待复核／闭环 |
| [vl_quiz_set](/packages/db-schema/schema/main/50_learning.replication.ts#L205)             | 待复核／闭环 |
| [vl_quiz_item](/packages/db-schema/schema/main/50_learning.replication.ts#L209)            | 待复核／闭环 |
| [vl_quiz_record](/packages/db-schema/schema/main/50_learning.replication.ts#L213)          | 待复核／闭环 |

### 6 · 插件持久资料

| 项目                                                                                   | 完成情况     |
| -------------------------------------------------------------------------------------- | ------------ |
| [plugin_records](/packages/db-schema/schema/main/60_plugin.replication.ts#L8)          | 待复核／闭环 |
| [plugin_entities](/packages/db-schema/schema/main/60_plugin.replication.ts#L22)        | 待复核／闭环 |
| [plugin_links](/packages/db-schema/schema/main/60_plugin.replication.ts#L23)           | 待复核／闭环 |
| [plugin_operations](/packages/db-schema/schema/main/60_plugin.replication.ts#L24)      | 待复核／闭环 |
| [plugin_create_receipts](/packages/db-schema/schema/main/60_plugin.replication.ts#L25) | 待复核／闭环 |
