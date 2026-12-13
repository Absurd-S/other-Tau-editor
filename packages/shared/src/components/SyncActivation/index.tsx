import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button, ProgressStatus, cn } from "@tau/ui";
import {
  Check,
  CircleCheck,
  CirclePause,
  CloudAlert,
  CloudUpload,
  LockKeyhole,
} from "lucide-react";
import { useActivationI18n, type SyncActivation } from "./useSyncActivation";
export function ActivationConfirmation({
  activation,
  mobile,
}: {
  activation: SyncActivation;
  mobile?: boolean;
}) {
  const { t } = useActivationI18n();
  return (
    <>
      <p className="text-ink-2 text-tau-body leading-relaxed">{t("impact")}</p>
      <div className={cn("mt-6 flex gap-2", mobile ? "flex-col" : "flex-row-reverse")}>
        <Button
          variant="primary"
          autoFocus
          onClick={activation.stay}
          className={mobile ? "min-h-11" : undefined}
        >
          {t("stay")}
        </Button>
        <Button
          variant="ghost"
          className={cn("text-danger", mobile && "min-h-11")}
          onClick={() => void activation.stop()}
        >
          {t(activation.attempt?.leave ? "leave" : "stop")}
        </Button>
      </div>
    </>
  );
}

const steps = ["backup", "prepare", "upload", "verify"] as const;
function Elapsed({ at }: { at: number }) {
  const { t } = useActivationI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  return (
    <span className="text-ink-3 text-tau-sm tabular-nums">
      {t("elapsed", {
        time: [Math.floor(seconds / 60), seconds % 60]
          .map(part => String(part).padStart(2, "0"))
          .join(":"),
      })}
    </span>
  );
}

export function ActivationPanel({
  activation,
  library,
  provider,
  progress,
  step,
  onBack,
  mobile,
}: {
  activation: SyncActivation;
  library: string;
  provider?: string;
  progress?: { label: string; value?: number };
  step: number;
  onBack: () => void;
  mobile?: boolean;
}) {
  const { t } = useActivationI18n();
  const ref = useRef<HTMLElement>(null);
  const job = activation.attempt;
  const phase = job?.phase;
  useLayoutEffect(() => {
    if (phase) {
      ref.current?.scrollIntoView?.({ block: "nearest" });
      ref.current?.focus({ preventScroll: true });
    }
  }, [phase]);
  if (!job || !phase) return null;
  const Icon =
    phase === "success"
      ? CircleCheck
      : phase === "failed"
        ? CloudAlert
        : phase === "running"
          ? CloudUpload
          : CirclePause;
  return (
    <section
      ref={ref}
      aria-busy={activation.locked}
      tabIndex={-1}
      className={cn(
        "bg-surface mx-auto w-full max-w-[580px] rounded-tau-lg shadow-sm outline-none",
        mobile ? "p-5" : "p-8"
      )}
    >
      <div className="flex items-center gap-3">
        <span
          className={cn(
            "grid size-11 shrink-0 place-items-center rounded-tau-md",
            phase === "success"
              ? "bg-ok-soft text-ok"
              : phase === "failed"
                ? "bg-danger-soft text-danger"
                : "bg-accent-soft text-accent"
          )}
        >
          <Icon size={24} />
        </span>
        <div className="min-w-0">
          <h2 role="status" className="text-tau-title-lg text-ink-1 font-semibold">
            {t(phase === "running" ? "title" : phase)}
          </h2>
          <p className="text-ink-2 text-tau-meta mt-1 break-all">
            {[library, provider].filter(Boolean).join(" · ")}
          </p>
        </div>
      </div>
      {phase === "running" ? (
        <>
          <ol className="my-7">
            {steps.map((label, index) => (
              <li
                key={label}
                aria-current={index === step ? "step" : undefined}
                className="relative flex gap-3 pb-5 last:pb-0"
              >
                {index < 3 && (
                  <span
                    aria-hidden
                    className="bg-line-1 absolute top-6 bottom-1 left-[10px] w-px"
                  />
                )}
                <span
                  className={cn(
                    "mt-0.5 grid size-5 shrink-0 place-items-center rounded-full",
                    index < step
                      ? "bg-ok text-ink-inverse"
                      : index === step
                        ? "border-accent border-2"
                        : "border-line-1 border-2"
                  )}
                >
                  {index < step ? (
                    <Check size={13} />
                  ) : index === step ? (
                    <span className="bg-accent size-2 rounded-full" />
                  ) : null}
                </span>
                <div className="min-w-0 flex-1">
                  <div
                    className={cn(
                      "text-tau-body flex min-h-6 items-center justify-between gap-2",
                      index === step
                        ? "text-ink-1 font-semibold"
                        : index < step
                          ? "text-ink-2"
                          : "text-ink-3"
                    )}
                  >
                    {t(label)}
                    {index < step && <span className="text-ok text-tau-sm">{t("done")}</span>}
                  </div>
                  {index === step && progress && (
                    <div className="mt-2">
                      {progress.value === undefined ? (
                        <p className="text-tau-sm text-ink-2">{progress.label}</p>
                      ) : (
                        <ProgressStatus label={progress.label} value={progress.value} />
                      )}
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ol>
          <div className="text-ink-2 text-tau-meta border-line-1 flex items-start gap-2 border-t pt-4">
            <LockKeyhole className="mt-0.5 shrink-0" size={15} />
            {t("note")}
          </div>
        </>
      ) : (
        <p className="text-ink-2 text-tau-body mt-5 leading-relaxed">
          {t(
            phase === "success"
              ? "ready"
              : phase === "stopped"
                ? "retained"
                : phase === "stopping"
                  ? "wait"
                  : "failedHint"
          )}
        </p>
      )}
      {job.error && (
        <div role="alert" className="text-danger text-tau-meta mt-3 break-all">
          {job.error}
        </div>
      )}
      <div
        className={cn(
          "mt-5 flex gap-3",
          mobile ? "flex-col [&_button]:min-h-11" : "items-center justify-end"
        )}
      >
        {activation.locked && (
          <div className="mr-auto">
            <Elapsed at={job.at} />
          </div>
        )}
        {phase === "running" && (
          <Button variant="secondary" onClick={() => activation.requestExit()}>
            {t("exit")}
          </Button>
        )}
        {!activation.locked && (
          <>
            <Button variant="secondary" onClick={activation.dismiss}>
              {t("settings")}
            </Button>
            {phase === "success" ? (
              <Button variant="primary" onClick={onBack}>
                {t(mobile ? "return" : "back")}
              </Button>
            ) : (
              <Button variant="primary" onClick={() => void activation.start(job.plugins)}>
                {t(phase === "failed" ? "retry" : "stay")}
              </Button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
