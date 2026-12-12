# WebSocket 实时同步插件：调研、定稿与验收

状态：两阶段代码与机器验收已完成，按独立仓库整理提交；普通全库发布门禁继续关闭。下方原始调研保留为起点，实施决策以文首为准。

## 已确认的实施目标与任务列表

用户已授权完成 Phase A（SDK `listChanges/watch`、桌面／移动桥接、统一调度、Rust 本机捕获唤醒）与 Phase B（独立 `plugins/tau-plugin-sync-server` 仓库中的 Go 自部署服务和跨端插件），并分别验证与提交。首版采用同类插件可选能力、signal-only 推送、前台连接、内存游标；关闭自动同步仍允许手动同步。冷启动及游标失效先基线列举；connected 必补拉，断线仅降级不重绑。本机写入对实时提供方有界约 1 秒防抖，保留 1／5／10 分钟兜底、前台冷却与失败退避。

禁止改同步设置页面 UI、硬编码插件 ID、更改 `mainReplicationReleaseReady=false`、触碰 `output/` 真实数据库或泄露 Token／业务内容。Phase B 使用独立 Git 仓库，服务为纯 Go SQLite、独立字节／索引／通知／鉴权接口；验证真实双引擎、WS 重连补偿、竞态、静态编译、脚本运行及可用时的 Docker。

当前环境没有任务列表工具，沿用任务文档维护最小任务列表，始终只将一项标为进行中。

- [x] Investigate/Triage/Understand the problem：已核对未提交分钟级调度、插件规范和跨端 WS 签名，原有差异保全在仓库外；Go 可用，Docker daemon 暂未运行。
- [x] 完成 SDK、插件适配与桌面／移动订阅桥接，验证取消、范围和游标恢复契约。
- [x] 完成统一实时调度及 Rust 原生捕获唤醒，验证前后台、断线降级和关闭开关。
- [x] 交付独立 Go 服务端与规范插件，验证存储、索引、鉴权、WS 和部署路径。
- [x] 完成真实双客户端、构建及安全验收，沉淀权威架构与包级协议，分别提交两仓库；数据库同步总任务目录按用户要求继续保留。

后续任务在调查完成后按 SDK／桥接、调度／原生唤醒、Go 服务／插件、验收／提交分批添加。原有调度改动已在仓库外保存基线，不覆盖或回退其他工作。

## 实施契约与共同基线

本轮以目标文件中的两个可选方法为准：`listChanges(cursor?)` 返回 `{ changes: [{ path, type: "put" | "delete" }], cursor, resetRequired?, hasMore? }`；`watch({ signal, onChange, onState })` 返回可异步创建、异步关闭的句柄。`SyncProviderDefinition.create(config)` 和全部既有字节方法保持不变，不增加必选接口。能力从实际实例方法探测。库根在宿主适配器校验；同一远端空间中的其他库可产生额外唤醒，不会改变当前库的对象范围。

协议归零沿用 `b52541bc2`，分钟调度及本机配置端口沿用独立工作树已保存的共同提交 `ce8d06954`。本轮只在此基础上增加实时能力、桥接和原生唤醒，不修改另一位 Agent 的 `tau-auto-sync-engine` 工作树，不重复开展其冻结原库压测，不退役数据库同步总任务目录。

权威现状已替换更新至 [数据库增量复制](/docs/architecture/database-replication.md)；包级可选契约见 [SDK 说明](/packages/plugins/README.md)。自部署服务和跨端插件由公开仓库 [tau-plugin-sync-server](https://github.com/LastKnightCoder/tau-plugin-sync-server) 维护，主仓通过 Git 子模块 `plugins/tau-plugin-sync-server` 固定版本。该服务的 HTTP／WS 协议与部署步骤分别维护在其 `docs/protocol-v1.md` 和 `README.md`。

## 机器验收（2026-12-11）

| 检查                                                                                                                 | 实测结果                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm --filter @tau/plugins check`、`pnpm --filter @tau/database-replication check`、Desktop / Mobile `tsc --noEmit` | 四处类型检查通过                                                                                                                                                                 |
| `pnpm --filter @tau/plugins build`、Desktop `vite build --configLoader runner`、Mobile `vite build`                  | SDK 和双端生产前端构建通过；Desktop 同时构建 main/preload                                                                                                                        |
| `node apps/desktop/scripts/verify-renderer-startup.mjs`                                                              | 实际隔离生产启动通过，覆盖同步桥握手与回执、主窗口、内容转换及插件窗口；未作视觉验收                                                                                             |
| SDK 同步、提供方及 WebSocket 桥四个定向测试文件                                                                      | 28 项通过，覆盖监听创建失败重试、并发关闭、迟到句柄与迟到握手释放                                                                                                                |
| `network / plugin-provider / desktop-host / realtime / scheduler` 五个 eval 文件                                     | 71 项通过；检查点字节与官方 S3 32 轮压力门控均实际开启                                                                                                                           |
| `capture-registration.eval.test.ts`，开启 `TAU_CAPTURE_REGISTRATION_STRESS=1`                                        | 7 项通过，实际驱动 Rust 进程；捕获故障、COMMIT／崩溃、紧凑身份和轻量行见证均沿逻辑接口核验                                                                                       |
| `large-field / peer-watermark` eval                                                                                  | 12 项通过，包含 Node/WASM 超过 16 MiB 字段及设备水位行为                                                                                                                         |
| Desktop `plugin-sync.test.ts` 与 `plugin-sync.guard.test.ts`                                                         | 7 项通过，覆盖窗口／订阅归属、退订后的迟到事件和零插件 ID 分支                                                                                                                   |
| Mobile `replica-background / replica-host-schedule / replica-notices / replica-realtime-lifecycle / transport`       | 22 项通过；前后台与原生提交通知消费使用真实同步核心和 fake timers                                                                                                                |
| Rust `database::main_connection::tests` 与 `database::capture`                                                       | 4 + 21 项通过；独立文件连接复用唤醒、监听关闭及通知失败不影响已提交数据均已验证。capture 套件中的交互端口为 harness，另由上述 7 项跨进程验收实际驱动，不把它当成已独立执行的单测 |
| `cargo clippy --all-targets -- -A clippy::all -D warnings`                                                           | 通过                                                                                                                                                                             |
| 插件／数据库／桌面启动／白板边界、`pnpm db:schema:check` 及 `pnpm check:docs`                                        | 通过，协议保持 1；普通全库发布门禁保持 false；文档检查仅有两篇既有过期 notes 警告                                                                                                |
| 独立仓库 `cd server && go test -race ./...`、`go vet ./...`                                                          | 12 项 Go 测试及静态检查通过：原子写、事务与单调序号、鉴权／空间、WS／超时、裁剪恢复、慢订阅与关闭                                                                                |
| `CGO_ENABLED=0 go build`                                                                                             | 本机 arm64 二进制通过；Linux arm64 交叉产物经 `file` 确认为静态 ELF                                                                                                              |
| `./server/scripts/start.sh` 与二进制 `-healthcheck`                                                                  | 实际启动，healthz / readyz 均 200，健康检查退出 0，SIGTERM 退出 0，日志令牌审计通过                                                                                              |
| Docker                                                                                                               | 本机无运行中的 daemon，未宣称镜像构建或容器实测；`docker compose config --quiet` 已用仓库外凭据文件验证                                                                          |
| 插件依赖／类型／单测／打包                                                                                           | 仓库外注册表冻结安装通过；按作者规范在另一仓库外副本注入本地 SDK tarball，类型检查、真实 Go 集成测试 3 项、`node package.mjs` 全通过                                             |
| ZIP 内容                                                                                                             | 仅 `<plugin-id>/main.js`、`<plugin-id>/manifest.json`；三端 targets 和 integrity 已核验，无服务端、二进制、依赖或凭据                                                            |
| 独立仓库 `pnpm test:e2e`                                                                                             | 1 项完整联调通过：真实插件／桌面消息桥／HTTP／WS／两个真实复制引擎；60 秒周期前在秒级收敛，WS 断线期间并发与乱序上传，重连补齐；2 MiB 大字段、二进制及批量删除通过               |

核心回归的实际命令为：

```sh
TAU_CHECKPOINT_BYTES=1 TAU_REPLICA_OWNER_STRESS=1 pnpm --filter desktop exec vitest run \
  --config src-electron/eval/replication/vitest.config.ts \
  src-electron/eval/replication/network.eval.test.ts \
  src-electron/eval/replication/plugin-provider.eval.test.ts \
  src-electron/eval/replication/desktop-host.eval.test.ts \
  src-electron/eval/replication/realtime.eval.test.ts \
  src-electron/eval/replication/scheduler.eval.test.ts --silent=passed-only

TAU_CAPTURE_REGISTRATION_STRESS=1 pnpm --filter desktop exec vitest run \
  --config src-electron/eval/replication/vitest.config.ts \
  src-electron/eval/replication/capture-registration.eval.test.ts --silent=passed-only
```

独立插件开发验证使用 `pnpm --config.verifyDepsBeforeRun=false check / test / test:e2e`（三条独立命令）；此参数只避免 pnpm 自动重装指向仓库外验证副本的 node_modules，不跳过类型或测试。正式注册表锁文件不含 file/link 依赖。SDK 未发行新类型前不能将这份本地验证冒充 npm 已发布 SDK 验证。

独立仓库服务端提交为 `7b241c5`，插件及双引擎验收提交为 `9a64053`，文档收口 HEAD 为 `33ec47f`；主仓库验收夹具收口提交为 `a67a71342`。本轮只使用新建合成资料库／临时目录，没有访问既有 `output/` 用户样本；不替代另一位 Agent 的冻结原库、安装包或真机产品流程验收。未执行推送、合入 master、公开发行或外部部署。

以下保留实施前调研，作为原始问题、A／B／C 比较和设计理由的快照；其中“已有／缺口／待确认”均对应调研当时，不代表当前实现状态。当前裁决以文首及本节为准。

目标：在既有数据库增量复制与纯字节同步插件架构上，以 WebSocket 通知降低多端同步延迟，同时保留断线、漏推、乱序和重复输入下的数据完整性。

调研日期：2026-12-10。工作区：`/Users/t.xiong/.codex/worktrees/tau-auto-sync/editor`，分支：`codex/tau-auto-sync`，调研起始 HEAD：`34c45861c`。工作区已有未提交改动，读取期间文件仍有变化；下述现状来自当时实际读取的文件，不仅是 HEAD。代码入口按文件与符号定位，避免行号随并行工作漂移。

## 范围、授权与讨论结论的身份

- 用户要求先只读调研真实代码，围绕六项问题讨论，不修改实现代码。
- 用户随后要求将调研、建议、对比图表与待拍板项保存到文档，供其他 Agent 评审。
- 调研阶段未确认插件类别、接口、调度、后台承诺或游标持久化方案；其后目标文件已确认文首的实施范围。
- 原始调研只新增本文并更新索引；后续实现及验收由文首确认的目标另行授权。
- 普通全库同步仍受现有独立上线门禁约束。本文评价传输与插件扩展边界，不把回环验证或静态调研当作普通桌面／手机产品验收。

核心要求：秒级前台多端同步；服务端只管字节、目录索引与通知；不参与业务合并、业务锁或业务共识；宿主零插件 ID 特判；现有 WebDAV、S3、OSS、网盘插件的 SDK 契约与存储格式不受破坏。

## 推荐摘要

推荐沿用同一类同步插件，将 `changes` 与 `watch` 开放为独立可选能力；新实时服务插件同时实现两者。首版采用方案 A：WebSocket 只发送轻量唤醒，数据经现有对象与游标通道补拉，所有触发继续进入同一个串行同步泵。

主要缺口是 SDK、插件主动通知桥接、会话级取消、连接状态调度，以及移动端本机原生提交后的主动唤醒。无需另建同步引擎或让服务端解释业务事件。服务端持久变更索引优先，客户端游标首版继续只放会话内。

## 一、真实代码现状核查

### 同步核心与提供方会话

| 位置／符号                                                                                                | 已有事实                                                                                                          | 缺口或限制                                                                         |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [transport.ts](/packages/database-replication/src/transport.ts) 的 `ReplicaObjectProvider`                | 必选 `get/putImmutable/list`，可选 `changes/watch/deleteObjects`；`changes` 返回 `names/cursor/hasMore`           | `watch` 只有变化回调和同步退订函数，没有连接状态                                   |
| `AutomaticReplicaSync.start`                                                                              | 订阅整个 `libraryRoot`；本机 `origin=local`、推送、定时器均可唤醒；启动必做一轮                                   | 本机与推送触发没有短防抖；没有按实时状态切换调度                                   |
| `AutomaticReplicaSync.flush/pump`                                                                         | 单个 `task` 串行执行；运行中唤醒通过 `dirty` 合并；周期轮询在已有任务时不反复标脏                                 | 连续推送仍可能导致持续补轮；失败路径会清除 `dirty`，目前靠后续周期轮询恢复         |
| 当前事件发现                                                                                              | 本协议事件目录优先用 `changes`；不支持时分页列举；兼容旧事件轨道仍有独立列举                                      | `changes` 不是覆盖全部控制目录的统一增量索引消费器，推送仍应覆盖整个库根           |
| `#providerCursor`                                                                                         | 只存在当前同步实例内；收件耐久后推进；游标过期重置传输缓存并重新补拉                                              | 没有客户端游标持久化；过期后调用 `changes(prefix, undefined)`，不自动切换到 `list` |
| [provider-session.ts](/packages/database-replication/src/provider-session.ts) 的 `ReplicaProviderSession` | 懒连接、共用在途连接任务、接续底层真实订阅和游标；旧提供方通知与迟到结果隔离；暂停取消、排空并释放迟到实例        | 代理自身始终存在 `watch()`，不能据其方法存在性判断底层支持推送；连接状态未公开     |
| 提供方重绑                                                                                                | 先解除旧订阅并释放原实例，再创建后继；清理失败拒绝并行另开；通过 `ReplicaProviderSessionChanged` 要求重新核验远端 | WS 暂时断线不应被当作提供方身份变化，否则会无谓重置传输状态                        |

### 插件 SDK、适配器与跨端链路

| 位置                                                                                                                | 已有事实                                                                                                           | 尚未打通                                                                                        |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| [sync.ts](/packages/plugins/src/sync.ts) 的 `SyncProvider`                                                          | `uploadFile/downloadFile/fileExists/listFiles/createFileIfAbsent`，可选 `deleteObjects`；`create(config)` 创建实例 | 没有 `changes/watch`，没有会话级取消信号                                                        |
| [provider-host.ts](/packages/plugins/src/provider-host.ts) 的 `RendererSyncRegistry`                                | `open/call/close`；实例方法完整性检查；`capabilities.deleteObjects` 从实际方法探测                                 | 没有订阅／退订协议、主动通知出口和连接状态；关闭只等请求并删除会话，没有提供方网络清理调用      |
| [plugin-provider.ts](/packages/database-replication/src/plugin-provider.ts) 的 `PluginReplicaProvider`              | 库根限制、路径校验、请求前后归属复核、不可变创建确认、对象预算、可选删除探测                                       | 没有适配 `changes/watch`；`listFiles` 先取完整列表，再排序并按 256 项切片，不是真正远端增量分页 |
| [plugin-sync.ts](/apps/desktop/src-electron/main/services/plugin-sync.ts)                                           | main 只登记与转发，不执行插件；会话绑定窗口；窗口释放／导航／退出撤销归属                                          | 只有请求／回复，没有 renderer 主动发出的同步变化事件                                            |
| [sync-bridge.ts](/apps/desktop/src/app/plugins/sync-bridge.ts) 与 [消息类型](/apps/desktop/shared/sync-renderer.ts) | renderer 接收操作、执行注册表并回执                                                                                | 没有订阅消息及状态消息；错误只重建 `Error.name`，不会恢复核心错误类的 `instanceof`              |
| [桌面 host.ts](/apps/desktop/src-electron/main/modules/database-replication/host.ts)                                | 共用提供方会话；本机先就绪，再启动网络；暂停／恢复／关闭与会话代次已有保护                                         | `AutomaticReplicaSync` 的轮询参数固定传入 `1000ms`                                              |
| [移动 replica.ts](/apps/mobile/src/app/plugins/replica.ts)                                                          | 同一注册表创建插件会话，配置、插件启用状态及库作用域前后复核，复用相同适配器                                       | 因 SDK 与适配器缺口，尚无同步推送出口                                                           |
| [移动 replica-host.ts](/apps/mobile/src/services/replica-host.ts)                                                   | WebView 持有自动同步器与提供方；独立 Worker 执行规划；隐藏暂停，前台及 online 恢复；关闭排空                       | 默认 `1000ms`；未见原生业务提交直接唤醒 `sync.flush()` 的链路                                   |

移动端最后一项会影响降频方案：原生 [capture.rs](/apps/mobile/src-tauri/src/database/capture.rs) 将业务变化与捕获队列同事务保存，[replica-endpoint.ts](/apps/mobile/src/services/replica-endpoint.ts) 在规划端点被调用时消费队列。Worker 的 `committed` 转发存在，但不能据此认定所有原生业务写入已经主动唤醒网络同步。现有 [replica-notices.ts](/apps/mobile/src/services/replica-notices.ts) 主要刷新读取消费者。在线巡检降频前，必须补齐本机提交唤醒，否则手机上传延迟可能反而增大。

### 已有 WebSocket 网络能力与参考实现

- 插件已有 [websocket.ts](/packages/plugins/src/websocket.ts) 的 `context.websocket.connect()`，支持请求头和 `AbortSignal`；[host.ts](/packages/plugins/src/host.ts) 将插件生命周期信号与调用方信号组合。
- 桌面已有 [plugin-websocket.ts](/apps/desktop/src-electron/main/services/plugin-websocket.ts) 网络服务；移动 [transport.ts](/apps/mobile/src/app/plugins/transport.ts) 已将 WS 操作桥接到 [plugin_socket.rs](/apps/mobile/src-tauri/src/plugin_socket.rs)。同步插件不需要重建 WS 网络层。
- 共用 [websocket-bridge.ts](/packages/plugins/src/websocket-bridge.ts) 已有地址、请求头和消息／队列预算校验；当前只允许安全公网 `wss`，回环测试可用 `ws`。
- [local-relay.ts](/apps/desktop/src-electron/main/modules/database-replication/local-relay.ts) 已提供 HTTP 不可变对象、持久变更序号、世代及范围绑定游标、WS 对象名广播。对象及变更记录同事务保存后广播。
- 其中 `LoopbackReplicaProvider.watch` 仅按收到的名字过滤前缀并调用 `changed`，没有自动重连、订阅生效确认、连接状态或重连补拉；服务端是回环、共享令牌的验证服务，不具备生产多租户订阅隔离，不能直接作为托管／自部署生产方案。

### 设置与文档边界

当前增量同步实际为 1 秒轮询，未接入 1／5／10 分钟频率。[桌面设置类型](/apps/desktop/src/stores/useSettingStore.ts) 仍有旧 `autoSyncEnabled` 字段，但不能把它视为已接通增量调度；增量启停由资料库登记及宿主的 `enabled` 约束决定。移动设置也没有现成的增量轮询频率契约。

现有 `checkUpdateOnLaunch` 及 [AutoSyncManager](/apps/desktop/src/components/AutoSyncManager/index.tsx) 面向旧整库协议的版本探测与轻提醒，不是增量自动同步总闸。移动增量生命周期已经会在隐藏时暂停，前台恢复时启动或补做一轮。

已阅读的权威架构边界是 [database-replication.md](/docs/architecture/database-replication.md) 和 [storage-sync.md](/docs/architecture/storage-sync.md)：前者明确通知降低延迟、分页补拉负责完整性；后者描述未登记增量库的整库覆盖与分块搬运。实时通知不能把旧整库覆盖变成并发合并，也不能绕过已登记库的覆盖互锁。

## 二、问题 1：与现有同步插件的关系

建议继续使用 `defineSyncProvider`，不新增专用实时插件类别。`changes` 降低发现新增对象的成本，`watch` 降低发现变化的延迟，两项能力独立可选。

| 提供方能力                   | 宿主发现远端变化的方式       |
| ---------------------------- | ---------------------------- |
| 只有对象接口                 | 定时完整列举                 |
| 对象接口＋`changes`          | 定时游标补拉                 |
| 对象接口＋`watch`            | 推送唤醒后完整列举，定时兜底 |
| 对象接口＋`changes`＋`watch` | 推送唤醒后游标补拉，定时兜底 |

SDK 保留所有组合；新实时服务插件建议同时提供可靠 `changes` 与 `watch`。旧插件不增加必填方法，不更改远端对象布局，不按插件 ID 特判。插件安装于旧宿主的能力支持范围仍应沿现有最低宿主版本约束表达。

服务端只负责：对象字节存取、不可变创建、目录／变更索引、鉴权和范围订阅、变化通知。索引序号只是发现对象的位置，不决定业务事件排序，不参与合并、设备水位、锁或 GC 授权。原子不可变创建属于字节存储语义，不是业务锁。

SDK 契约零破坏与调度行为零变更是两件事：可选方法不影响旧实现；若把普通插件从固定 1 秒轮询改为分钟级，则是需要用户明确确认的行为变化。

## 三、问题 2：SDK、IPC 与生命周期的最小扩展

以下描述接口职责，不是已确定的 TypeScript 签名。

| 接口／消息   | 输入与输出                                      | 语义与失败行为                                                                         |
| ------------ | ----------------------------------------------- | -------------------------------------------------------------------------------------- |
| 会话创建     | 配置、宿主管理的会话级 `AbortSignal`            | 暂停／切库取消该实例；现有只接收 `config` 的插件继续有效                               |
| `changes`    | `prefix + cursor?` → `names + cursor + hasMore` | 游标不透明且绑定范围；回执校验名称、数量／字节预算、分页前进与类型；过期使用稳定错误码 |
| `watch`      | `prefix + observer + signal` → 可释放订阅       | 注册不等待长连接永久结束；异步报告变化与状态；取消后立即停止交付                       |
| capabilities | 从实际实例探测 `changes/watch/deleteObjects`    | 沿用删除能力模式，不增加另一套静态声明；底层不支持时不能用代理空方法伪装               |
| 订阅关闭     | 撤销交付资格、取消网络、等待释放                | 幂等；迟到创建资源归原会话清理；清理失败不并行另开                                     |

状态至少包含：`connected`、`reconnecting`、`disconnected`。初始未确认连接一律按订阅不可依赖处理。`connected` 只在服务端确认当前库范围订阅生效后报告，不能直接等同于 `WebSocket.OPEN`。插件负责协议心跳、失活检测和 WS 退避重连；宿主负责同步任务的调度及请求失败重试。同步 phase 与连接状态分别保留，在线不代表数据同步成功。

桌面需新增 main → renderer 的订阅／退订操作，以及 renderer → main 的变化／状态事件。事件至少关联宿主登记的 `session` 和 `subscription`；服务端连接恢复需要可区分本次有效订阅，防止旧连接迟到的状态覆盖新连接。回调函数不直接经 IPC 传递。

移动端复用同一注册表契约，通知直接唤醒 WebView 中的自动同步器。Worker 继续负责共享规划，Rust 继续负责耐久存储及已有 WS 网络传输，无需再建立一条通知绕经 Worker／Rust 的调度通路。

作用域隔离要求：

- 在复制会话打开时固定允许的 `libraryRoot`；订阅前缀必须在该范围内。现有 [objects.ts](/packages/database-replication/src/objects.ts) 的库根由来源与分支 epoch 推导。
- IPC 接收方校验实际 sender、窗口、会话、订阅及生命周期归属，不接受通知自行声明“当前库”。
- 插件及服务端都按鉴权身份限制订阅范围；客户端前缀过滤不是服务端隔离。
- 资料库分支 epoch、协议 `protocolEpoch`、本机生命周期代次、服务端游标世代各有职责，不能混作同一个版本。
- 事件不传凭据或完整配置；日志沿既有摘要化诊断，不记录令牌、签名地址和敏感原文。

生命周期要求：自动同步暂停、切库、插件停用、运行时重建、窗口退出、移动后台挂起时，先撤销会话交付资格，再取消信号／订阅，排空已发请求和释放迟到资源；新会话等待旧清理完成。已有 `Disposable` 支持异步释放，可以复用。核心目前同步返回的退订函数与跨进程异步释放之间，需由适配层立即失效回调、在所属会话关闭时等待释放，或在正式接口定稿时统一释放契约，不能静默丢弃退订 Promise。

两个必须明确的失败边界：

1. WS 暂时无法连接应异步报告订阅状态，不能让普通对象读写随之不可用。现有 `ReplicaProviderSession` 会清理同步订阅绑定失败的提供方，因此 `watch` 的暂时网络失败与非法参数／宿主错误应区分。
2. `ReplicaProviderCursorExpired` 经现有桌面错误桥后不保留实例类型。需要稳定错误码并由适配器还原核心错误，移动链路采用同一语义。不能只依赖错误文本匹配。

## 四、问题 3：实时状态与定时轮询如何自动切换

所有唤醒进入同一个串行同步泵，首版继续执行既有同步轮次，不先拆独立的上传、拉取和实时引擎。能力决定是否可以订阅，订阅状态决定能否降低定时频率，用户启停意图决定是否允许联网。

下表是建议目标策略，`T` 是待确认的定时兜底间隔，当前实际值仍为 1 秒。

| 状态                    | 本机上传           | 远端拉取              | 定时与失败策略                             |
| ----------------------- | ------------------ | --------------------- | ------------------------------------------ |
| 实时订阅在线            | 提交后短防抖唤醒   | 推送合并唤醒          | 按 `T` 兜底对账，不取消定时恢复路径        |
| WS 重连中，对象接口可用 | 继续正常上传       | 按 `T` 补拉           | 插件对 WS 退避重连，宿主不等待 WS 才收发   |
| 整体网络失败            | 保留耐久队列       | 等待重试              | 同步请求指数退避＋抖动，网络恢复可提前尝试 |
| 普通无推送插件          | 保持本机提交唤醒   | 按 `T` 列举或游标补拉 | 失败后有限退避                             |
| 自动同步关闭／暂停      | 本机编辑与捕获继续 | 不自动联网            | 取消订阅及定时任务，重连不能越过总闸       |
| 手机隐藏／挂起          | 原生耐久队列保留   | 暂停网络              | 回前台重建会话并补拉                       |

本机短防抖可从几百毫秒量级开始，必须有最迟触发界限，不能因持续输入一直不上传。推送合并为待处理标记，运行中再来通知至少补做一轮。周期任务仍避免在慢轮次中持续标脏；连续真实变化也需有批次／让出执行机会，不能让启动就绪或资源清理被通知风暴拖住。

网络失败后，新本机输入或重复推送只保留待处理标记，不能每次绕过退避重新请求。暂时 WS 断线不设置提供方 `isCurrent=false`；配置、窗口归属或存储目标变化才走真正的重绑与远端重核路径。

```mermaid
stateDiagram-v2
    state "停止／手机后台" as Stopped
    state "普通轮询" as Polling
    state "重连中＋轮询兜底" as Recovering
    state "订阅在线＋推送唤醒" as Live

    Stopped --> Polling: 启用且无 watch
    Stopped --> Recovering: 启用且有 watch
    Recovering --> Live: 订阅确认并触发补拉
    Live --> Recovering: 连接失效
    Polling --> Stopped: 暂停／关闭
    Recovering --> Stopped: 暂停／隐藏
    Live --> Stopped: 暂停／隐藏
```

设置语义建议：

- 自动同步开关是总闸；重连、online、前台事件都不能擅自恢复已暂停的资料库。
- 1／5／10 分钟若正式引入，定义为定时兜底频率，不限制本机即时上传和推送响应。
- 自动同步允许时，回前台恢复活动会话并补拉一次；新订阅确认后也必须补拉，不能依赖重连期间没有丢通知。
- 旧 `checkUpdateOnLaunch` 保留其整库版本探测语义，不直接充当增量同步开关。
- 若旧插件连调度行为也要求零变更，首阶段仅对支持实时能力的插件降低轮询，普通插件保留 1 秒；是否统一成分钟档位由用户裁决。
- 移动原生本机提交的唤醒链路必须先补齐，再降低在线轮询频率。

## 五、问题 4：Missed Push 的防漏设计

完整性原则：漏掉任意一条推送，最多延迟发现变化，不能永久漏掉数据。推送不能携带唯一状态，也不能直接推进游标、应用水位或 GC 资格。

四道保障共同成立：

1. 服务端先耐久保存对象和变更索引，再发送通知。广播失败不影响可重读状态；不要求建立可靠推送队列来证明业务完整性。
2. 每次订阅确认成功，包括首次连接和重连，都从宿主已确认游标补拉。
3. App 回前台、暂停后恢复或重新创建会话时补拉，旧会话内游标丢失也可重扫。
4. 订阅在线仍保留低频定时兜底，覆盖静默断链、推送漏发、切库边界和服务端通知链故障。

```mermaid
sequenceDiagram
    participant H as 宿主同步器
    participant P as 插件
    participant S as 服务端

    Note over P,S: WS 断开期间
    S->>S: 耐久保存对象与变更序号
    P->>S: 重新订阅指定库范围
    S-->>P: 订阅生效确认
    P-->>H: connected（当前订阅）
    H->>P: 从已确认游标 C 补拉
    P->>S: changes(C) 与对象读取
    S-->>P: 变更页和原字节
    P-->>H: 交付结果
    H->>H: 校验并耐久收件后推进游标
    S-->>P: 同期又有变化通知
    P-->>H: changed
    H->>H: 标记 dirty，补做下一轮
```

先确认订阅、再补拉，可关闭“先拉完、后订阅”的空窗：订阅生效前的变化由补拉覆盖，生效后的变化由通知或后续兜底覆盖。补拉与推送并发只产生再次唤醒，不启动第二条游标写入通路。

### `changes` 游标的完整契约

- 客户端将游标视为不透明值，不按字符串大小判断单调性。
- 服务端内部序号持久单调，不依赖内容哈希名字的字典序；分页后新增但名字更早的对象也必须能发现。
- 游标绑定服务端存储世代、鉴权范围／库前缀和变更位置。重建、回滚或日志保留范围不能覆盖旧位置时，明确返回过期。
- 当前核心在过期后调用 `changes(prefix, undefined)`，不会自动切换 `list`。因此无游标读取必须能完整枚举该范围当前可读取对象，不能只返回保留日志的尾部；必要时插件内部以完整清单恢复。
- `hasMore=true` 时必须有可处理条目且游标前进，不能循环；当前核心不接受空页但仍宣称还有更多的返回。适配层应将服务端的过滤空窗转换为合法分页语义。
- 成功读取并耐久收件后才确认下一游标；失败、对象暂不可读或大字段缺片不能静默跨过。
- 推送给出的任何游标都不能覆盖宿主已确认的、按特定事件前缀消费的游标。
- 服务端世代变化走已有恢复路径，重新核验检查点和缺失事件；保留本机事实、身份与队列。该恢复依赖仍有耐久原件或已核验替代材料，不承诺恢复所有副本都丢失的数据。

本地 relay 的世代、前缀摘要、持久序号及删除后序号不回退是可参考的已有语义。客户端游标目前仅在会话内，进程重开通过重扫及耐久收件去重恢复；首版建议保留这一设计。服务端持久索引服务于可靠补拉，客户端游标持久化主要优化冷启动，二者不能混同。

## 六、问题 5：乱序、重复与新增竞态核查

结论：已有核心具备乱序、重复输入下的收敛机制；通知链仍须保证最终发现并交付全部必要原件。Lamport 不负责发现漏包，WS 在线不证明收件完整。

| 底座                 | 真实代码中的行为                                                                         | 依据                                                                                                                                                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 不可变内容寻址       | 事件按帧字节摘要命名，接收重新计算并核对摘要；插件不可变写入确认不明时回读校验           | [transport.ts](/packages/database-replication/src/transport.ts)、[plugin-provider.ts](/packages/database-replication/src/plugin-provider.ts)                                                                                        |
| 双层去重与歧义保全   | 收件按编码摘要保存，逻辑事件按事件 ID 保存；同 ID 不同载荷隔离，不采用先到者             | [store.ts](/packages/database-replication/src/store.ts) 的 `receive`                                                                                                                                                                |
| Lamport              | 接收取本机与远端逻辑时钟最大值，本机生成后继事件时递增；不依赖设备时间                   | `store.ts` 的 `receive` 与本机事件生成路径                                                                                                                                                                                          |
| 确定性合并与约束重算 | 按逻辑版本、actor、序号排序；引用及约束参与规划；依赖等待；迟到事件可更正暂定物化结果    | [merge.ts](/packages/db-schema/src/replication/merge.ts)、`store.ts` 的规划及 `reconcile`                                                                                                                                           |
| 重复唤醒             | 单个 `task` 串行执行，运行中合并为 `dirty`，不按通知数并行开轮次                         | `transport.ts` 的 `flush/pump`                                                                                                                                                                                                      |
| 库及协议隔离         | 检查来源／分支 epoch，按协议代次兼容读取；不兼容或无效原件保留并报告                     | `store.ts`、`transport.ts`                                                                                                                                                                                                          |
| 大字段缺片           | 分片、页、根与整字段校验完成前不接纳；缺片保留游标，独立事件仍可继续                     | [large-field-transport.ts](/packages/database-replication/src/large-field-transport.ts)、`transport.ts` 的 `fieldClosure/receiveNames`                                                                                              |
| GC 水位和屏障        | 只按连续已结清前缀推进；等待、缺包、歧义及无合格裁决的冲突阻断；裁剪另核全设备及替代材料 | [applied-horizon.ts](/packages/database-replication/src/applied-horizon.ts)、[rollup-maintenance.ts](/packages/database-replication/src/rollup-maintenance.ts)、[resource-gc.ts](/packages/database-replication/src/resource-gc.ts) |

传输游标与已应用水位不同：事件已耐久收件但等待业务依赖时，可以推进传输游标，后续由规划重算；应用水位仍等待。大字段闭包未齐、事件尚未按正常路径耐久接纳时，当前传输保留游标。无效或不兼容输入即使已耐久收件，也必须继续保留错误状态，不能因去重变成空闲。

新增链路需要防住的边界：

1. 重连补拉与推送同时到达：只唤醒同一个泵，不并行修改游标。
2. 游标过期的错误类型跨 IPC 丢失：统一稳定错误码及核心类型恢复。
3. 订阅建立迟到与切库／暂停竞争：立即撤销本机交付资格，迟到资源只回收，不重新激活。
4. 临时断线被误判为提供方换代：WS 状态独立于实例归属，避免无谓重置缓存与上传水位。
5. 连续推送、自身上传回声及字段分片通知风暴：合并防抖，保留最后一次唤醒，不每条开任务。
6. 失败后清掉唤醒：低频模式下必须显式安排重试期限，不能仅寄望下一次推送。
7. 订阅只覆盖事件目录：保留库根订阅，覆盖规则、设备、滚动材料、控制原件和字段补片。
8. 移动本机原生提交未主动唤醒：补齐后再降轮询，否则手机上传变慢。
9. 状态误报：连接在线不等于数据同步成功，游标前进不等于应用或 GC 水位前进。
10. WS 已连而订阅未生效、半开连接长期未察觉：以订阅确认和心跳判定可依赖状态，轮询兜底始终保留。

## 七、问题 6：A／B／C 的投入产出与推荐

| 方案                        | 收益                                         | 新增复杂度与边界                                         | 推荐               |
| --------------------------- | -------------------------------------------- | -------------------------------------------------------- | ------------------ |
| A：只发送库／目录变化唤醒   | 秒级发现变化，复用现有对象、游标、校验和恢复 | SDK、事件桥、连接状态、生命周期和调度                    | 首版采用           |
| B：推送携带游标或新增对象名 | 可以预取对象，部分场景减少等待               | 范围与世代绑定、缺口检测、分页、游标确认；提示不一定完整 | 有测量收益后再引入 |
| C：WS 直接传小事件字节      | 小事件可能省掉一次读取往返                   | 耐久确认、背压、重发、帧预算、大字段、双通道接收竞争     | 首版不做           |

B 不一定能安全省掉一次 `changes`：名字清单可能不完整，通知也可能漏掉。除非再定义“连续且完整的区间交付”契约，否则推送中的游标／名字只能作为提示或预取依据，不能直接推进宿主确认游标，也不能据此证明其他对象已全部发现。

C 需区分两种含义：插件内部使用 WS 实现普通对象 `get/putImmutable`，只要保留耐久对象语义，仍属于提供方内部传输选择；推送到达就绕过对象补拉直接应用，则形成第二条接收与确认通道。当前通用 WS 桥单消息预算为 1 MiB，不能假定可直接承载现有所有事件帧或大字段。

推荐首版范围：可选能力探测＋signal-only 订阅＋`changes` SDK＋桌面与移动桥接＋移动本机提交唤醒＋统一调度。继续复用现有接收、合并、资源和 GC 通道。暂不增加客户端游标数据库、推送字节快速路径、专用实时插件类别或第二套同步引擎。

## 八、待用户拍板的五个取舍

所有条目均未确认。讨论建议按顺序进行，先确定架构边界，再定接口和调度。

| 顺序 | 需要决定的问题                                                           | 当前建议                                                                   | 状态   |
| ---- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------- | ------ |
| 1    | 同类同步插件可选扩展，还是独立实时插件类别？首版选哪层方案？             | 同类扩展，采用 A                                                           | 待确认 |
| 2    | 新实时服务插件是否要求同时具备可靠 `changes`？                           | 要求；SDK 仍允许其他插件独立实现 `watch`                                   | 待确认 |
| 3    | 1／5／10 分钟控制全部动作还是仅定时兜底？是否替换普通插件现有 1 秒轮询？ | 仅控制兜底，本机上传与推送不受限制；普通插件调度行为是否一起变化需明确决定 | 待确认 |
| 4    | 首版是否承诺手机后台实时同步？                                           | 只承诺前台实时、后台暂停、回来补齐，沿用现有生命周期                       | 待确认 |
| 5    | 首版是否持久化客户端游标？                                               | 暂不持久化，保留内存游标与重扫去重；冷启动成本有证据后再做                 | 待确认 |

## 九、进度、验证与后续交接

- [x] Investigate/Triage/Understand the problem：核查用户指定文件、实际调用链、相关设置、WS 网络能力及一致性边界。
- [x] 将现状、六项问题、推荐、比较表、状态图、重连时序图与待拍板项保存为可独立评审的任务文档。
- [ ] 用户与其他 Agent 讨论后反馈上述取舍；将确认内容就地更新，保留未确认边界。
- [ ] 方案确认且用户要求进入实现后，按当时最新代码重新核对接口与作用域，再安排最小实施批次。

### 本次验证

本次为静态调研和文档整理，没有运行应用、构建或测试，没有修改实现代码。已有测试只作为契约证据阅读，不能表述为本轮执行通过：

- [store.eval.test.ts](/apps/desktop/src-electron/eval/replication/store.eval.test.ts)：相反到达顺序的唯一约束裁决、乱序重复收件等待前置创建且只物化一次。
- [network.eval.test.ts](/apps/desktop/src-electron/eval/replication/network.eval.test.ts)：分页后新增的更早字典序对象、游标持久续接、服务重建恢复、传输失败不越游标、慢同步不被轮询饿死、删除后游标不回退。
- [event-window.eval.test.ts](/apps/desktop/src-electron/eval/replication/event-window.eval.test.ts)：迟到事件、缓存回退、重复传输及规范重算一致性。
- [large-field.eval.test.ts](/apps/desktop/src-electron/eval/replication/large-field.eval.test.ts)：大字段缺片时不安装事实、不推进设备水位，补齐后恢复。
- [peer-watermark.eval.test.ts](/apps/desktop/src-electron/eval/replication/peer-watermark.eval.test.ts)：连续接纳前缀、等待与歧义阻塞、不可逆退役。
- [plugin-provider.eval.test.ts](/apps/desktop/src-electron/eval/replication/plugin-provider.eval.test.ts)：实际插件字节适配、订阅清理失败及窗口重绑边界。

文档验证：`pnpm check:docs` 通过（610 个 Markdown 文件），仅有两处既有 notes 超 90 天警告：`2026-09-05-plugin-system-evidence.md`、`2026-09-09-python-server-migration.md`。文档索引的 `git diff --check` 通过；本轮不清理无关历史资料。

### 将来实现时应验证的契约

仅在方案确认后按改动范围选取现有测试与必要的状态／竞态契约测试，不按覆盖率补量：断连漏推后可补齐；订阅确认与并发推送不丢最后一次唤醒；切库／暂停拒绝迟到回调；游标过期跨 IPC 能恢复；移动本机写入不依赖低频巡检才上传；WS 故障不阻断可用的对象通道；旧无推送插件继续可用；失败退避不被通知风暴绕过。两端类型检查、必要构建与平台行为验证范围届时确定，不做截图视觉验收。

### 文档生命周期

本文是数据库同步总任务内的设计与验收材料，唯一位置为 `docs/tasks/database-sync/websocket-push-proposal.md`。当前实现事实维护在权威架构文档；此处保留初始调研和本轮验证边界供交叉评审。用户要求总任务目录继续保留，待总任务完成或放弃时统一沉淀、退役及移除索引，期限按仓库规则为 90 天。
