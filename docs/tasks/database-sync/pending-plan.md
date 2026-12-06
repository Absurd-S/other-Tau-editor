# 同步主线执行计划与待接管台账

本台账记录交付顺序和销项状态；具体阻塞语义以各行链接的 SQL 相邻声明为准。盘点基线为 `7034527ee`，原有91项中已关闭PDF三表、音视频四表、网页／来源五表、发布／转录四表、正文核心四表、历史五表、文章／正文来源三表、日记三表、正文关系／白板组合三表、洞见两表、共享绑定、聊天目录及助理本机pin、助理操作、活动／统计三表、原始活动恢复、工作区偏好及白板五表、多维表格三表及项目四表、正文任务设置与本机身份目录及周期规则／完成／历史／例外四表及待办／日历五表、正文任务日程与番茄钟三表及闪卡四表、学习资源与测验五表及插件记录／实体／关联三表及创建回执与操作历史、稳定身份两表，剩余0项；部分已有局部实现和验证，不能据此视为从零未做。

## 当前执行范围

路线按[五阶段约束](next-phases.md)严格串行。元数据专项及固定master10cb4fef5整合已完成；阶段2的通用记录、具体策略／冲突／发布等待／界面接收定位和只读摘要均已接线并通过定向验证，现转入阶段3全业务异常压力。原4项pending已归零；普通全库门禁保持关闭，阶段3唯一进行中，阶段4—5未开始。原资料只读，仅操作一致性隔离副本，不按样本ID或插件名特判。

| 当前主线                   | 完成情况                                                         | 仍需处理                                                                                                       |
| -------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 通用断链／弱引用与原行保全 | 已完成两端首次准备、可证明正文恢复、旧物理结构规范化及原字节核验 | 缺出生证明的正文材料仍需闭环                                                                                   |
| 未适配插件                 | 已完成通用预检、SQL本机只读范围、写入拒绝、自迁移保全及增量接管  | 插件独占正文／历史／附件的本机范围仍待用户裁决                                                                 |
| 旧资源与旧账目             | 共同缺件描述、只读历史边界、弱SQL关系及退役来源兼容已通过        | 移动活动编辑会话的旧资源准备仍需补验                                                                           |
| 完整旧库基线               | 普通准备、全部事实基线、分页接纳及独立SQL／原字节对账通过        | 普通多端正式引导不能由内核基线代替                                                                             |
| 桌面正式宿主               | 原登记恢复、实际增量捕获、旧事实零重发及原队列冷重开通过         | 首次冷核验成本仍未消除                                                                                         |
| 大库字节底座               | 桌面候选私有文件规划、Node／WASM流式端口及完整原生字节接纳通过   | 桌面正式bootstrap已接入，移动整库路径仍待闭合                                                                  |
| 正式bootstrap流式提交      | 桌面候选完整632372行及独立原值核验、冷重开不重建通过             | 移动原生平面提交仍保留预算，见移动大库一行                                                                     |
| 通用元数据瘦身             | 已完成，同入口四指标及独立核验通过                               | 规划／目标库均下降71%以上；旧2GB库、六份未确认事件及关闭连接恢复均通过；移动大库另列                           |
| 固定master整合             | 已完成，相关类型／行为与两端前端构建通过                         | 固定10cb4fef5及模板分歧均保留；详见本批结果                                                                    |
| 阶段2结构化诊断            | 已完成本阶段接线和定向验证                                       | 普通日志、具体策略／冲突／发布等待、原生捕获与UI原位／迟到诊断、只读摘要均通过；未刷新真机安装包，平台缺口保留 |
| 阶段3全业务异常压力        | **唯一进行中**                                                   | 先闭合硬约束隔离后其他同步继续与移动大库容量；按完整业务矩阵执行真实规模／故障组合并独立对账                   |
| 移动大库观察／规划         | 待处理                                                           | 关闭整库映像预算与内存规划限制，接原生分段输入，再验证冷重开后的真实增量                                       |

具体证据见[验收结果](b2-results.md)，最新正式接纳与四指标见[元数据专项](b2-results.md#通用元数据紧凑表示与真实旧库接管)。后续阶段不提前实现；阶段1未决材料不能算作完成。

## 当前纠偏阶段

**已完成：第一阶段架构瘦身，本批一次提交。** 移除独立准入JSON与共享回调，基线前互锁收敛至主库schema_meta且不阻止普通结构升级；撤回官网抢跑说明；零引用复核后退役早期探针，将现役验证工具迁出spikes；单表pending与独立全局上线门禁分开。已跑通宿主和缓存恢复保留。

第一阶段结束即按2a → 2b → 2c → 3 → 4／5 → 6／1 → 旧资料／队列统一迁移 → 全库总验收的顺序推进。第二阶段冻结宿主、崩溃状态机、文件锁与新磁盘协议扩建；功能提交必须实际减少pending，或完成明确的旧资料／主库外文件／总验收闭环。复用既有精简定向测试，大型多端压力及独立全库回放只在阶段关口执行。每轮报告关闭表名与数量变化、冗余收敛、定向验证及缺口、下一组具体表名。

中断前的PDF实现已从Git stash恢复到当前工作区，stash仍保留备份；PDF三表已完成活跃业务闭环。该历史检查点为schema47，148表／154索引；pdfs已销项，普通全库门禁关闭。

移动启动与切库升级接线完成后，已核验最新origin/master全部包含，并在当前worktree整合本地master固定提交4fc960311的六项后续提交；主仓库工作区不动。合并保留正文不自动物理删除、笔记本与MCP的新能力，以及同步分支的作用域捕获、持有和历史原件保全；验证见[主线整合](b2-results.md#移动升级后的master整合)。

后续单业务小组（2～5表）控制在1～3个提交内完成声明、实际生产者与核心契约验证，并删除pending。无法证明归属的孤立旧材料只保留原件、登记下方统一缺口，不再为已删除对象新增归档表或恢复器；不以没有产品入口的删除撤销延长业务销账。

## 完成情况总览

| 主线                 | 已完成或已验证                                                                                           | 剩余完成条件                                                               | 状态                             |
| -------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------- |
| 通用同步底座         | 共用引擎、相邻声明、字节提供方、捕获／队列／合并及跨版本续接已有定向证据                                 | 完整业务组合、容量与故障总验收                                             | 已接线，统一验收未完成           |
| 桌面正式宿主         | 普通登记恢复、统一连接、窗口提供方、耐久配对发布、原连接接管及设置启停／状态已接                         | 完整窗口／编辑会话、多库产品压力、全部资料准入与平台验收                   | 部分完成                         |
| 移动正式宿主         | WASM／Rust持久捕获、旧队列保护、普通登记恢复、独立基线／耐久发布、设置配对、普通切库及启停／状态已接     | 正向产品配对验证、完整AppShell／真机流程及全部资料准入                     | 部分完成                         |
| 旧资料与队列         | 旧主库隔离升级保全、已知缓存原位升级、完整原包、两端草稿接纳／去重、活动视图保护和关闭正文来源发现已验证 | 有见证工作区原件已恢复；缺见证旧包、旧profile、未确认复制日志及主库外资料  | 部分完成                         |
| 业务资料与历史／资源 | 原91项全部销账，四张旧材料表经通用准备和真实副本／原生基线核验；分组已有定向证据                         | 可恢复正文、缺原件兼容、旧插件边界、完整组合下生产者／历史／资源独立核验   | 分组接线完成，材料及总验收未完成 |
| 正式全库验收与交付   | 已有局部真实资料、规模及故障压力；分批相关检查通过                                                       | 完整真实全库、普通入口多端混合压力、全部资源原字节、平台矩阵与最终文档退役 | 未完成                           |

## 当前执行顺序

1. 原91项的业务代码组已完成分组推进；原四项旧材料已按新授权通用留底／准备销账，pending为0。除新失败、实际新增生产者或未解决疑问，不回头机械复跑已完成组，也不扩建孤立旧材料恢复。
2. 完整规则的普通应用、共享与录音生产者定向验收已完成；独立iPhone应用的真实离线键盘、麦克风、后台取消识别及冷重开已通过，现有Tau与原资料不动。音频／预览修复及固定master整合已保存；图片、视频与普通附件的实际回传、21份历史及原字节也已通过，当前刷新包含视频插入修复的生产包和本机快速Mac包。
3. 真实全库、旧队列实物、平台与全部历史结构／策略路径保持独立关口。原件只读，以一致性隔离副本验证；资料阻塞不算通过。日常使用本机快速目录包，正式签名与公证留到最终交付关口。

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
   两端发布均保留候选id为最终本机代次，按耐久归属恢复固定目标，正式标记最后提交，重开不再初始化旧候选。移动已补同卷完整目录落位、普通主库路径解析和旧整库覆盖互锁；4处真实SIGKILL及原生19项契约、独立原字节／捕获对账见[移动发布](b2-results.md#移动候选的耐久发布与统一路径)。两端设置已接共用耐久配对请求、保留／恢复和普通切库接纳，阶段故障及独立对账见[配对流程](b2-results.md#耐久配对请求与普通设置入口)。桌面普通开库入口已支持原连接、既有预编译／绑定语句和事务函数在首次启用时接入捕获，确认失败的原基线恢复及独立对账见[原连接接管](b2-results.md#桌面首次启用的既有连接与语句接管)。桌面普通设置已接启用、暂停／恢复与状态，以及旧整库文件租约互锁，见[桌面启停](b2-results.md#桌面普通启停状态与整库互锁)。移动准入与普通启停／状态已接，原生互锁、暂停离线队列、恢复丢回执及新暂停竞态的定向验证和独立对账见[移动启停](b2-results.md#移动普通启停状态与原生准入互锁)；完整AppShell正向配对及重开见[原生正向验收](b2-results.md#完整移动appshell正向配对与原生搜索闭环)；iPhone实际键盘与麦克风的有限真机范围已通过，见[真机证据](b2-results.md#独立iphone的实际输入音频与后台取消验收)。普通LibraryCreation生成新id并在preparing重试分配新暂存目录的语义只适用于普通空库，不用于配对基线。

2. **已完成定向接线：已有登记的旧profile、未确认队列与升级库首次加入。** 剩余四项均为已登记的真实旧材料，见下表。共同引擎的定义保全、原连接复制状态升级／故障回滚／重开已有证据，跨版本HTTP已沿原数据目录补接旧发件及不兼容收件，冻结对象与PUT清单证明旧事实未重传，见[传输续接](b2-results.md#跨版本原命名空间与旧收件续接)。移动规划／工作线程已接原基线发布、派生分页与旧收件重试。桌面普通开库已接原登记、显式规则路径、现有DDL的隔离预检及原库升级。移动普通启动已接旧捕获排空、现有DDL与复制状态／捕获配置的原子切换，沿原登记及dataScope恢复，实际Rust／Worker／WASM／HTTP与原生重开已有[定向证据](b2-results.md#移动启动的旧捕获与原子结构升级)。移动切换旧库也已复用同一升级与全局写屏障，失败沿现有启动页重试；共同引擎已通过显式历史规则接纳旧整包／分页基线、中断重试与重开；普通桌面与移动宿主已按内容摘要发布经过核验的公开历史规则，原基线及事件不改写；配对描述与空目标的规则保全／原子首次安装已接通，两端候选故障矩阵及14份副本独立核验通过，见[跨版本首次加入](b2-results.md#跨版本配对与空目标原子首次安装)。授权样本已核对为schema24且没有复制队列表，不能将构造队列验证称为真实旧队列验收。全部历史结构／策略变迁与普通产品完整链路尚未整体验收；随后进入正式全库总验收，不能以重新登记、删除队列或重建空库替代。
3. **已完成当前合并收尾：进入新阶段1通用准备。** 当前schema48／153表／164索引、102张事实表规则。完整登记／配对／冷重开与旧profile／队列定向续接已有证据；移动未打开正文准备及实际快速收集已补齐。专用iOS普通AppShell用真实旧库隔离副本完成启动升级、登记拒绝保全及正文创建／进程重开，622094条原始记录、220份旧历史载荷与867份样本材料已独立核验，见[原生普通入口](b2-results.md#当前结构的原生交付与移动普通入口保全)。完整规则下移动正文／历史／附件的24轮三端压力已通过，见[移动组合](b2-results.md#完整声明下移动实际保存与附件历史组合验收)；实际双桌面正文／附件／待办／白板共库已完成原编辑器／连接／输入保留、重开及独立历史／引用／资源对账，见[桌面共库](b2-results.md#完整声明下正文附件与待办白板共库验收)。

   普通移动AppShell已完成完整规则的设置启用、实际配对／切库、正文回传／普通搜索、暂停恢复及独立进程重开，补齐空库来源身份及接收后的搜索索引缺口；独立事实、创建及真实编辑日志回放与冷重开零PUT见[原生正向验收](b2-results.md#完整移动appshell正向配对与原生搜索闭环)。移动录音已改为稳定来源／正文匹配、原生作用域复核及共同请求排空；普通找回入正文、两原生端原字节／历史资源持有与冷重开零PUT已独立核验，旧裸编号／损坏材料保留，见[录音闭环](b2-results.md#移动录音归属与普通找回的跨端闭环)。桌面音频笔记已绑定原连接并经共同资源准备；随后完整桌面共库增加共享实际输入、历史读取、结束共享及离线目标重开，移动补齐共享投影迟到结果的上下文复核，见[共享接管](b2-results.md#共享实际输入与增量复制共库验收)。统一矩阵复核已完成授权schema24旧历史的440次独立回放，修复可核验旧local基线的共同准入，220份真实版本经桌面／移动计算及独立摘要核对通过，见[真实旧历史](b2-results.md#真实旧历史的全量回放与原本机会话身份兼容)。最终工程关口已通过schema与675项原生标准检查；固定本地master d6a9d1542的九项变更已在当前worktree整合，81项相关行为及类型／两端编译通过，见[最终整合](b2-results.md#最终关口整合本地master九项变更)。整合后的6bdea92df已完成两端移动安装包与本机快速Mac包及独立核验，见[当前交付](b2-results.md#整合后移动产物与本机快速mac包)。独立iPhone已完成实际输入、麦克风、后台取消识别和冷重开；两端各88事实、45事件、13份历史及两段67260字节原音频独立核验通过，46条未变事实零重发，冷重开零PUT，见[真机证据](b2-results.md#独立iphone的实际输入音频与后台取消验收)。本轮修复已保存为97fd97ba6，随后固定整合本地master 4babfe2f0的六项变更，见[新增整合](b2-results.md#真机输入修复后的master整合)。图片、视频与普通附件的iPhone离线／重开、实际解码／播放／回读及两端原字节、21份历史／37项持有已核验，见[媒体验收](b2-results.md#iphone图片视频与普通附件的离线和冷重开验收)。56052ddbb的Android／iOS生产包与快速Mac包及包内四入口已核验，见[交付快照](b2-results.md#媒体验收修复的三端交付快照)。随后master新增5表及PDF元信息，下一项固定整合b0bb326db并核对声明、旧规则升级和实际生产者；原91项仍为87关闭／4项旧材料，新存储另列本轮核对。完整真实全库混合、全部历史结构／策略路径及真实旧复制队列样本仍不能由局部结果代替。当前普通桌面未经验证装配的额外整机复验仍被用户运行中的Tau占用24678阻挡，保留实例。6bdea92df的Android正式APK与iOS分发IPA已有独立证据，本轮真机修复尚需刷新生产包；此前Mac两架构发行快照的原生检查、x64正式DMG／ZIP与票据仍作为对应旧提交的证据，不能称为本轮代码的正式发行包。既有正式发行证据只对应原提交，日常本机快包不等待正式公证。日常本机快包入口已实跑并验证，不重复正式签名／公证；iPhone结果仅覆盖已列场景，其他未实测平台与系统中断继续保留缺口。四项旧材料与总门禁保持，不删除原行或补造正文，不提前更新官网或退役任务目录。

固定master新增5表已分类，三张事实表及两张本机提醒表的定向接线已通过。47→48冻结测试库的旧事件／队列和并发离线修改已保全；活跃PDF阅读状态回填已改为规则就绪后的正常增量，两端失败／COMMIT回滚、原生捕获和冻结副本升级／冷重开通过；随后进入新阶段1，交付检查按后续阶段统一刷新，见[本批证据](b2-results.md#master新增日程存储与schema48升级的整合检查点)。

插件组已关闭：宿主SQL快照按实际编译profile转换公开地址、外键、正文与资源；插件私有值继续由插件声明及迁移。桌面与真实Rust端均已验证外来删除的本机新凭据恢复、来源日志保全、故障回滚重试和增量回传；共享未确认请求保留在来源执行日志。过期孤立材料不扩建恢复引擎，具体原件与未验收项保留在统一旧材料清单。

共享协作消费者已核对：session_store独立于活动主库，原生project_content_snapshot在事务内校验library_identity来源，不符返回library；不能仅因前台manager是单例就判定跨库写入并销毁会话。共享已通过实际双桌面共库及个人／共享历史分别回放；结束共享按原产品语义清理服务端历史，不扩建已关闭房间归档。移动共享的缓存／投影／切库契约通过，但完整移动共享键盘输入与真机仍未验证。移动录音的已存音频找回已有下方证据，真实旧录音样本仍未提供；本轮独立iPhone实际麦克风及后台录制已验证，不等同全部系统中断，不关闭pending。

## 剩余统一验收关口

| 项目                  | 当前证据与边界                                                                                                   | 下一动作／阻塞性质                                                                                               |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 真实全库正向混合同步  | 完整旧库已由普通移动启动升级并逐行／逐文件保全；完整99张声明的健康库已完成跨业务及故障压力                       | 四项真实旧材料及统一缺口未裁决，不能删行／补空正文使首次基线通过；外部材料／用户裁决                             |
| 旧profile与未确认队列 | 原连接、DDL／COMMIT失败、A先升级与B旧版离线修改、原目录零重发及升级后首次加入已有实际端口证据                    | 授权schema24库没有复制队列；未提供的历史结构／策略及真实旧队列原件不算验证；外部材料                             |
| 既有正文历史          | 原220版本／89正文升级前后440次独立回放；两个正式计算端及独立原字节摘要相等，旧local基线不改写                    | 历史HTTP逻辑引用不等于历史附件原字节；未知旧原件沿统一缺口保留                                                   |
| 普通应用与真机        | 双桌面业务、模拟器普通配对／重开；iPhone实际键盘、麦克风、后台取消识别、图片／视频／普通文件离线重开与原字节通过 | 完整移动共享输入、系统文件选择／导出、电话／路由中断、Android与其他未实测平台；桌面额外整机检查保留用户24678实例 |
| 当前提交的交付检查    | 56052ddbb的三端构建、签名／原生与包内四入口通过；686项原生标准与媒体33项直接契约及真机对账通过                   | 固定整合b0bb326db新增SQL与生产者后，按实际影响刷新验证与交付；原快照保留                                         |
| 正式发行与门禁        | 当前本机快速arm64包通过；旧正式发行仅对应原提交；门禁false                                                       | 正式签名／公证留正式发行，日常不等待；不开官网同步说明，不退役任务目录                                           |

## 处理批次

批次表示执行先后及依赖，不是日历交付承诺；2a／2b／2c属于共用能力和完整旧资料接管阶段。

| 批次 | 范围                               | 待闭环项 | 处理时间与依赖                                                                     |
| ---- | ---------------------------------- | -------: | ---------------------------------------------------------------------------------- |
| 1    | 正式宿主与稳定身份                 |        0 | 来源／名称的生产者、出生与退役已闭环；完整普通应用／真机／多库验收保留为全局关口。 |
| 2a   | 资源、外部资料与来源生命周期       |        0 | 指定16表已销项；缺原件及无目标历史材料保留统一缺口，不扩建恢复体系。               |
| 2b   | 正文、历史、关系与完整拥有者       |        1 | 仅cards真实旧行缺正文，代码生产者已闭环；原件保留与用户处置选项见统一缺口。        |
| 2c   | 持久会话、助理、操作历史与本机边界 |        0 | 全部表级代码闭环；旧profile与未确认队列跨版本重编码继续作为独立全局任务。          |
| 3    | 白板、表格、项目与动态拥有者       |        0 | 十二表代码闭环；学习资源原材料由批次5接管，完整产品验收仍留全局任务。              |
| 4    | 待办、日历、周期与计时             |        1 | 活跃业务代码闭环；旧名1项保持真实数据阻塞。                                        |
| 5    | 学习、闪卡、测验与漫步             |        2 | 闪卡和学习资源／测验均已销项；只保留漫步2项的真实旧材料阻塞。                      |
| 6    | 插件持久资料                       |        0 | 五表表级闭环；旧profile／未确认队列、过期材料和全库混合验收进入统一关口。          |

## 销项与进度更新

当前PDF三表、批次2a三组13表及2b正文核心四表／历史五表／文章来源三表均已销项，pending为0；分组证据集中在[结果记录](b2-results.md)。不再为PDF开启边界归档、删除撤销或恢复子提交。

后续沿稳定身份、旧profile／未确认队列、正式全库总验收继续推进；其余新业务仍按2～5表小组串行销账，每组1～3提交；每组结束记录实际关闭表名、pending前后值、定向验证与仍有的材料／平台缺口。不能以复跑已有底座验证替代活跃业务接线，也不能为了孤立旧材料重新扩建归档体系。

## 单表核对口径

当前实际catalog为153表、全部已分类，pending为0；PDF三表已补policy，不能把增加声明当作业务销项。单表阻塞不再包含普通宿主／真机矩阵、全库总验收或其他业务全部拥有者；这些要求只保留在独立全局门禁和最终验收任务。

| 表／最小组                                          | 现有实现可复用                           | 仅在所属批次核对的表内缺口                                                             |
| --------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------- |
| library_identity                                    | 来源登记、基线与配对装配                 | 旧来源／基线保全，复制／分支时来源与本机代次分离                                       |
| content_documents／content_document_states          | 共同正文存储、投影及局部原位接收         | 已接共同正文、旧起点与未归档输入屏障；其他业务拥有者按各自pending推进                  |
| content_history_versions／content_history_resources | 版本链、资源准入、实际历史回放与移动编排 | 已接稳定归档、旧载荷保全与资源发布；复制库退役保留载荷，完整旧队列迁移仍受全局门禁约束 |
| operation_recovery                                  | 两端原始行准备、分片与完整包准入         | 原始恢复包来源证明和准备／确认入口复核，不再等待“完整主库服务”                         |
| document_task_identities                            | 现有task投影与本机映射                   | task_id来源及旧投影保全；不能以重建清空代替                                            |

其余表的具体剩余语义以各行链接的相邻pending为准，进入业务组后核对实际消费者和既有证据；不能仅凭文字收敛删除pending。

### 已闭环子项：首次正文基线保全

完整声明的普通移动首次登记已发现并修复未打开正文漏带权威状态的问题：两端复用既有正文／缓存／历史准备，共同引擎在首次基线事务内拒绝未准备正文。桌面首登同时接管正文附件及分批历史资源，冷重开沿原字节接口核验已发布分片，不重复PUT。完整移动24轮复验及三份库的独立正文／引用／资源对账通过，14条未变基线事实零重发，见[首次登记证据](b2-results.md#首次登记正文准备与冷重开资源去重)。这不替代真实全库、完整AppShell／真机或既有编辑历史总验收；四项旧材料pending与关闭的总门禁保持。

首次基线修复后已固定整合origin/master的588337dd0（七提交），并合并记账／体重子模块，保留插件侧声明与迁移。两端／SDK类型、插件行为与当前SDK生产包、移动AI两模式构建、Rust671项及桌面四入口通过。实际普通桌面整机复验因运行中的Tau占用24678端口留待补跑，不关闭用户实例；证据及范围见[本次整合](b2-results.md#首次基线验收后的master整合)。随后继续原全局混合验收主线，不扩建旧孤立材料恢复。

受控移动后台已补齐未打开新正文的发现，真实前端快速收集／原生事务、提交失败回滚、暂停准备与恢复发送经原24轮压力及三端独立对账通过；3份正文、6条创建活动及14条未变基线零重发已核验，见[后台准备证据](b2-results.md#移动未打开新正文的后台准备与实际快速收集)。本项修复普通入口调用链中的实际代码遗漏，不替代完整AppShell／真机或真实全库验收，继续原全局主线。

当前schema47的Android正式APK与iOS分发IPA已重建并独立核验；专用iOS原生普通AppShell已用完整旧库隔离副本验证启动升级、正式登记拒绝保全、正文创建与独立进程重开，原622094条记录及867份样本材料的独立对账通过，见[本批证据](b2-results.md#当前结构的原生交付与移动普通入口保全)。这只关闭移动普通入口启动／保全及当前移动交付快照的验证缺口，正向全库同步、完整混合业务／历史回放、真实旧队列与真机仍在全局主线上。

完整99张事实声明下，现有移动24轮资源压力已加入实际正文保存及附件历史，三端逐版回放与独立对账通过：各76事实／49事件／80变更、9份历史，8条未变基线零重发；移动／桌面各26份原字节一致，缓存无未确认输入，见[组合验收](b2-results.md#完整声明下移动实际保存与附件历史组合验收)。该项关闭正文／历史与附件的同库验证缺口，继续其他业务共库混合及真实全库主线，不把健康夹具算作真实全库通过。

## 统一旧材料缺口与待用户裁决表

只登记原本缺失、无法证明归属或缺少原件的历史材料；原行与原件保留，不覆写、不删除，不扩建已删除对象的归档恢复能力。业务代码销项与真实全库验收分开，未提供原件不算已验证。下列编号只定位需裁决记录，不记录用户内容。

| 表／材料                         | 记录 ID／范围                                                                                                                                             | 缺失内容与当前处理                                                                                                                  | 用户可选处置                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| cards                            | 211→contents 205；527→contents 445                                                                                                                        | 原目标正文缺失；共同准备已同事务保全完整原行并退出活跃孤儿，表级pending已关闭                                                       | 原行留底可核验；若取得可归属备份再恢复原目标                       |
| pdfs                             | 3、4、5、6、8、9、10、11、12                                                                                                                              | 九份旧远程PDF缺快照；原行保留，以缺件只读来源建立局部基线，不下载现件冒充历史                                                       | 缺件兼容已验证；完整全库基线仍独立验收                             |
| 正文／旧资产资源                 | 完整准备确认的缺文件与旧来源不可解析引用；数量及独立证据见[本批核验](b2-results.md#缺原件资源的共同只读描述与完整准备)                                    | 原引用与所属SQL原行保全，共同缺件描述随资料接收，不伪造空文件或本机就绪                                                             | 取得原件或来源目录后按原归属补证；只读兼容已验证，整库基线仍未完成 |
| 旧全局对话备份                   | backup/ai-sessions；当前未提供记录清单                                                                                                                    | 旧格式没有资料库身份，不自动并入任何库                                                                                              | 提供含归属依据的备份；继续原处保留并列为未验证                     |
| 旧未确认录音旁注                 | 当前冻结样本未包含recordings原件；产品旧格式仅content编号                                                                                                 | 不能证明所属来源／正文时原音频及旁注保持原样，不自动匹配当前同号正文，不按期限删除                                                  | 提供含归属依据的录音原件后恢复；继续原处保留并列为未验证           |
| 更早孤立日志                     | 未提供元数据及可定位清单                                                                                                                                  | 无法证明拥有者／所属库，现有文件保留                                                                                                | 提供归属依据后接管；继续原处保留并列为未验证                       |
| publish_history                  | 旧格式4306条，私有副本可定位                                                                                                                              | 4306条旧账目的原列类型／原字节经普通准备保持不变；缺目标只作旧账，不授权清理，局部两端基线通过                                      | 可继续保留旧账；取得历史目标依据后补证                             |
| resource_sync_blacklist          | 1                                                                                                                                                         | 授权副本已找到509083696字节原件，接入规范资源身份；原逻辑名和时间原字节不变，新托管文件与原快照相等                                 | 原缺件盘点已更新；该大文件实际跨端传输仍待全局压力                 |
| content_history_versions／旧载荷 | 不可核验引用摘要随各版本保留，尚未完成全库枚举                                                                                                            | 无法证明旧路径当时原字节；原Yjs与已有文件保留，相关恢复／撤销拒绝                                                                   | 提供可归属历史原件；保留原版本和缺口标记                           |
| white_board_contents             | 25；documentId／pageId 18e58f65-aabd-4f9e-b183-b7c49fbe41a8                                                                                               | 原库遗留快照无白板文档及页面映射，ref_count为0；原行原字节保留，不新建已删除对象归档或猜归属                                        | 提供可归属原文档恢复；继续原处保留并列为缺口                       |
| doc_task_group_names             | group_id／group_created_at：1／1757681620910；2／1757681663674；3／1757682214928；5／1757748842871；6／1761311398981；7／1761312300521；13／1765203401734 | 缺原分组的旧别名已同事务原行留底并退出活跃表，不绑定当前同号组；表级pending已关闭                                                   | 保全材料可核验；取得原目标备份再补证                               |
| task_assistant_operation         | e2d0a276-4013-4ca3-940f-ca529520091f；8aafb59f-2654-4439-af14-00742a2cc486                                                                                | 旧版本已清理request_json／before_json／after_json（均为NULL），各保留结果回执；未记录设备执行归属，保持历史只读，不伪造快照或执行权 | 提供可归属旧库／备份补回；保留结果回执并接受旧明细不可恢复         |

| todo_recurrence（本机旧投影） | id=1 → todo_item 220 |原待办缺失；共同准备已保全规则及相关原行后清理失联投影，不再阻塞首次准备|原件留底；取得原待办备份再补证|

| walk_visits | 真实115条旧行均无目标出生；其中project-item 47、63、188、70的原目标已缺失 |共同准备对活跃目标补齐稳定出生，缺目标旧行先保全再退出；表级pending已关闭，隔离副本逐项核验|原始行与统计证据已保全|
| walk_daily_decks | 42份旧牌堆共210项；缺目标条目：2026-10-14→project-item 60、772；10-15→60；10-23→748；10-24→37；10-27→106；10-28→108；10-31→41；11-02→190、164；11-04→32（均2026年） |共同准备保全原JSON后移除失联项，保留有效项和正确游标；表级pending已关闭，原材料逐字节核验|原牌堆材料已保全，不猜补缺失目标|
| plugin_operations（过期旧材料） | 授权旧资料副本id=1，plugin-entity删除快照，已超过七天产品恢复期；旧meta缺storage_contract | 原SQL／payload保持在只读原件；既有插件迁移已覆盖删除快照入口，但该真实样本的稳定身份与跨端转换未验收；不延长产品恢复期或新增归档引擎 | 统一旧资料阶段沿现有保全管道迁移；缺插件或身份依据则保留原件并报告缺口 |

## 逐项台账

“待复核／闭环”表示当前声明仍阻止完整准入，具体已实现部分将在该项调查时核对并补证。代码链接指向本次核对的声明位置。

### 1 · 正式宿主与稳定身份

library_identity／entity_identities表级已销项：来源与基线在登记后不可改绑，本机代次及确认快照隔离；12类目标沿共用目录、引用与删除退役装配。真实旧名称及目标原字段保全、出生独立对账、三端名称压力与原生候选发布通过，见[证据](b2-results.md#稳定来源与实体名称的出生校验)。普通完整应用、旧队列升级、真实全库与平台验收仍在全局门禁内。

| 项目                                                                                         | 完成情况                                                             |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [library_identity](/packages/db-schema/schema/main/11_content_contracts.replication.ts#L62)  | 已销项；来源／基线不可改绑，本机确认不发布；配对与候选原代次保全通过 |
| [entity_identities](/packages/db-schema/schema/main/11_content_contracts.replication.ts#L72) | 已销项；12类目标、名称出生／退役、真实旧资料与多端压力通过           |

### 2a · 资源、外部资料与来源生命周期

PDF三表已销项。pdfs的托管资源读写、索引／缩略图就绪、双端对话实时收发和删除清理已完成活跃业务闭环；现有证据见[PDF记录](b2-results.md#pdf业务销项与执行口径收口)。缺原件与不可归属旧材料转入下方统一缺口，不再阻塞pdfs或新增恢复实现。

已按以下三组完成，每组1～3个提交：组1为video_note_item、video_notes、audio_note_sources、audio_note_entries（88→84）；组2为web_link、web_clip、web_note、web_view_preference、entity_lineage（84→79）；组3为publish_selections、publish_history、resource_sync_blacklist、transcriptions（79→75）。复用resource-source@1、inline-notes@1、chat_session_records及已有正文／投影能力。

音视频普通删除入口复用共同会话准备；项目删除等同步事务内的旧removeByDomain消费者保留原JSONL供共同捕获读取，不在事务中新增文件恢复流程。学习项目普通删除已接共同锁外会话准备与事务内目录／拥有者删除；已启用复制时旧Markdown原件保留，随批次5学习资源规范化接管，不以删目录代替资源准备。

| 项目                                                                                       | 完成情况                                                           |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| [pdfs](/packages/db-schema/schema/main/10_core.replication.ts)                             | 已闭环：托管资源、活跃读写、双端对话与删除清理；孤立旧材料另记缺口 |
| [pdf_annotations](/packages/db-schema/schema/main/10_core.replication.ts)                  | 已闭环：旧节点／资源与键准备、原行保全、删除恢复及原连接消费者     |
| [pdf_bookmarks](/packages/db-schema/schema/main/10_core.replication.ts)                    | 已闭环：拥有者、载荷、并发删除、原操作载荷与两端旧行保全           |
| [video_note_item](/packages/db-schema/schema/main/10_core.replication.ts#L219)             | 已闭环：共同资源、正文引用、实际生产者与旧行准备                   |
| [video_notes](/packages/db-schema/schema/main/10_core.replication.ts#L220)                 | 已闭环：共同资源、正文引用、实际生产者与旧行准备                   |
| [audio_note_sources](/packages/db-schema/schema/main/10_core.replication.ts#L223)          | 已闭环：共同资源、正文引用、实际生产者与旧行准备                   |
| [audio_note_entries](/packages/db-schema/schema/main/10_core.replication.ts#L232)          | 已闭环：共同资源、正文引用、实际生产者与旧行准备                   |
| [web_link](/packages/db-schema/schema/main/40_resource.replication.ts#L77)                 | 已闭环：来源原件、正文持有、偏好归属及类型化谱系                   |
| [web_clip](/packages/db-schema/schema/main/40_resource.replication.ts#L81)                 | 已闭环：来源原件、正文持有、偏好归属及类型化谱系                   |
| [web_note](/packages/db-schema/schema/main/40_resource.replication.ts#L85)                 | 已闭环：来源原件、正文持有、偏好归属及类型化谱系                   |
| [web_view_preference](/packages/db-schema/schema/main/40_resource.replication.ts#L89)      | 已闭环：来源原件、正文持有、偏好归属及类型化谱系                   |
| [entity_lineage](/packages/db-schema/schema/main/40_resource.replication.ts#L93)           | 已闭环：来源原件、正文持有、偏好归属及类型化谱系                   |
| [publish_selections](/packages/db-schema/schema/main/40_resource.replication.ts#L111)      | 已闭环：目标／来源身份、共同资源、排除意图及本机执行边界           |
| [publish_history](/packages/db-schema/schema/main/40_resource.replication.ts#L113)         | 已闭环：目标／来源身份、共同资源、排除意图及本机执行边界           |
| [resource_sync_blacklist](/packages/db-schema/schema/main/40_resource.replication.ts#L115) | 已闭环：目标／来源身份、共同资源、排除意图及本机执行边界           |
| [transcriptions](/packages/db-schema/schema/main/40_resource.replication.ts#L118)          | 已闭环：目标／来源身份、共同资源、排除意图及本机执行边界           |

### 2b · 正文、历史、关系与完整拥有者

| 项目                                                                                                          | 完成情况                                                          |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [contents](/packages/db-schema/schema/main/10_core.replication.ts#L119)                                       | 已闭环：共同正文／契约、原位投影、旧起点保护与生产写入口          |
| [content_documents](/packages/db-schema/schema/main/11_content_contracts.replication.ts#L66)                  | 已闭环：共同正文／契约、原位投影、旧起点保护与生产写入口          |
| [content_document_states](/packages/db-schema/schema/main/11_content_contracts.replication.ts#L70)            | 已闭环：共同正文／契约、原位投影、旧起点保护与生产写入口          |
| [content_entity_relations](/packages/db-schema/schema/main/11_content_contracts.replication.ts#L79)           | 已闭环：共同关系投影、稳定无向端点、创作板拥有者及忽略集合        |
| [content_contract_definitions](/packages/db-schema/schema/main/11_contract_definitions.replication.ts#L6)     | 已闭环：共同正文／契约、原位投影、旧起点保护与生产写入口          |
| [content_document_blocks](/packages/db-schema/schema/main/13_content_blocks.replication.ts#L6)                | 已闭环：共同资源、正文基线／拥有者、导入来源与撤销                |
| [document_history_entries](/packages/db-schema/schema/main/13_content_blocks.replication.ts#L11)              | 已闭环：共同归档／资源／退役、原输入保留及发布屏障                |
| [document_history_payloads](/packages/db-schema/schema/main/13_content_blocks.replication.ts#L13)             | 已闭环：共同归档／资源／退役、原输入保留及发布屏障                |
| [content_history_retirements](/packages/db-schema/schema/main/14_content_history_versions.replication.ts#L40) | 已闭环：共同归档／资源／退役、原输入保留及发布屏障                |
| [content_history_resources](/packages/db-schema/schema/main/14_content_history_versions.replication.ts#L48)   | 已闭环：共同归档／资源／退役、原输入保留及发布屏障                |
| [content_history_versions](/packages/db-schema/schema/main/14_content_history_versions.replication.ts#L53)    | 已闭环：共同归档／资源／退役、原输入保留及发布屏障                |
| [content_import_origins](/packages/db-schema/schema/main/15_content_import_origins.replication.ts#L10)        | 已闭环：共同资源、正文基线／拥有者、导入来源与撤销                |
| [cards](/packages/db-schema/schema/main/10_core.replication.ts#L164)                                          | 已销项：通用断链扫描，同事务原行保全／清理，真实2条与原生基线核验 |
| [articles](/packages/db-schema/schema/main/10_core.replication.ts#L168)                                       | 已闭环：共同资源、正文基线／拥有者、导入来源与撤销                |
| [daily_notes](/packages/db-schema/schema/main/10_core.replication.ts#L177)                                    | 已闭环：正文／历史持有、图片资源、双端生产者与旧分段接管          |
| [diary_entries](/packages/db-schema/schema/main/10_core.replication.ts#L181)                                  | 已闭环：正文／历史持有、图片资源、双端生产者与旧分段接管          |
| [diary_segments](/packages/db-schema/schema/main/10_core.replication.ts#L185)                                 | 已闭环：正文／历史持有、图片资源、双端生产者与旧分段接管          |
| [content_links](/packages/db-schema/schema/main/20_content.replication.ts#L42)                                | 已闭环：共同关系投影、稳定无向端点、创作板拥有者及忽略集合        |
| [compose_boards](/packages/db-schema/schema/main/10_core.replication.ts#L156)                                 | 已闭环：共同关系投影、稳定无向端点、创作板拥有者及忽略集合        |
| [knowledge_ai_insights](/packages/db-schema/schema/main/10_core.replication.ts#L157)                          | 已闭环：完整分析快照、独立处理、类型化引用与旧结果往返            |
| [content_ai_insights](/packages/db-schema/schema/main/10_core.replication.ts#L148)                            | 已闭环：完整分析快照、独立处理、类型化引用与旧结果往返            |
| [collaboration_bindings](/packages/db-schema/schema/main/10_core.replication.ts#L171)                         | 已闭环：出生保护、外部权威互锁、原基线续传与受管资源              |

### 2c · 持久会话、助理、操作历史与本机边界

| 项目                                                                                              | 完成情况                                                       |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| [chat_session](/packages/db-schema/schema/main/20_content.replication.ts#L18)                     | 已闭环：全部应用场景共用记录／资源，活动接收保护与移动分支切换 |
| [task_assistant_content_pin](/packages/db-schema/schema/main/51_task_assistant.replication.ts#L6) | 已闭环：本机撤销持有、捕获依赖与共同正文／历史保全             |
| [task_assistant_operation](/packages/db-schema/schema/main/51_task_assistant.replication.ts#L11)  | 已闭环：完整原始历史、来源执行／幂等隔离及保全升级             |
| [operation](/packages/db-schema/schema/main/10_core.replication.ts#L191)                          | 已闭环：不可变主体、出生引用、实际生产者及旧分页准备           |
| [operation_daily_counts](/packages/db-schema/schema/main/10_core.replication.ts#L215)             | 已闭环：共享存储装配、原时间区间失效与两端重算                 |
| [statistic](/packages/db-schema/schema/main/10_core.replication.ts#L218)                          | 已闭环：日期／类型逻辑槽、完整历史快照及稳定读取               |
| [operation_recovery](/packages/db-schema/schema/main/59_operation_recovery.replication.ts#L4)     | 已闭环：共同原件格式／分片、来源角色约束及双端准备／确认       |
| [workspace_preferences](/packages/db-schema/schema/main/10_core.replication.ts#L189)              | 已闭环：共同白名单语义及本机执行配置隔离                       |

### 3 · 白板、表格、项目与动态拥有者

| 项目                                                                                                      | 完成情况                                                   |
| --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| [white_board_contents](/packages/db-schema/schema/main/10_core.replication.ts#L116)                       | 已闭环                                                     |
| [white_boards](/packages/db-schema/schema/main/10_core.replication.ts#L161)                               | 已闭环                                                     |
| [whiteboard_documents](/packages/db-schema/schema/main/12_whiteboard_documents.replication.ts#L28)        | 已闭环                                                     |
| [whiteboard_document_pages](/packages/db-schema/schema/main/12_whiteboard_documents.replication.ts#L32)   | 已闭环                                                     |
| [whiteboard_entity_relations](/packages/db-schema/schema/main/12_whiteboard_documents.replication.ts#L36) | 已闭环                                                     |
| [data_tables](/packages/db-schema/schema/main/20_content.replication.ts#L43)                              | 已闭环                                                     |
| [data_table_views](/packages/db-schema/schema/main/20_content.replication.ts#L47)                         | 已闭环                                                     |
| [data_table_queries](/packages/db-schema/schema/main/20_content.replication.ts#L49)                       | 已闭环                                                     |
| [project](/packages/db-schema/schema/main/30_project.replication.ts#L4)                                   | 已闭环：共享编号、描述契约／资源、树根顺序与实际生产者     |
| [project_item](/packages/db-schema/schema/main/30_project.replication.ts#L5)                              | 已闭环：树关系稳定引用、正文持有、动态标题投影与非正文名称 |
| [database_item](/packages/db-schema/schema/main/31_module_split.replication.ts#L35)                       | 已闭环：共享编号、描述资源、动态表持有及查询／视图生命周期 |
| [vibe_learning_project](/packages/db-schema/schema/main/31_module_split.replication.ts#L39)               | 已闭环：共享编号、描述资源、原子打开状态与共同会话删除     |

### 4 · 待办、日历、周期与计时

| 项目                                                                                                   | 完成情况                                                  |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| [todo_item](/packages/db-schema/schema/main/50_learning.replication.ts#L240)                           | 已闭环：当前与截止／周期生产者、正文持有及本机标记边界    |
| [doc_task_settings](/packages/db-schema/schema/main/50_learning.replication.ts#L288)                   | 已闭环：稳定正文／task槽位、实际排除／转出与事务回滚      |
| [doc_task_group_names](/packages/db-schema/schema/main/50_learning.replication.ts#L310)                | 已销项：相邻准备声明、完整原行留底，真实7条与原生基线核验 |
| [todo_recurrence](/packages/db-schema/schema/main/50_learning.replication.ts#L324)                     | 已闭环：由规范历史生成本机当前规则                        |
| [todo_recurrence_completion](/packages/db-schema/schema/main/50_learning.replication.ts#L351)          | 已闭环：由规范例外生成本机完成缓存                        |
| [todo_calendar_mapping](/packages/db-schema/schema/main/50_learning.replication.ts#L367)               | 已闭环：已证明本机标记映射，不进入竞争事实                |
| [calendar_event](/packages/db-schema/schema/main/50_learning.replication.ts#L422)                      | 已闭环：规范记录投影及本机自动标记读取                    |
| [pomodoro_sessions](/packages/db-schema/schema/main/50_learning.replication.ts#L465)                   | 已闭环：仅已结束历史、循环字段保全、双端原事务与时长计划  |
| [pomodoro_calendar_mapping](/packages/db-schema/schema/main/50_learning.replication.ts#L507)           | 已闭环：规范历史日程归属、跨天关系、删除回滚与重试        |
| [doc_task_calendar_link](/packages/db-schema/schema/main/51_task_assistant.replication.ts#L16)         | 已闭环：正文出生引用、系列／日期成组校验和真实生产者      |
| [todo_schedule_occurrence](/packages/db-schema/schema/main/51_task_assistant.replication.ts#L46)       | 已闭环：规范日程／系列引用、待办出生校验及原日期原子组    |
| [todo_recurrence_history](/packages/db-schema/schema/main/51_task_assistant.replication.ts#L66)        | 已闭环：出生引用、规则codec、双端实际写入及旧准备         |
| [todo_occurrence_override](/packages/db-schema/schema/main/51_task_assistant.replication.ts#L80)       | 已闭环：别名准备、完成／跳过／撤销及独立改期              |
| [document_task_identities](/packages/db-schema/schema/main/53_document_task_changes.replication.ts#L6) | 已闭环：双端任务ID生产者、分批旧投影准备及错误保全        |
| [calendar_event_records](/packages/db-schema/schema/main/58_calendar_event_records.replication.ts#L33) | 已闭环：日程事实、单份正文持有、原子时间与旧来源准备      |

### 5 · 学习、闪卡、测验与漫步

| 项目                                                                                       | 完成情况                                     |
| ------------------------------------------------------------------------------------------ | -------------------------------------------- |
| [walk_visits](/packages/db-schema/schema/main/50_learning.replication.ts#L138)             | 已销项：当前目标稳定绑定、失联原行留底后清理 |
| [walk_daily_decks](/packages/db-schema/schema/main/50_learning.replication.ts#L142)        | 已销项：当前目标稳定绑定、失联原行留底后清理 |
| [flashcard_decks](/packages/db-schema/schema/main/50_learning.replication.ts#L146)         | 已闭环：原完整meta及牌组生命周期             |
| [flashcards](/packages/db-schema/schema/main/50_learning.replication.ts#L165)              | 已闭环：完整题目契约／资源与共同FSRS起点     |
| [flashcard_reviews](/packages/db-schema/schema/main/50_learning.replication.ts#L183)       | 已闭环：共同排期起点、评分与故障回滚         |
| [flashcard_references](/packages/db-schema/schema/main/50_learning.replication.ts#L193)    | 已闭环：稳定正文引用、持有及删除释放         |
| [vibe_learning_resources](/packages/db-schema/schema/main/50_learning.replication.ts#L197) | 已闭环：来源、转换原件／缩略图与正文持有     |
| [vl_note](/packages/db-schema/schema/main/50_learning.replication.ts#L201)                 | 已闭环：正文拥有者及实际编辑来源隔离         |
| [vl_quiz_set](/packages/db-schema/schema/main/50_learning.replication.ts#L205)             | 已闭环：规范测验拥有者与实际生产者           |
| [vl_quiz_item](/packages/db-schema/schema/main/50_learning.replication.ts#L209)            | 已闭环：完整题目契约／资源与五类输入         |
| [vl_quiz_record](/packages/db-schema/schema/main/50_learning.replication.ts#L213)          | 已闭环：实际作答快照及删除弱引用             |

### 6 · 插件持久资料

| 项目                                                                                   | 完成情况                                                                                                                   |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| [plugin_records](/packages/db-schema/schema/main/60_plugin.replication.ts#L8)          | 已销项；两端生产者、插件声明／迁移与增量契约通过，见[接线证据](b2-results.md#插件声明的两端持久化与插件侧迁移)             |
| [plugin_entities](/packages/db-schema/schema/main/60_plugin.replication.ts#L22)        | 已销项；两端生产者、插件声明／迁移与增量契约通过，见[接线证据](b2-results.md#插件声明的两端持久化与插件侧迁移)             |
| [plugin_links](/packages/db-schema/schema/main/60_plugin.replication.ts#L23)           | 已销项；两端生产者、插件声明／迁移与增量契约通过，见[接线证据](b2-results.md#插件声明的两端持久化与插件侧迁移)             |
| [plugin_operations](/packages/db-schema/schema/main/60_plugin.replication.ts#L112)     | 已销项；两端跨端手动恢复、来源日志隔离及共同捕获回传通过，见[证据](b2-results.md#插件最近删除的跨端手动恢复与来源隔离)     |
| [plugin_create_receipts](/packages/db-schema/schema/main/60_plugin.replication.ts#L25) | 已销项；跨端请求参数／目标出生、删除退役与两端旧回执升级保全通过，见[回执证据](b2-results.md#插件创建回执的跨端身份与退役) |
