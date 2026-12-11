import { useEffect, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { QrCode } from "lucide-react";
import { readReplicaPairing } from "@tau/database-replication/registration";
import { decodeQrFromCanvas, decodeQrFromImageFile } from "@tau/shared/qr-code";
import { BottomSheet } from "../../../components/BottomSheet";
import { ActionButton } from "../storage/fields";
import { syncTranslator, useSyncI18n } from "./i18n";

interface ScannerSession {
  active: boolean;
  fileSerial: number;
  stop(): void;
}

export function PairQrScannerSheet({
  open,
  onClose,
  onDetected,
}: {
  open: boolean;
  onClose(): void;
  onDetected(pairing: string): void;
}) {
  useSyncI18n();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [cameraState, setCameraState] = useState<"starting" | "live" | "unavailable">("starting");
  const [error, setError] = useState("");
  const [decodingFile, setDecodingFile] = useState(false);
  const session = useRef<ScannerSession | undefined>(undefined);

  const close = useMemoizedFn(() => {
    session.current?.stop();
    onClose();
  });

  const acceptText = useMemoizedFn((raw: string, current: ScannerSession) => {
    if (!current.active || session.current !== current) return false;
    try {
      readReplicaPairing(raw.trim());
      current.stop();
      setDecodingFile(false);
      onDetected(raw.trim());
      onClose();
      return true;
    } catch {
      setError(syncTranslator.t("pair.qrInvalid"));
      return false;
    }
  });

  useEffect(() => {
    if (!open) return;
    setError("");
    setDecodingFile(false);
    if (fileRef.current) fileRef.current.value = "";
    setCameraState("starting");
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let busy = false;
    const canvas = document.createElement("canvas");

    const stopCamera = () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      const previous = stream;
      stream = undefined;
      previous?.getTracks().forEach(track => track.stop());
      const video = videoRef.current;
      if (video && video.srcObject === previous) video.srcObject = null;
    };
    const current: ScannerSession = {
      active: true,
      fileSerial: 0,
      stop() {
        current.active = false;
        stopCamera();
      },
    };
    session.current = current;
    const visibilityChanged = () => {
      if (document.visibilityState === "hidden") close();
    };
    document.addEventListener("visibilitychange", visibilityChanged);

    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        if (current.active) setCameraState("unavailable");
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
        if (!current.active) {
          stream.getTracks().forEach(track => track.stop());
          return;
        }
        const video = videoRef.current;
        if (!video) throw new Error("CAMERA_VIDEO_UNAVAILABLE");
        video.srcObject = stream;
        await video.play();
        if (!current.active) return;
        setCameraState("live");
        timer = setInterval(() => {
          if (!current.active || busy) return;
          const el = videoRef.current;
          if (!el || el.readyState < 2 || !el.videoWidth || !el.videoHeight) return;
          busy = true;
          canvas.width = el.videoWidth;
          canvas.height = el.videoHeight;
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          if (ctx) {
            void Promise.resolve()
              .then(() => {
                if (!current.active) return null;
                ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
                return decodeQrFromCanvas(canvas);
              })
              .then(text => {
                if (text) acceptText(text, current);
              })
              .catch(error => {
                if (!current.active) return;
                console.warn("配对相机帧识别失败", error);
                stopCamera();
                setCameraState("unavailable");
              })
              .finally(() => {
                busy = false;
              });
          } else {
            busy = false;
          }
        }, 260);
      } catch {
        stopCamera();
        if (current.active) setCameraState("unavailable");
      }
    };

    void start();
    return () => {
      current.stop();
      document.removeEventListener("visibilitychange", visibilityChanged);
      if (session.current === current) session.current = undefined;
    };
  }, [open, acceptText, close]);

  const onPickFile = async (file: File | undefined) => {
    const current = session.current;
    if (!file || !current?.active) return;
    const serial = ++current.fileSerial;
    const active = () =>
      current.active && session.current === current && serial === current.fileSerial;
    setError("");
    setDecodingFile(true);
    try {
      const decoded = await decodeQrFromImageFile(file);
      if (!active()) return;
      if (!decoded) {
        setError(syncTranslator.t("pair.qrNotFound"));
        return;
      }
      acceptText(decoded, current);
    } catch {
      if (active()) setError(syncTranslator.t("pair.qrNotFound"));
    } finally {
      if (active()) {
        setDecodingFile(false);
        if (fileRef.current) fileRef.current.value = "";
      }
    }
  };

  return (
    <BottomSheet open={open} title={syncTranslator.t("pair.scanTitle")} onClose={close}>
      <div className="space-y-3 pb-1">
        <div className="border-line-1 bg-page relative overflow-hidden rounded-2xl border">
          {cameraState === "unavailable" ? (
            <div className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center">
              <QrCode size={32} className="text-ink-3" aria-hidden="true" />
              <p className="text-ink-2 text-tau-meta">
                {syncTranslator.t("pair.cameraUnavailable")}
              </p>
            </div>
          ) : (
            <div className="relative aspect-square w-full overflow-hidden bg-black/80">
              <video ref={videoRef} playsInline muted className="h-full w-full object-cover" />
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 flex items-center justify-center"
              >
                <div className="border-accent h-52 w-52 rounded-2xl border-2 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]" />
              </div>
            </div>
          )}
        </div>
        <p className="text-ink-2 text-tau-sm text-center">{syncTranslator.t("pair.scanHint")}</p>
        {error && (
          <p role="alert" className="text-danger text-tau-sm text-center">
            {error}
          </p>
        )}
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={event => void onPickFile(event.currentTarget.files?.[0])}
        />
        <div className="flex gap-2">
          <ActionButton
            emphasis={false}
            busy={decodingFile}
            label={syncTranslator.t("pair.pickQrImage")}
            onClick={() => fileRef.current?.click()}
          />
          <ActionButton
            emphasis={false}
            label={syncTranslator.t("action.cancel")}
            onClick={close}
          />
        </div>
      </div>
    </BottomSheet>
  );
}
