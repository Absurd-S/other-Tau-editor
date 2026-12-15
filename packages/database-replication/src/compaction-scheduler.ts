export type CompactionResult = "reclaim" | "more" | "idle" | "defer" | "done";

export function scheduleCompaction(ports: {
  quietSeconds: () => number;
  available: () => boolean;
  batch: (idle: boolean) => Promise<CompactionResult>;
  cancel: () => void;
  error: (error: unknown) => void;
}) {
  let closed = false,
    waitingForIdle = false,
    running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let quietSince = Date.now();
  function schedule(delay: number) {
    if (!closed) timer = setTimeout(tick, delay);
  }
  function interrupt(quietPoll = false) {
    // 空轮询也要抢占正在写的批次，但不能使维护在定期轮询下永远饥饿。
    if (!quietPoll) quietSince = Date.now();
    if (running) ports.cancel();
  }
  function tick() {
    if (closed) return;
    let delay = 3000;
    running = Promise.resolve()
      .then(async () => {
        if (closed || !ports.available()) return;
        const quiet = Math.min((Date.now() - quietSince) / 1000, ports.quietSeconds());
        // 独立连接的压缩提交会使活动库的已核验水位失效，短暂编辑间隙不能作为维护期。
        if (quiet < (waitingForIdle ? 120 : 40)) return;
        const result = await ports.batch(quiet >= 120);
        waitingForIdle = result === "idle" || result === "reclaim";
        delay =
          result === "more" || result === "reclaim"
            ? 200
            : result === "done"
              ? 60000
              : result === "idle"
                ? 5000
                : 10000;
      })
      .catch(error => {
        delay = 60000;
        ports.error(error);
      })
      .finally(() => {
        running = undefined;
        schedule(delay);
      });
  }
  schedule(10000);
  return {
    interrupt,
    async close() {
      closed = true;
      clearTimeout(timer);
      interrupt();
      await running;
    },
  };
}
