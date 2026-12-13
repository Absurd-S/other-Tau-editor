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
  function interrupt() {
    quietSince = Date.now();
    if (running) ports.cancel();
  }
  function tick() {
    if (closed) return;
    let delay = 3000;
    running = Promise.resolve()
      .then(async () => {
        if (closed || !ports.available()) return;
        const quiet = Math.min((Date.now() - quietSince) / 1000, ports.quietSeconds());
        if (quiet < (waitingForIdle ? 40 : 8)) return;
        const result = await ports.batch(quiet >= 40);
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
