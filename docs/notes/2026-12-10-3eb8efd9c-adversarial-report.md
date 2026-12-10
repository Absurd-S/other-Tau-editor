# 3eb8efd9c 对抗压测与发布前核验报告

核验日期：2026-12-10（Asia/Shanghai）。分支：`codex/tau-auto-sync`。起点：`3eb8efd9c`；验证代码锚点：`5d546f4eb2`。报告提交只增加本记录。

## 总体结论

**通过进入受控人工真机体验与上线评估。保持总门禁关闭。** 本轮修复 7 项实现缺陷，另修复测试夹具和压力工具漂移。最终默认同步评测 753 项通过、0 失败、137 项既有环境门控跳过；跳过项不计作通过，所选浏览器、Rust、大字段、资源、真实大库专项另行执行。

两份真实库完成正式登记恢复升级；混合故障后的双端终态经独立物理、复制元数据和 Yjs 回放审计通过。冻结资料 3552 个文件、1535313339 字节前后 SHA-256 相同。`mainReplicationReleaseReady=false`、schema 52、170 张声明表、171 个索引、表级 pending=0、protocolEpoch=3、compatibleReadEpochs=[1,2] 保持不变。SQLite 自带的 `sqlite_sequence` 不计入这 170 张表。

允许人工体验的依据限于下列实测矩阵；开启总门禁仍需完成 epoch 3 专用真机体验及平台核验。本轮没有推送、合并、部署，也没有退役 `docs/tasks/database-sync/`。

## 六条轨道实测

证据根目录为工作树内 `output/adversarial-3eb8efd9c/`（下称 A）及 `output/replica-business/adversarial-3eb8efd9c/`（下称 B）。每个 `*.json.results.json` 保存实际 argv、cwd、退出码、墙钟耗时与日志路径；日志含 `/usr/bin/time -l` 的峰值内存。重跑保留 `*.previous.log`，失败不计作通过。

| 轨道         | 实测范围与结果                                                                                                                                                                                                                       | 关键耗时及证据                                                                                                                                                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 静态和构建 | 全部 Gate 0 命令通过；Rust 768 通过、0 失败、24 ignored；AI Schema 全字段和顺序对账 4 通过                                                                                                                                           | Gate 0 最终串行命令合计 342.835s；A/final-checks.json.results.json、ai-schema-parity.log                                                                                                                                                             |
| 2 超大字段   | Node/WASM/Rust 独立向量；>16MiB 字段；UTF-8 跨片、BOM/NUL、非文本 BLOB、int64/REAL、字面伪标记；真实 HTTP 缺片/坏片/截断/503/丢确认/COMMIT 回滚；预算在首片前拒绝；旧内联原件续传；未知字段升级；Rollup 裁剪及唯一冲突反转后大值恢复 | 协议与 Rollup 等 79 通过，41.878s；新增唯一冲突组合 4 通过，4.40s；Rust/WASM epoch3 捕获专项 70.019s；A/protocol-final.json.results.json、constraint-large-field-rollup.log                                                                          |
| 3 GC 和恢复  | DELETE_UNSUPPORTED、失去删除能力、坏控制包、下载根、缺/空隔离回执、坏隔离片、移动缓存与 persist_chunk；页缓存坏一字节只重拉坏页，Worker terminate 后复用好页并清理；新公告门禁、不可比水位、分页；原生压页写锁和 WASM 约束边界       | OPFS 实浏览器 7.882s；WASM+真实 Rust 137.760s；保留根 5 通过/11.659s；真实资源压力 54.531s；A/browser-recheck.json.results.json、retention-recheck.json.results.json、resource-pressure.json.results.json；普通 GC/版本/锁测试计入默认集和 Rust 基线 |
| 4 插件       | SDK observer/data 60 通过；宿主 KV/只读/分层/诊断 13 通过；Rust KV 和迁移契约计入 768；11 插件构建，10 插件测试共 263 通过，template 无测试脚本；334 个生产文件扫描零 ID 特判，19 处测试夹具命中单列                                 | SDK 2.256s，宿主 7.256s，五进程真实 Rust 12 轮 7.773s；A/authors.json、logs/、extra.json.results.json、plugin-id-scan.json、multiprocess.json.results.json                                                                                           |
| 5 真实大库   | 正式升级保留原检查点、事件/原发件和 actor；完整独立只读审计；>2MiB KV 与任务/日历离线写入，503/丢确认/延迟外键回滚后收敛，冷重开 0 PUT                                                                                               | cold360 升级 16.881s，legacy630 232.470s；混合行为 406.489s（用例内部 396.217s）；B/epoch3-upgrades.json、mixed/summary.json 及 independent-*.json                                                                                                   |
| 6 隐私       | 敏感中文路径、标题、文件名、凭据注入七类阶段；1,736 条结构化诊断无 canary；原生 SQLITE_FULL/READONLY/CONSTRAINT 的私密错误消息不进入日志/摘要；提交后通知与操作准备日志实漏已修复                                                    | A/diagnostic-audit.json、native-private-diagnostics.log、diagnostics-copy-summary-final.log、privacy-logs-green.log；回归同时检查原包与队列不变                                                                                                      |

### Gate 0 命令

以下均从工作树根运行并通过。桌面构建为本机 arm64 测试产物，未做正式发行签名/公证。峰值 RSS：桌面构建 5,253,218,304 B、移动前端构建 2,517,106,688 B、Rust 测试 1,753,530,368 B。

| 实际命令                                                                                                    | 墙钟耗时 | 结果 |
| ----------------------------------------------------------------------------------------------------------- | -------- | ---- |
| `pnpm db:schema:check`                                                                                      | 0.769s   | 通过 |
| `pnpm --filter @tau/database-replication check`                                                             | 1.066s   | 通过 |
| `pnpm --filter desktop exec tsc --noEmit`                                                                   | 9.39s    | 通过 |
| `pnpm --filter mobile exec tsc --noEmit`                                                                    | 3.535s   | 通过 |
| `pnpm build:mac:arm`                                                                                        | 108.154s | 通过 |
| `pnpm --filter mobile build`                                                                                | 9.574s   | 通过 |
| `pnpm --filter mobile prepare:tauri:cache`                                                                  | 0.539s   | 通过 |
| `cargo test --manifest-path apps/mobile/src-tauri/Cargo.toml --lib`                                         | 179.978s | 通过 |
| `cargo clippy --manifest-path apps/mobile/src-tauri/Cargo.toml --all-targets -- -A clippy::all -D warnings` | 8.177s   | 通过 |
| `pnpm check:database-boundaries`                                                                            | 6.598s   | 通过 |
| `pnpm check:plugin-process-boundaries`                                                                      | 1.124s   | 通过 |
| `pnpm check:desktop-startup`                                                                                | 1.301s   | 通过 |
| `pnpm check:whiteboard-boundaries`                                                                          | 7.078s   | 通过 |
| `pnpm --filter @tau/website test`                                                                           | 4.764s   | 通过 |
| `pnpm check:docs`                                                                                           | 0.788s   | 通过 |

AI Schema 另执行 `pnpm --filter desktop exec vitest run src/constants/internal-skills/__tests__/database-schema.test.ts`，4 项通过，详见 A/ai-schema-parity.log。`pnpm check:docs` 仅有两份既有 9 月 notes 超 90 天的警告。

### 专项执行命令

以下命令的 Vitest 工作目录为 `apps/desktop`；`E=src-electron/eval/replication` 仅为缩写，完整参数见 A 中对应 spec JSON。

- 默认完整集：`pnpm exec vitest run --config $E/vitest.config.ts --reporter=json --outputFile=../../output/adversarial-3eb8efd9c/sync-eval-final-results.json`，最终 392.593s，753 通过、0 失败。
- 协议组合：`pnpm exec vitest run --config $E/vitest.config.ts $E/large-field.eval.test.ts $E/rollup-join.eval.test.ts $E/rollup-maintenance.eval.test.ts $E/network.eval.test.ts $E/pomodoro-timeline.eval.test.ts $E/diagnostics.eval.test.ts`。
- 原生 epoch3：`TAU_CAPTURE_EPOCH3_FIELD=1 pnpm exec vitest run --config $E/vitest.config.ts $E/capture-conversion.eval.test.ts`。
- OPFS 中断：`TAU_JOIN_CACHE_BROWSER=1 TAU_BROWSER_CHANNEL=chrome pnpm exec vitest run --config $E/vitest.config.ts $E/wasm-browser.eval.test.ts`；生产 WASM/Rust 使用 `TAU_WASM_BROWSER=1 TAU_WASM_BROWSER_PRODUCTION=1 TAU_BROWSER_CHANNEL=chrome`，同一测试文件。
- GC 路由与缓存：`TAU_RESOURCE_GC_ROUTES=1 TAU_MOBILE_RESOURCE_FILES_PRESSURE=1 TAU_MOBILE_RESOURCE_CACHE=1 pnpm exec vitest run --config $E/vitest.config.ts $E/mobile-resource-files.eval.test.ts`。首次缺资源目录而失败的压力项，用 `TAU_MOBILE_RESOURCE_FILES_PRESSURE=1 TAU_REPLICA_RESOURCE_SOURCE=../../output/replica-business/adversarial-3eb8efd9c/real-resources` 单独重跑通过；其余 3 项原次通过。8 份真实媒体共 631,856 B，均从冻结样本复制，另生成 16 份压力媒体。
- 保留根：`TAU_REPLICA_RETENTION_ROOTS=1 TAU_BROWSER_CHANNEL=chrome pnpm exec vitest run --config $E/vitest.config.ts $E/main-retention-roots.eval.test.ts`。
- 正式真实升级：`TAU_EPOCH3_REAL_LIBRARIES=../../output/replica-business/adversarial-3eb8efd9c pnpm exec vitest run --config $E/vitest.config.ts $E/registration.eval.test.ts -t 冻结真实库`。混合使用 `TAU_EPOCH3_REAL_MIX` 与 `$E/mobile-full-business.eval.test.ts -t 升级真实大库双端`。
- 五进程压力从根执行：`TAU_REPLICA_BENCH=1 node scripts/replication/run-replica-e2e.mjs --stress-rounds 12 --skip-build`；运行前已构建当前 native peer。包括独立提供方重启、移动原生重启、离线并发与冷恢复。
- 11 插件使用当前 SDK/UI 打包产物运行 `scripts/plugins/verify-official-authors.mjs`，命令为 `TAU_AUTHOR_NAMES=tau-plugin-stickman,tau-plugin-weread,tau-plugin-template,tau-plugin-questions,tau-plugin-podcast,tau-plugin-expense,tau-plugin-weight,tau-plugin-fakelink,tau-plugin-quark-drive,tau-plugin-pi-extensions,tau-plugin-openlist node scripts/plugins/verify-official-authors.mjs output/adversarial-3eb8efd9c/sdk/xiongtao.xt-tau-plugins-0.77.0.tgz output/adversarial-3eb8efd9c/sdk/xiongtao.xt-tau-ui-0.9.0.tgz output/adversarial-3eb8efd9c/authors.json`；tarball 与逐插件结果见 A/authors-command.json、authors.json、logs/。作者验证总墙钟未单独留存，分插件测试耗时保留在 test.log；未改插件 lockfile 或包完整性校验。
- 真正进程崩溃：`node output/adversarial-3eb8efd9c/crash-after-commit.cjs`，1.08s；提交和发布 2,400,004 B 后 SIGKILL，两次进程间独立 SQL 字节 SHA 与云端清单一致，冷重开 0 PUT。B/crash/summary.json。

规范向量的文本长度为 16,777,217 B，规范字段 JSON 长 16,777,272 B。Node/WASM 路径及独立 Rust 构造核对三组公布 SHA：字段 `546c5888acce7821951d8308dc12902fe33a985037c95b009bf0cd534bb0b5cf`，分页 `d7b53895b6f5a054b44b5daba2fccec88c02ee0830d5ce15d789741b0062056d`，根 `aa6b069e6803f525f441099ea9c27a6eb7c119941eb20f2bf37c3c03c641473c`。

### 独立审计

升级与混合终态使用 `apps/desktop/src-electron/eval/replication/full-receiver-audit/run.mjs --physical / --metadata / --history <source> <target> <output>`。白板目录缓存留在本机的场景，直接调用同目录 `physical.py <source> <target> <output> <declarations> <target-original>`，显式提供升级前目标原件见证；不把本机缓存差异视为可忽略数据。元数据核验按逻辑身份、原始载荷和独立 SQL 解析对账，Yjs 由审计器独立回放。命令和耗时见 A/audits.json、independent-finish.json、mixed-audits.json、mixed-physical-recheck.json 及其 results。物理审计耗时：cold360 29.123s、legacy630 19.075s、混合 21.663s；元数据分别 83.704s、69.052s、70.941s，混合 Yjs 回放 4.723s。

| 样本           | 物理字段 / 引用    | 逻辑行 / 身份     | 载荷槽    | 结果与产物                                                             |
| -------------- | ------------------ | ----------------- | --------- | ---------------------------------------------------------------------- |
| cold360 升级   | 3,153,927 / 43,724 | 632,392 / 633,304 | 1,264,784 | 零差异；B/cold360/independent-physical.json、independent-metadata.json |
| legacy630 升级 | 3,153,860 / 43,708 | 632,374 / 633,286 | 1,264,748 | 零差异；1,351 份只读插件原件保留；B/legacy630/independent-*.json       |
| 混合终态       | 3,153,968 / 43,730 | 632,397 / 633,309 | 1,264,794 | 零差异；B/mixed/independent-*.json                                     |

混合终态保留 580,997 条 operation；新增大值 2,400,111 B 的独立 SQL SHA 为 `a6a56c9420d38d566a4e7ea710f411fabb2b4188569326d2f89b93a074376ac7`。每端 4,294 份当前 Yjs 文档、222 份历史版本，两端合计 8,588 次当前回放和 444 次历史回放；目标本机白板目录缓存有 10 份原件见证。审计输入哈希在审计前后均未变。

## 缺陷与独立提交

| 提交        | 根因及修复                                                                              | 红到绿及独立核验                                                                                                                                  |
| ----------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `05e0fd4ce` | 提交后通知直接记录 Error 对象，泄露私密消息；改为白名单诊断错误码                       | listener 注入中文路径/ENOSPC；用 util.inspect 检查实际 console 参数，避免 JSON.stringify(Error) 漏测消息                                          |
| `f1e565d26` | 操作准备日志记录真实 library 名及任意 error.name；改为散列标识和错误码                  | 真实 SQLite 失败、fake timers；保留队列，检查原文不出日志                                                                                         |
| `aa8d02289` | 通用业务主键升级器误处理紧凑 replica_rows，阻止真实冷库恢复；双端跳过已有专属元数据布局 | Desktop/Rust 最小红测保留紧凑键与 id，真实业务重复键仍拒绝；两份正式升级及独立物理/元数据审计通过                                                 |
| `bb0b52e21` | instanceof 和 hash 库拒绝另一 JS realm 的合法字节，导致误报材料损坏                     | jsdom/VM 复现；零拷贝规范 hash 输入、统一真实 Uint8Array 守卫；独立 Node SHA，拒绝 Uint16/clamped/DataView/伪标签；全同步与真实 HTTP SQL 字节核验 |
| `bd26c38d4` | append-only 删除先解析已删物理见证，误报存储损坏；在捕获预检先拒绝删除                  | 既有 history-resources 回滚用例，原事实与队列保持                                                                                                 |
| `15f391a65` | 首次加入在 staging 已有复制材料后再次运行“目标必须空”校验，拒绝合法候选                 | 保留安装前空库检查、最新公告门禁与 Store 核验；完整登记用例含延迟 FK COMMIT 失败和冷恢复                                                          |
| `218f60f43` | epoch3 新目录与旧发布回执脱节，无本地回执的老库还会全量重发                             | Node/WASM 有/无回执均先红后绿；原目录按回执或完整分页核验复用；云端原对象逐 SHA 不变；真实库从 1,301 个全库 PUT 降至 0 数据 PUT，混合后冷 0 PUT   |

测试及工具修正另有独立提交：`a8b037ed4` 串行化共享的原生快照测试配额（不改产品配额）；`ff40961a8` 修正可变 operation 夹具的旧轻量快照声明；`944f11bf3` 加入 HTTP/OPFS/正式升级/独立 Rust 向量并更新压力工具紧凑行读取；`5ce1c91fb` 加入大值唯一冲突落选、Rollup 空端恢复后迟到原包反转的 Node/WASM 组合；`80b4b1593`、`5d546f4eb` 扩展原生和复制摘要隐私契约；`3fab437c0` 使用日历目录接口取得派生可写属性。没有清空未确认队列或削弱数据断言。

### 失败和重跑口径

初始 Rust 基线为 764 通过、2 失败、24 ignored，根因为测试共用两份快照额度；第一份原始总日志在改进 runner 前被覆盖，A/gate0-initial-failures.json 明确标为工具输出摘录，后续红测和完整绿测原日志保留。不能将摘录当作原始日志。

其他失败包括：生产字节守卫、紧凑键升级、首次加入和整库重传缺陷；过时测试夹具、缺少资源路径、首次插件包校验不匹配、开发服务编辑期间导航中断、缺少本机白板见证、Python 只读 WAL 边车尚未建立。各自修正环境/夹具或实现后重跑，保留失败记录。插件改用当前 SDK 的本地 tarball，未禁用校验；白板审计补原件见证，未豁免差异。

完整集在并发大库/构建负载下曾有 1 项登记用例超过原 30s（36.28s），单独原超时复测通过（21.193s），随后无重负载完整集通过；没有拉长超时。

## epoch 2 与最终代码指标

同机基线代码为 `2eaada37c`，从 git blob 构建旧读者/引擎；所有写入只作用于任务副本。点查 4,986 个真实身份、9 轮交错测量、16MiB cache，含解码和独立断言。热写为真实库的 KV 引擎捕获/发布准备，30 次、剔除前 5 次；两侧均排除传输与业务投影，不能代替完整正文编辑或真机延迟。

| 指标                           | epoch 2                    | 最终 epoch 3                 | 判断                                                        |
| ------------------------------ | -------------------------- | ---------------------------- | ----------------------------------------------------------- |
| cold360 文件                   | 377,905,152 B（360.40MiB） | 378,081,280 B（360.57MiB）   | +176,128 B；其中空 field_objects 4KiB，其余主要为可复用空页 |
| cold360 dbstat 已用            | 377,786,368 B              | 377,790,464 B                | 仅 +4KiB                                                    |
| replica_rows / identity 数据页 | 67,309,568 / 43,974,656 B  | 相同                         | 紧凑布局保持                                                |
| legacy630 文件                 | 630,403,072 B              | 379,547,648 B                | 仍完成既有紧凑布局迁移，未膨胀                              |
| legacy630 dbstat 已用          | 616,574,976 B              | 379,256,832 B                | 见 B/storage-metrics.json                                   |
| byReference 中位数             | 4.244µs                    | 4.250µs                      | +0.14%                                                      |
| byEntity 中位数                | 6.807µs                    | 6.638µs                      | -2.48%                                                      |
| KV 热写中位数                  | 25.570ms                   | 25.067ms                     | 本轮未见明显退化                                            |
| 发布回执读取中位数             | 0.02775ms                  | 0.02658ms                    | 本轮未见明显退化                                            |
| 发布准备中位数                 | 0.06867ms                  | 0.06508ms                    | 本轮未见明显退化                                            |
| 冷重开 PUT                     | 历史 iPhone 基线 0         | 真实库双端 0；SIGKILL 小库 0 | 环境不同，只比较 PUT 契约                                   |

基准原始样本及旧源码摘要：A/identity-benchmark.json、hot-benchmark.json；每表 dbstat：B/storage-metrics.json、mixed/storage-metrics.json。升级峰值 RSS：cold360 934,736 KiB，legacy630 1,286,000 KiB；混合进程 2,282,176 KiB。原 iPhone 的 414.8s / 535.3MiB 是既有历史记录，本轮没有复测，不能与桌面进程直接比较性能。

## 冻结原件和磁盘清理

A/source-before.json、source-after.json、source-comparison.json 对账 3552 个文件完全一致，包含整个指定 cold 目录；93MB 原库 SHA 为 `0968a737e776382ccc442d108abd1ec6cb5332aaad34161e9a9d5ce2868b2ee2`，630MB 原库 SHA 为 `813f2e7614f3383985f1bbf95d1d866d4fe7cda2e18ad7a464e420888e21d052`。额外提供方输入的原 SHA 及复制方式见 B/provider-copy.json。

任务副本、热基准副本、提供方副本及插件临时安装目录在留存 SQL 审计、哈希、dbstat 和日志后清理；清理文件的逻辑体积合计 8,210,721,922 B，逐文件清单见 A/cleanup.json。审计 JSON、输入哈希、执行脚本、插件打包候选和失败/通过日志保留；被清理的数据库可从冻结输入重建。没有删除冻结输入或其他既有验收产物；这个数是文件长度之和，未当作实际物理磁盘释放量。

## 剩余边界

- 本轮未连接并操作专用 Tau Sync Test 真机，未做 iPhone epoch3 原地升级；没有触碰日常 Tau。Windows、Android、iOS 后台挂起/系统回收和真实弱网仍需专用设备核验。
- 浏览器/OPFS 为 headless 功能验证，未做界面视觉验收。未做正式证书签名、公证或商店构建。
- 真实大库混合用例的双端为桌面 Node 存储；WASM/Rust 互通由单独生产浏览器和原生捕获专项覆盖，不冒充两端真机大库混合。
- ENOSPC/EACCES 隐私验证为错误边界注入与原生 SQLite 错误诊断；没有将真实系统磁盘写满或改变用户目录权限。
- 本轮覆盖所列协议、故障和规模；137 项默认环境门控的其他长期/平台专项没有全部开启。线上提供方、断电时文件系统行为和更多故障排列仍属于人工及发布评估范围。
