import { HistoryBaselineRequired } from "@tau/collaboration";
import type { HistoryCalculator } from "./content-history-resources";
import type { HistoryReplayReply } from "./history-replay.worker";

/** 每个资料库的后台扫描串行处理，线程只计算证明，不持有数据库连接。 */
export class HistoryReplay {
  private worker?: Worker;
  private idle?: ReturnType<typeof setTimeout>;
  private cancel?: () => void;

  stop() {
    clearTimeout(this.idle);
    this.worker?.terminate();
    this.worker = undefined;
    this.cancel?.();
    this.cancel = undefined;
  }

  readonly calculate: HistoryCalculator = (candidate, check) => {
    check();
    if (this.cancel) throw new Error("HISTORY_WORKER_FAILED: 回放任务尚未完成");
    clearTimeout(this.idle);
    try {
      this.worker ??= new Worker(new URL("./history-replay.worker.ts", import.meta.url), {
        type: "module",
      });
    } catch {
      throw new Error("HISTORY_WORKER_FAILED: 无法启动历史回放");
    }
    const worker = this.worker;
    return new Promise((resolve, reject) => {
      this.cancel = () => reject(new Error("HISTORY_WORKER_FAILED: 历史回放中断"));
      worker.onerror = worker.onmessageerror = () => this.stop();
      worker.onmessage = ({ data }: MessageEvent<HistoryReplayReply>) => {
        this.cancel = undefined;
        worker.onmessage = null;
        this.idle = setTimeout(() => this.stop(), 30_000);
        if ("result" in data) resolve(data.result);
        else
          reject(
            data.error === "baseline"
              ? new HistoryBaselineRequired()
              : Object.assign(new Error(data.error), { historyDetail: data.detail })
          );
      };
      try {
        worker.postMessage(candidate);
      } catch {
        this.stop();
      }
    });
  };
}
