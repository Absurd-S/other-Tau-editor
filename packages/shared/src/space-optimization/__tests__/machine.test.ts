import { describe, expect, it, vi } from "vitest";
import {
  applyAskStop,
  applyClockTick,
  applyCollapseDialog,
  applyConfirmStop,
  applyOptimizationStart,
  applyProgressEvent,
  applyTerminalEvent,
  createInitialOptimizationState,
} from "../machine";

describe("space-optimization state machine", () => {
  it("底层未确认同步恢复时不得进入 completed，而是降级为 sync-pending 异常态", () => {
    const running = applyOptimizationStart(createInitialOptimizationState("work"), 1_000);
    const next = applyTerminalEvent(
      running,
      {
        kind: "completed",
        beforeBytes: 1_400_000_000,
        afterBytes: 980_000_000,
        reclaimedBytes: 420_000_000,
        durationSec: 45,
        verifiedTables: 26,
        receipt: {
          databaseSafetyConfirmed: true,
          optimizationSucceededConfirmed: true,
          syncRecoveryConfirmed: false,
        },
      },
      46_000
    );

    expect(next.phase).toBe("exception");
    expect(next.completed).toBeNull();
    expect(next.exception?.reason).toBe("sync-pending");
    expect(next.exception?.receipt.databaseSafetyConfirmed).toBe(true);
    expect(next.exception?.receipt.syncRecoveryConfirmed).toBe(false);
  });

  it("底层未确认数据安全或压缩成功时，即使误报 completed 也拒绝显示成功或安全", () => {
    const running = applyOptimizationStart(createInitialOptimizationState("work"), 1_000);
    const next = applyTerminalEvent(
      running,
      {
        kind: "completed",
        beforeBytes: 1_400_000_000,
        afterBytes: 980_000_000,
        reclaimedBytes: 420_000_000,
        durationSec: 45,
        verifiedTables: 26,
        receipt: {
          databaseSafetyConfirmed: false,
          optimizationSucceededConfirmed: true,
          syncRecoveryConfirmed: true,
        },
      },
      46_000
    );

    expect(next.phase).toBe("exception");
    expect(next.completed).toBeNull();
    expect(next.exception?.receipt.databaseSafetyConfirmed).toBe(false);
  });

  it("阶段 1-4 请求停止后先停留在 stopping 且禁止收起，直到收到清理确认才结束", () => {
    let state = applyOptimizationStart(createInitialOptimizationState("work"), 1_000);
    state = applyProgressEvent(
      state,
      {
        stage: "compact-content",
        taskCode: "compacting-records",
        completed: 500,
        total: 1000,
        unit: "records",
      },
      5_000
    );
    expect(state.running?.percent).toBe(50);

    state = applyAskStop(state);
    expect(state.running?.confirmingStop).toBe(true);

    state = applyConfirmStop(state);
    expect(state.phase).toBe("stopping");
    expect(state.running?.percent).toBeNull();

    // 清理确认完成前不允许将弹窗收起隐藏
    expect(applyCollapseDialog(state).dialogOpen).toBe(true);
  });

  it("进入阶段 5/6 核验凭证切换临界区后自动取消未决停止确认并拒绝新停止请求", () => {
    let state = applyOptimizationStart(createInitialOptimizationState("work"), 1_000);
    state = applyAskStop(state);
    expect(state.running?.confirmingStop).toBe(true);

    state = applyProgressEvent(
      state,
      { stage: "update-credentials", taskCode: "updating-sync-credentials" },
      10_000
    );
    expect(state.running?.stoppable).toBe(false);
    expect(state.running?.confirmingStop).toBe(false);
    expect(applyAskStop(state).running?.confirmingStop).toBe(false);
    expect(applyConfirmStop(state).phase).toBe("running");
  });

  it("无可靠总量时 percent 保持 null，且连续 8 秒无计数变化时置位 isStalled 并在新进度到达后解除", () => {
    let state = applyOptimizationStart(createInitialOptimizationState("work"), 1_000);
    state = applyProgressEvent(
      state,
      { stage: "verify-integrity", taskCode: "verifying-btree" },
      2_000
    );
    expect(state.running?.percent).toBeNull();
    expect(state.running?.isStalled).toBe(false);

    state = applyClockTick(state, 9_500);
    expect(state.running?.isStalled).toBe(false);

    state = applyClockTick(state, 10_200);
    expect(state.running?.isStalled).toBe(true);
    expect(state.running?.stalledSec).toBe(8);

    state = applyProgressEvent(
      state,
      { stage: "update-credentials", taskCode: "updating-sync-credentials" },
      11_000
    );
    expect(state.running?.isStalled).toBe(false);
  });
});

it("切换凭证后迟到的压缩进度不能恢复停止入口，未二次确认不能停止", () => {
  const initial = applyOptimizationStart(createInitialOptimizationState("work"), 100);
  expect(applyConfirmStop(initial).phase).toBe("running");
  const locked = applyProgressEvent(
    initial,
    { stage: "restore-access", taskCode: "restoring-readwrite" },
    500
  );
  const late = applyProgressEvent(
    locked,
    { stage: "compact-content", taskCode: "compacting-records" },
    700
  );
  expect(late.running?.stoppable).toBe(false);
  expect(late.running?.stage).toBe("restore-access");
});

it("未确认安全和同步状态的停止回执不能作为已回退处理", () => {
  const running = applyOptimizationStart(createInitialOptimizationState("work"), 1);
  const stopped = applyTerminalEvent(
    running,
    {
      kind: "exception",
      reason: "user-stopped",
      beforeBytes: 2048,
      receipt: {
        databaseSafetyConfirmed: true,
        optimizationSucceededConfirmed: false,
        syncRecoveryConfirmed: false,
      },
    },
    2
  );
  expect(stopped.exception?.reason).toBe("unconfirmed");
});

it("收起时仍交付结果，凭证重试使用原统计，迟到回调不能修改新任务", async () => {
  const runtime = await import("../runtime");
  const tasks: Array<(event: import("../types").SpaceOptimizationProgressEvent) => void> = [];
  const key = "runtime";
  const get = () => runtime.getSpaceOptimizationState(key);
  runtime.registerSpaceOptimizationAdapter({
    async inspect() {
      return {
        currentBytes: 5000,
        lastOptimizedAt: null,
        token: "token",
        requiredTempBytes: 3000,
        availableDiskBytes: 6000,
        reclaimableBytes: 1000,
        busy: false,
        interrupted: false,
      };
    },
    async run(_, progress) {
      tasks.push(progress);
      return {
        kind: "completed",
        beforeBytes: 5000,
        afterBytes: 3800,
        reclaimedBytes: 1200,
        verifiedTables: 9,
        durationSec: 87,
        receipt: {
          databaseSafetyConfirmed: true,
          optimizationSucceededConfirmed: true,
          syncRecoveryConfirmed: false,
        },
      };
    },
    async stop() {
      return false;
    },
    async retry() {
      return true;
    },
  });
  await runtime.openSpaceOptimizationPrecheck(key);
  runtime.startSpaceOptimization(key);
  runtime.collapseSpaceOptimizationDialog(key);
  await vi.waitFor(() => expect(get().exception?.reason).toBe("sync-pending"));
  expect(get().dialogOpen).toBe(true);
  await runtime.retrySpaceOptimizationSync(key);
  expect(get().completed).toMatchObject({ durationSec: 87, verifiedTables: 9 });
  await runtime.openSpaceOptimizationPrecheck(key);
  runtime.startSpaceOptimization(key);
  tasks[0]!({ stage: "restore-access", taskCode: "restoring-readwrite" });
  expect(get().running?.stage).toBe("check-status");
  await vi.waitFor(() => expect(get().phase).toBe("exception"));
});
