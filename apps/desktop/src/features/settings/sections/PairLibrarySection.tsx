import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useMemoizedFn } from "ahooks";
import { Button, Input } from "@tau/ui";
import type { ReplicaLibraryPairingOperation } from "@tau/database-replication/main/library-pairing";
import {
  beginReplicaLibraryPairing,
  continueReplicaLibraryPairing,
  finishReplicaLibraryPairing,
  readLibraryCatalog,
  readReplicaLibraryPairing,
  retainReplicaLibraryPairing,
  describeReplicaLibrary,
} from "@/commands/library-storage";
import { connectDatabaseByName } from "@/commands/database";
import { selectFile } from "@/commands/file";
import { activateLibrary, LIBRARY_CATALOG_QUERY } from "@/features/library-storage/catalog";
import { isDialogCancel } from "@/features/library-storage/errors";
import { SettingsGroup } from "../components/SettingsGroup";
import { useSyncI18n } from "../sync/i18n";

export function PairLibrarySection({ providerId, ready }: { providerId: string; ready: boolean }) {
  const { t } = useSyncI18n();
  const queries = useQueryClient();
  const [operation, setOperation] = useState<ReplicaLibraryPairingOperation>();
  const [loaded, setLoaded] = useState(false);
  const [name, setName] = useState("");
  const [parent, setParent] = useState("");
  const [pairing, setPairing] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [localPairing, setLocalPairing] = useState("");
  const live = useRef({ active: true });
  const pending =
    operation && operation.phase !== "complete" && !operation.retained ? operation : undefined;
  const pendingId = pending?.request.id;
  const retain = async (retained: boolean) => {
    if (!operation || busy) return;
    setBusy(true);
    setError("");
    try {
      const value = await retainReplicaLibraryPairing(operation.request.id, retained);
      if (live.current.active) setOperation(value);
    } catch (failure) {
      if (live.current.active)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (live.current.active) setBusy(false);
    }
  };
  const read = useMemoizedFn(async () => {
    const owner = live.current;
    try {
      const [value, catalog] = await Promise.all([
        readReplicaLibraryPairing(),
        loaded ? Promise.resolve(undefined) : readLibraryCatalog(),
      ]);
      if (owner.active && live.current === owner) {
        setOperation(value);
        if (catalog) setParent(old => old || catalog.defaultParent);
        setLoaded(true);
      }
    } catch (failure) {
      if (owner.active && live.current === owner)
        setError(failure instanceof Error ? failure.message : String(failure));
    }
  });
  const choose = async () => {
    try {
      const result = await selectFile({ properties: ["openDirectory", "createDirectory"] });
      if (live.current.active && result?.[0]) setParent(result[0]);
    } catch (failure) {
      if (live.current.active && !isDialogCancel(failure))
        setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  useEffect(() => {
    const current = { active: true };
    live.current = current;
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
    if (busy || !loaded || !ready) return;
    setBusy(true);
    setError("");
    const current = live.current;
    try {
      const request =
        pending ??
        (await beginReplicaLibraryPairing({
          id: crypto.randomUUID(),
          name: name.trim(),
          parent,
          providerId,
          pairing,
        }));
      if (!current.active) return;
      const published = await continueReplicaLibraryPairing(request.request.id);
      if (!current.active || !published.location) return;
      const catalog = await readLibraryCatalog();
      if (!current.active) return;
      queries.setQueryData(LIBRARY_CATALOG_QUERY, catalog);
      activateLibrary(published.location, catalog);
      await connectDatabaseByName(published.location.name);
      await finishReplicaLibraryPairing(request.request.id);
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
    const current = live.current;
    try {
      const value = await describeReplicaLibrary();
      if (current.active) setLocalPairing(value);
    } catch (failure) {
      if (current.active) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (current.active) setBusy(false);
    }
  };
  return (
    <SettingsGroup
      title={t("pair.title")}
      description={t(pending ? "pair.retained" : "pair.description")}
    >
      <div className="space-y-3">
        <Button disabled={busy} onClick={() => void describe()}>
          {t("pair.describe")}
        </Button>
        {localPairing && (
          <textarea
            aria-label={t("pair.localInfo")}
            rows={4}
            readOnly
            value={localPairing}
            onFocus={event => event.target.select()}
            className="bg-page text-ink-1 text-tau-body w-full rounded-lg p-3"
          />
        )}
        {pending ? (
          <p className="text-tau-body text-ink-1">{pending.request.name}</p>
        ) : (
          <>
            <label className="text-tau-meta text-ink-2 block">
              {t("pair.name")}
              <Input
                value={name}
                disabled={busy || !loaded}
                onChange={event => setName(event.target.value)}
              />
            </label>
            <label className="text-tau-meta text-ink-2 block">
              {t("pair.code")}
              <textarea
                className="bg-page text-ink-1 text-tau-body w-full rounded-lg px-3 py-2"
                rows={4}
                value={pairing}
                disabled={busy || !loaded}
                onChange={event => setPairing(event.target.value)}
              />
            </label>
            <div className="flex items-center gap-2">
              <span className="text-tau-meta text-ink-2 min-w-0 flex-1 break-all">{parent}</span>
              <Button disabled={busy || !loaded} onClick={() => void choose()}>
                {t("pair.location")}
              </Button>
            </div>
          </>
        )}
        {error && (
          <p role="alert" className="text-danger text-tau-meta">
            {error}
          </p>
        )}
        <div className="flex gap-2">
          {(pending || operation?.retained) && (
            <Button disabled={busy} onClick={() => void retain(Boolean(pending))}>
              {t(pending ? "pair.retain" : "pair.resumeRetained")}
            </Button>
          )}
          {!loaded && <Button onClick={() => void read()}>{t("action.retry")}</Button>}
          <Button
            variant="primary"
            loading={busy}
            disabled={
              !ready ||
              !loaded ||
              busy ||
              (!pending && (!name.trim() || !pairing.trim() || !parent))
            }
            onClick={() => void run()}
          >
            {t(pending ? "pair.continue" : "pair.add")}
          </Button>
        </div>
      </div>
    </SettingsGroup>
  );
}
