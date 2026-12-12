# 移动端小组件开发与验证

架构与平台边界见 [移动端架构](/docs/architecture/mobile.md#桌面小组件与系统快捷入口)。

## Android 源码与发布

1. 修改 `apps/mobile/src-tauri/gen/android/app/src/main/` 中的 Provider、磁贴或资源后，以 `git add -f` 显式登记新增文件；不要把生成的构建目录、密钥、缓存加入 Git。
2. Rust 新增 JNI 调用时，在 `app/proguard-jni.pro` 保留对应 Kotlin 签名。
3. 执行 `node --test apps/mobile/scripts/widgets.guard.test.mjs`，确认原生源码与资源已被追踪、JNI 方法有保留规则。
4. 在 `apps/mobile/src-tauri/gen/android` 执行 `./gradlew :app:compileArmDebugKotlin :app:minifyArm64ReleaseWithR8 --no-daemon`。检查 Release 的 `mapping.txt`，确认入口方法保留原名。
5. 真机验证冷启动与热启动、未建库后创建资料库、重复语音与待办动作、切库、锁屏点击磁贴、跨午夜及改变系统时区。省电模式下跨日刷新可延迟，不能把调度时间视为精确保证。

## iOS 扩展接入

长按图标入口与深链不需要新增签名配置。WidgetKit 与分享扩展由 iOS 构建入口统一接入，签名资料按 [iOS 签名与打包](/docs/guides/ops-ios-signing.md) 准备。

修改构建接入脚本后，执行 `node --test apps/mobile/scripts/ios-build.test.mjs` 检查工程重复配置、签名选择与产物校验契约。

1. 在 Apple Developer 为主应用与两个扩展关联 App Group `group.com.txiong.tau-mobile`，生成并安装相应描述文件。
2. 执行 `pnpm --filter mobile prepare:ios`，自动接入 `com.txiong.tau-mobile.widgets` Target、源码、iOS 16 部署目标和共享权限，并预检签名；无需手工建 Target。
3. 执行 `pnpm --filter mobile build:ios:release` 构建正式包，或连接设备后执行 `pnpm ios:install`。两种入口均校验内嵌扩展的签名、版本及 App Group；重复执行不会重复创建 Target，重新 init 后会恢复配置。
4. 执行 `xcrun -sdk iphonesimulator swiftc -typecheck -target arm64-apple-ios16.0-simulator -application-extension -parse-as-library apps/mobile/src-tauri/ios-widgets-extension/*.swift`。
5. 执行 `cargo check --manifest-path apps/mobile/src-tauri/Cargo.toml --target aarch64-apple-ios --lib`，确认主应用静态 Swift 刷新桥接可构建。
6. 真机分别验证 iOS 16 的小号整卡语音入口、较新系统的三个收集入口、长按图标冷/热启动，以及主应用更新数据后扩展重载；WidgetKit 的刷新请求不等于立即重绘保证。

## 数据与非 AI 版本验证

```sh
cargo clippy --manifest-path apps/mobile/src-tauri/Cargo.toml --all-targets -- -A clippy::all -D warnings
cargo test --manifest-path apps/mobile/src-tauri/Cargo.toml --lib -- widget_bridge incoming_share incoming_file
pnpm --filter mobile exec tsc --noEmit
pnpm --filter mobile exec vitest run --config vitest.config.ts src/features/quickActions src/features/shareIntake src/features/markdownImport
node --test apps/mobile/scripts/ai-isolation.guard.test.mjs
pnpm check:docs
```

快照测试应覆盖慢查询、查询失败、真实空数据、跨日和切库；发布测试应覆盖并发合并、失败重试以及旧回执不吞新快照。页面交互验证保留已有草稿与录音，不通过重建整个页面实现重复触发。
