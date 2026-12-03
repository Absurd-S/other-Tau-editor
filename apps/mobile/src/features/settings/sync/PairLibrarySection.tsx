import { useEffect, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import type { ReplicaLibraryPairingOperation } from "@tau/database-replication/main/library-pairing";
import { useMobilePlugins } from "../../../app/plugins/context";
import { useAppContext } from "../../../app/AppContext";
import { captureContentWriteContext } from "../../../services/content-write-context";
import { mobileReplicaPairings } from "../../../services/replica-registration-storage";
import { pairMobileReplicaLibrary } from "../../../services/replica-pairing";
import { describeMobileReplicaLibrary } from "../../../services/replica-registration";
import { GroupLabel } from "../../../components/GroupLabel";
import { ActionButton } from "../storage/fields";
import { syncTranslator, useSyncI18n } from "./i18n";

export function PairLibrarySection({ providerId }: { providerId: string }) {
  useSyncI18n();
  const app = useAppContext();
  const plugins = useMobilePlugins();
  const [operation, setOperation] = useState<ReplicaLibraryPairingOperation>();
  const [loaded, setLoaded] = useState(false);
  const [name, setName] = useState("");
  const [pairing, setPairing] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [localPairing, setLocalPairing] = useState("");
  const life = useRef({ active: true });
  const pending =
    operation && operation.phase !== "complete" && !operation.retained ? operation : undefined;
  const pendingId = pending?.request.id;
  const retain = async (retained: boolean) => {
    if (!operation || busy) return;
    setBusy(true);
    setError("");
    try {
      const value = await mobileReplicaPairings.setRetained(operation.request.id, retained);
      if (life.current.active) setOperation(value);
    } catch (failure) {
      if (life.current.active)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (life.current.active) setBusy(false);
    }
  };
  const read = useMemoizedFn(async () => {
    const owner = life.current;
    try {
      const value = await mobileReplicaPairings.read();
      if (owner.active && life.current === owner) {
        setOperation(value);
        setLoaded(true);
      }
    } catch (failure) {
      if (owner.active && life.current === owner)
        setError(failure instanceof Error ? failure.message : String(failure));
    }
  });
  useEffect(() => {
    const current = { active: true };
    life.current = current;
    void read();
    return () => {
      current.active = false;
    };
  }, [read]);
  useEffect(() => {
    if (!pendingId) return;
    const timer = setInterval(() => void read(), 1000);
    return () => clearInterval(timer);
  }, [pendingId, read]);
  const run = async () => {
    if (busy || !loaded || !plugins) return;
    setBusy(true);
    setError("");
    const current = life.current;
    const check = () => {
      if (!current.active) throw new Error("REPLICA_CLOSED: 配对页面已离开，原请求保留");
    };
    try {
      const context = await captureContentWriteContext();
      check();
      if (plugins.workspaceId !== context.database)
        throw new Error("DATABASE_REPLACED: 原同步服务所属资料库已变化");
      const normalized = name.trim().endsWith(".db") ? name.trim() : `${name.trim()}.db`;
      if (!pending && (!/^[A-Za-z\d_.-]+$/.test(normalized) || normalized.includes("..")))
        throw new Error(syncTranslator.t("pair.nameInvalid"));
      const request =
        pending ??
        (await mobileReplicaPairings.begin({
          id: crypto.randomUUID(),
          name: normalized,
          providerId,
          pairing,
        }));
      await pairMobileReplicaLibrary({
        id: request.request.id,
        context,
        registry: plugins.sync,
        check,
        adopt: name => app.handleSwitchDatabase(name, { report: false }),
      });
    } catch (failure) {
      if (current.active) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (current.active) {
        setBusy(false);
        await read();
      }
    }
  };
  const describe = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    const current = life.current;
    try {
      const context = await captureContentWriteContext();
      const value = await describeMobileReplicaLibrary({
        context,
        check: () => {
          if (!current.active) throw new Error("DATABASE_REPLACED");
        },
      });
      if (current.active) setLocalPairing(value);
    } catch (failure) {
      if (current.active) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (current.active) setBusy(false);
    }
  };
  const field = "bg-page text-ink-1 text-tau-body w-full rounded-xl px-3 py-2";
  return (
    <>
      <GroupLabel>{syncTranslator.t("pair.title")}</GroupLabel>
      <section className="setting-group space-y-3 px-[18px] py-4">
        <div className="flex">
          <ActionButton
            label={syncTranslator.t("pair.describe")}
            emphasis={false}
            disabled={busy}
            onClick={() => void describe()}
          />
        </div>
        {localPairing && (
          <textarea
            aria-label={syncTranslator.t("pair.localInfo")}
            className="bg-page text-ink-1 text-tau-sm w-full rounded-xl p-3"
            rows={4}
            readOnly
            value={localPairing}
            onFocus={event => event.target.select()}
          />
        )}
        <p className="text-ink-2 text-tau-sm">
          {syncTranslator.t(pending ? "pair.retained" : "pair.description")}
        </p>
        {pending ? (
          <p className="text-ink-1 text-tau-body">{pending.request.name}</p>
        ) : (
          <>
            <label className="text-ink-2 text-tau-sm block">
              {syncTranslator.t("pair.name")}
              <input
                className={field}
                value={name}
                disabled={busy || !loaded}
                onChange={event => setName(event.target.value)}
              />
            </label>
            <label className="text-ink-2 text-tau-sm block">
              {syncTranslator.t("pair.code")}
              <textarea
                className={field}
                rows={4}
                value={pairing}
                disabled={busy || !loaded}
                onChange={event => setPairing(event.target.value)}
              />
            </label>
          </>
        )}
        {error && (
          <p role="alert" className="text-danger text-tau-sm">
            {error}
          </p>
        )}
        <div className="flex gap-2">
          {(pending || operation?.retained) && (
            <ActionButton
              emphasis={false}
              disabled={busy}
              label={syncTranslator.t(pending ? "pair.retain" : "pair.resumeRetained")}
              onClick={() => void retain(Boolean(pending))}
            />
          )}
          {!loaded && (
            <ActionButton
              emphasis={false}
              label={syncTranslator.t("action.retry")}
              onClick={() => void read()}
            />
          )}
          <ActionButton
            emphasis
            label={syncTranslator.t(pending ? "pair.continue" : "pair.add")}
            busy={busy}
            disabled={
              busy || !loaded || !plugins || (!pending && (!name.trim() || !pairing.trim()))
            }
            onClick={() => void run()}
          />
        </div>
      </section>
    </>
  );
}
