import { readMobileReplicaDiagnostics } from "../../../services/replica-diagnostics";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useMemoizedFn } from "ahooks";
import type {
  MainReplicaControlRequest,
  MainReplicaControlStatus,
  ReplicaCollectionTarget,
} from "@tau/database-replication/main/registration";
import {
  assertContentWriteContext,
  captureContentWriteContext,
} from "../../../services/content-write-context";
import {
  databaseReplacementState,
  subscribeDatabaseReplacement,
} from "../../../services/database-runtime";
import {
  readMobileReplicaControl,
  setMobileReplicaControl,
} from "../../../services/replica-control";

interface Owner {
  readonly key: string;
  active: boolean;
  reading: boolean;
  changing: boolean;
  serial: number;
}
export function useAutomaticSync(database: string | null) {
  const replacement = useSyncExternalStore(subscribeDatabaseReplacement, () =>
    databaseReplacementState(database ?? "")
  );
  const key = JSON.stringify([database, replacement.version]);
  const owner = useRef<Owner | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<{ key: string; status: MainReplicaControlStatus }>();
  const [failure, setFailure] = useState<{ key: string; error: unknown }>();
  const [readFailure, setReadFailure] = useState<{ key: string; error: unknown }>();
  const [changing, setChanging] = useState<string>();
  const read = useMemoizedFn(async (force = false) => {
    const current = owner.current;
    if (!database || !current?.active || current.key !== key || (!force && current.changing))
      return;
    if (current.reading && !force) return;
    current.reading = true;
    const serial = ++current.serial;
    const check = () => {
      if (!current.active || owner.current !== current)
        throw new Error("DATABASE_REPLACED: 原同步状态页面已失效");
    };
    try {
      const context = await captureContentWriteContext(database);
      check();
      const status = await readMobileReplicaControl({ context, check });
      check();
      if (serial === current.serial) {
        setSnapshot({ key, status });
        setReadFailure(undefined);
      }
    } catch (error) {
      if (current.active && owner.current === current && serial === current.serial)
        setReadFailure({ key, error });
    } finally {
      if (serial === current.serial) current.reading = false;
    }
  });
  useEffect(() => {
    if (!database || replacement.active) return;
    const current: Owner = { key, active: true, reading: false, changing: false, serial: 0 };
    owner.current = current;
    void read();
    const timer = setInterval(() => void read(), 1000);
    return () => {
      current.active = false;
      clearInterval(timer);
    };
  }, [database, key, replacement.active, read]);
  const status = snapshot?.key === key ? snapshot.status : undefined;
  const error =
    failure?.key === key ? failure.error : readFailure?.key === key ? readFailure.error : undefined;
  const set = useMemoizedFn(
    async (
      enabled: boolean,
      providerId?: string,
      localReadOnlyPlugins?: readonly string[],
      retireActor?: string,
      collection?: MainReplicaControlRequest["collection"]
    ) => {
      const current = owner.current;
      if (!database || !status || !current?.active || current.key !== key || current.changing)
        return;
      current.changing = true;
      current.serial++;
      setChanging(key);
      setFailure(undefined);
      const check = () => {
        if (!current.active || owner.current !== current)
          throw new Error("DATABASE_REPLACED: 原同步启停页面已失效");
      };
      try {
        const context = await captureContentWriteContext(database);
        check();
        assertContentWriteContext(context);
        const next = await setMobileReplicaControl({
          context,
          check,
          request: {
            enabled,
            providerId,
            intentId: status.registration?.intentId,
            ...(localReadOnlyPlugins !== undefined ? { localReadOnlyPlugins } : {}),
            ...(retireActor !== undefined ? { retireActor } : {}),
            ...(collection ? { collection } : {}),
          },
        });
        check();
        setSnapshot({ key, status: next });
      } catch (error) {
        if (current.active && owner.current === current) setFailure({ key, error });
      } finally {
        if (current.active && owner.current === current) {
          await read(true);
          current.changing = false;
          setChanging(undefined);
        }
      }
    }
  );
  const diagnostics = useMemoizedFn(async () => {
    const current = owner.current;
    if (!database || !current?.active || current.key !== key) throw new Error("DATABASE_REPLACED");
    const check = () => {
      if (!current.active || owner.current !== current) throw new Error("DATABASE_REPLACED");
    };
    const context = await captureContentWriteContext(database);
    check();
    return readMobileReplicaDiagnostics(context, check);
  });
  return {
    diagnostics,
    scopeKey: key,
    status,
    error,
    loading: !status && error === undefined,
    busy: changing === key,
    blocked: replacement.active || !status || changing === key || Boolean(status.registration),
    read: () => void read(),
    set: (enabled: boolean, providerId?: string, localReadOnlyPlugins?: readonly string[]) =>
      void set(enabled, providerId, localReadOnlyPlugins),
    cancelCollection: (id: string, target?: ReplicaCollectionTarget) =>
      void set(true, status?.registration?.providerId, undefined, undefined, {
        action: "cancel",
        id,
        ...(target ? { target } : {}),
      }),
    retire: (actor: string) => void set(true, status?.registration?.providerId, undefined, actor),
  };
}
