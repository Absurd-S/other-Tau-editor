import { throttleReplicaProgress } from "@tau/database-replication/progress";
import { subscribeMobileReplicaProgress } from "../../../services/replica-background";
import { readMobileReplicaDiagnostics } from "../../../services/replica-diagnostics";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useMemoizedFn } from "ahooks";
import type {
  MainReplicaControlRequest,
  MainReplicaControlStatus,
  ReplicaCollectionTarget,
} from "@tau/database-replication/main/registration";
import type { ReplicaSyncConfiguration } from "@tau/database-replication/schedule";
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
  readMobileReplicaSyncConfiguration,
  setMobileReplicaControl,
  syncMobileReplicaNow,
  writeMobileReplicaSyncConfiguration,
} from "../../../services/replica-control";

interface Owner {
  readonly key: string;
  active: boolean;
  reading: boolean;
  changing: boolean;
  configuring: boolean;
  serial: number;
}
export function useAutomaticSync(database: string | null) {
  const replacement = useSyncExternalStore(subscribeDatabaseReplacement, () =>
    databaseReplacementState(database ?? "")
  );
  const key = JSON.stringify([database, replacement.version]);
  const owner = useRef<Owner | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<{ key: string; status: MainReplicaControlStatus }>();
  useEffect(
    () =>
      subscribeMobileReplicaProgress((name, progress) => {
        if (name === database)
          setSnapshot(previous =>
            previous?.key === key
              ? {
                  key,
                  status: { ...previous.status, runtime: { ...previous.status.runtime, progress } },
                }
              : previous
          );
      }),
    [database, key]
  );
  const [scheduleSnapshot, setScheduleSnapshot] = useState<{
    key: string;
    config: ReplicaSyncConfiguration;
  }>();
  const [syncingNow, setSyncingNow] = useState<string>();
  const [savingSchedule, setSavingSchedule] = useState<string>();
  const [failure, setFailure] = useState<{ key: string; error: unknown }>();
  const [readFailure, setReadFailure] = useState<{ key: string; error: unknown }>();
  const [changing, setChanging] = useState<string>();
  const read = useMemoizedFn(async (force = false) => {
    const current = owner.current;
    if (
      !database ||
      !current?.active ||
      current.key !== key ||
      (!force && (current.changing || current.configuring))
    )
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
      const [status, config] = await Promise.allSettled([
        readMobileReplicaControl({ context, check }),
        readMobileReplicaSyncConfiguration({ context, check }),
      ]);
      check();
      if (serial === current.serial) {
        if (status.status === "fulfilled") setSnapshot({ key, status: status.value });
        setScheduleSnapshot(
          config.status === "fulfilled" ? { key, config: config.value } : undefined
        );
        const rejected =
          status.status === "rejected" ? status : config.status === "rejected" ? config : undefined;
        setReadFailure(rejected ? { key, error: rejected.reason } : undefined);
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
    const current: Owner = {
      key,
      active: true,
      reading: false,
      changing: false,
      configuring: false,
      serial: 0,
    };
    owner.current = current;
    void read();
    const timer = setInterval(() => void read(), 1000);
    return () => {
      current.active = false;
      clearInterval(timer);
    };
  }, [database, key, replacement.active, read]);
  const status = snapshot?.key === key ? snapshot.status : undefined;
  const schedule = scheduleSnapshot?.key === key ? scheduleSnapshot.config : undefined;
  const error =
    failure?.key === key ? failure.error : readFailure?.key === key ? readFailure.error : undefined;
  const set = useMemoizedFn(
    async (
      action: boolean | "overwrite",
      providerId?: string,
      localReadOnlyPlugins?: readonly string[],
      retireActor?: string,
      collection?: MainReplicaControlRequest["collection"],
      activationId?: string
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
          onProgress: throttleReplicaProgress(progress => {
            check();
            setSnapshot(previous =>
              previous?.key === key
                ? { key, status: { ...previous.status, runtime: { phase: "syncing", progress } } }
                : previous
            );
          }),
          context,
          check,
          request: {
            enabled: action === true,
            ...(action === "overwrite" ? { exitToOverwrite: true } : {}),
            ...(activationId ? { activationId } : {}),
            providerId,
            intentId: status.registration?.intentId,
            ...(localReadOnlyPlugins !== undefined ? { localReadOnlyPlugins } : {}),
            ...(retireActor !== undefined ? { retireActor } : {}),
            ...(collection ? { collection } : {}),
          },
        });
        check();
        setSnapshot({ key, status: next });
        return next;
      } catch (error) {
        if (current.active && owner.current === current) setFailure({ key, error });
        if (activationId) throw error;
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
  const configure = useMemoizedFn(async (patch: Partial<ReplicaSyncConfiguration>) => {
    const current = owner.current;
    if (
      !database ||
      !schedule ||
      !current?.active ||
      current.key !== key ||
      current.changing ||
      current.configuring
    )
      return;
    current.configuring = true;
    current.serial++;
    const nextConfig: ReplicaSyncConfiguration = { ...schedule, ...patch };
    setSavingSchedule(key);
    setFailure(undefined);
    const check = () => {
      if (!current.active || owner.current !== current)
        throw new Error("DATABASE_REPLACED: 原同步设置页面已失效");
    };
    try {
      const context = await captureContentWriteContext(database);
      check();
      const saved = await writeMobileReplicaSyncConfiguration({ context, check }, nextConfig);
      check();
      setScheduleSnapshot({ key, config: saved });
      await read(true);
      return saved;
    } catch (error) {
      if (current.active && owner.current === current) setFailure({ key, error });
    } finally {
      if (current.active && owner.current === current) {
        current.configuring = false;
        setSavingSchedule(undefined);
      }
    }
  });
  const syncNow = useMemoizedFn(async () => {
    const current = owner.current;
    if (!database || !current?.active || current.key !== key || current.changing) return;
    setSyncingNow(key);
    setFailure(undefined);
    const check = () => {
      if (!current.active || owner.current !== current)
        throw new Error("DATABASE_REPLACED: 原同步页面已失效");
    };
    try {
      const context = await captureContentWriteContext(database);
      check();
      const next = await syncMobileReplicaNow({ context, check });
      check();
      setSnapshot({ key, status: next });
      return next;
    } catch (error) {
      if (current.active && owner.current === current) setFailure({ key, error });
      throw error;
    } finally {
      if (current.active && owner.current === current) setSyncingNow(undefined);
    }
  });
  return {
    diagnostics,
    scopeKey: key,
    status,
    schedule,
    error,
    loading: !status && error === undefined,
    busy: changing === key,
    syncingNow: syncingNow === key,
    savingSchedule: savingSchedule === key,
    blocked: replacement.active || !status || changing === key || Boolean(status.registration),
    read: () => void read(),
    configure,
    syncNow,
    set: (enabled: boolean, providerId?: string, localReadOnlyPlugins?: readonly string[]) =>
      void set(enabled, providerId, localReadOnlyPlugins),
    exitToOverwrite: () => set("overwrite"),
    activate: (id: string, providerId?: string, plugins?: readonly string[]) =>
      set(true, providerId, status?.registration ? undefined : plugins, undefined, undefined, id),
    stopActivation: async (id: string) => {
      if (!database) throw new Error("DATABASE_REPLACED");
      const current = owner.current;
      const context = await captureContentWriteContext(database);
      const check = () => {
        if (!current?.active || owner.current !== current || current.key !== key)
          throw new Error("DATABASE_REPLACED");
        assertContentWriteContext(context);
      };
      check();
      return setMobileReplicaControl({
        context,
        check,
        request: { enabled: false, activationId: id },
      });
    },
    cancelCollection: (id: string, target?: ReplicaCollectionTarget) =>
      void set(true, status?.registration?.providerId, undefined, undefined, {
        action: "cancel",
        id,
        ...(target ? { target } : {}),
      }),
    retire: (actor: string) => void set(true, status?.registration?.providerId, undefined, actor),
  };
}
