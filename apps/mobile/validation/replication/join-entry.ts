import {
  ReplicaRegistrations,
  replicaRegistrationKey,
  replicaGenerationKey,
} from "@tau/database-replication/registration";
import { canonicalJson } from "@tau/db-schema/replication";
import { HttpReplicaProvider } from "@tau/database-replication/http-provider";
import type { CapturedSourceConfiguration } from "@tau/database-replication/captured-source";
import {
  requestMobileReplicaRegistration,
  restoreMobileReplicaRegistration,
} from "../../src/services/replica-registration";
import { setActiveDatabase } from "../../src/services/database-runtime";
import { settleLibraryRequests } from "../../src/services/ipc-requests";
import { setMobileReplicaControl } from "../../src/services/replica-control";
import type { ReplicaInvoke } from "../../src/services/replica-capture";

import type { MobileJoinFixture, MobileJoinResult } from "./join-fixture";

const assert = (value: unknown, message: string) => {
  if (!value) throw new Error(message);
};

export async function runMobileJoinBrowser(fixture: MobileJoinFixture): Promise<MobileJoinResult> {
  const results: Record<string, unknown> = {};
  setActiveDatabase("library");
  const registrations = new ReplicaRegistrations({
    read: async key => localStorage.getItem(key) ?? undefined,
    async compare(key, expected, value) {
      if ((localStorage.getItem(key) ?? undefined) !== expected) return false;
      localStorage.setItem(key, value);
      return true;
    },
  });
  try {
    for (const name of [
      "dirty",
      "pending",
      "different",
      "race",
      "forged",
      "scope-forged",
      "faults",
    ]) {
      let configuration = fixture.configurations[name];
      if (!configuration) throw new Error("join case configuration missing");
      const native = async <T>(input: unknown): Promise<T> => {
        const response = await fetch(`/replica-native/${name}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        });
        const value = (await response.json()) as { result?: T; error?: string };
        if (!response.ok || value.error)
          throw new Error(value.error ?? "join native transport failed");
        return value.result as T;
      };
      let crash: "before" | "after" | undefined,
        race = name === "race" || name === "forged" || name === "scope-forged",
        badPart = false,
        badManifest = false,
        partReads = 0;
      let loseAdmissionReply = false;
      let admissionBarrier: { reached(): void; wait: Promise<void> } | undefined;
      let joinProfile: string | undefined;
      let barrier: { reached(): void; wait: Promise<void> } | undefined;
      let closed = false;
      const check = () => {
        if (closed) throw new Error("DATABASE_REPLACED: join case closed");
      };
      const transport: ReplicaInvoke = async <T>(
        command: string,
        args: { payload: unknown }
      ): Promise<T> => {
        const payload = args.payload as Record<string, unknown>;
        if (command === "replica_endpoint") return native<T>({ action: "endpoint", payload });
        const actions: Record<string, string> = {
          replica_storage: "storage",
          replica_registration_observe: "registrationObserve",
          replica_registration_prepare: "registrationPrepare",
          replica_bootstrap_observe: "bootstrapObserve",
          replica_bootstrap_commit: "bootstrapCommit",
          replica_snapshot_open: "snapshotOpen",
          replica_snapshot_receipt: "snapshotReceipt",
          replica_snapshot_check: "snapshotCheck",
          replica_snapshot_read: "snapshotRead",
          replica_snapshot_release: "snapshotRelease",
          replica_changeset_transfer: "bootstrapStream",
          replica_capture_registration: "registration",
          replica_capture_extend: "extendCapture",
          replica_capture_observe: "observe",
          replica_capture_snapshot: "snapshot",
          replica_capture_inverse: "inverse",
          replica_capture_tail: "tail",
          replica_capture_commit: "convert",
        };
        const action = actions[command];
        if (!action) throw new Error("unknown join native request");
        const streamOpen = action === "bootstrapStream" && payload.command === "open";
        const streamCommit = action === "bootstrapStream" && payload.command === "commit";
        if (action === "bootstrapCommit" || streamOpen) {
          const target = streamOpen ? (payload.target as Record<string, unknown>) : payload;
          const join = target.join as { profile: string; tables: string[] };
          joinProfile ??= join.profile;
          if (name === "scope-forged")
            join.tables = join.tables.filter(table => table !== "home_panel_layout");
        }
        if ((action === "bootstrapCommit" || streamOpen) && race) {
          race = false;
          await native({
            action: "business",
            kind: "statement",
            sql: "INSERT INTO home_panel_layout VALUES('concurrent-local',99,0,1)",
          });
          if (name === "forged" || name === "scope-forged")
            payload.expected = (await native<{ stamp: string }>({ action: "snapshot" })).stamp;
        }
        const result = await native<T>(
          (action.startsWith("snapshot") && action !== "snapshot") ||
            action === "bootstrapStream" ||
            action === "storage"
            ? {
                action,
                payload,
                ...(streamCommit
                  ? { crashBefore: crash === "before", crashAfter: crash === "after" }
                  : {}),
              }
            : action === "registrationPrepare"
              ? { action, request: payload }
              : action === "tail"
                ? { action, request: payload }
                : action === "snapshot"
                  ? { action }
                  : {
                      action,
                      ...(["bootstrapObserve", "registration", "observe"].includes(action)
                        ? { scope: payload }
                        : payload),
                      ...(action === "bootstrapCommit"
                        ? { crashBefore: crash === "before", crashAfter: crash === "after" }
                        : {}),
                    }
        );
        if (action === "registrationPrepare" && loseAdmissionReply) {
          loseAdmissionReply = false;
          throw new Error("admission reply lost");
        }
        if (action === "registrationPrepare" && admissionBarrier) {
          const waiting = admissionBarrier;
          admissionBarrier = undefined;
          waiting.reached();
          await waiting.wait;
        }
        return result;
      };
      const enrollment = (policies?: () => typeof fixture.policies) =>
        requestMobileReplicaRegistration({
          context: { database: "library", generation: configuration.generation, version: 0 },
          enrollment: { initialization: "join", providerId: "join.http", pairing: fixture.pairing },
          registrations,
          check,
          transport,
          policies,
        });
      let defaultRejected = false;
      try {
        await enrollment();
      } catch (error) {
        defaultRejected = error instanceof Error && error.name === "MainReplicationNotReady";
        assert(
          !(await registrations.readGeneration(configuration.generation)),
          "rejected enrollment changed intent"
        );
      }
      assert(defaultRejected, "ordinary enrollment bypassed the complete gate");
      if (name === "pending" || name === "different") {
        let rejected = false;
        try {
          await enrollment(() => fixture.policies);
        } catch (error) {
          rejected =
            error instanceof Error &&
            error.message.includes("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
        }
        assert(rejected, "enrollment replaced original source or queue");
        assert(
          !(await registrations.readGeneration(configuration.generation)),
          "rejected enrollment changed intent"
        );
        results[name] = {
          originalQueueRejected: name === "pending",
          originalSourceRejected: name === "different",
        };
        continue;
      }
      const saved = await enrollment(() => fixture.policies);
      const enrollmentMaterials = {
        registration: localStorage.getItem(replicaRegistrationKey(saved)),
        generation: localStorage.getItem(replicaGenerationKey(saved.generation)),
      };
      configuration = { ...configuration, actor: saved.actor };
      const scope = { database: "library", configuration };
      let host: Awaited<ReturnType<typeof restoreMobileReplicaRegistration>>;
      const restore = () =>
        restoreMobileReplicaRegistration({
          context: { database: "library", generation: configuration.generation, version: 0 },
          registrations,
          check,
          transport,
          policies: () => fixture.policies,
          async provider(_registration, signal) {
            const actual = new HttpReplicaProvider(location.origin, fixture.relayToken);
            return {
              get: async (object: string) => {
                signal.throwIfAborted();
                let value = await actual.get(object);
                if (badManifest && value && object.endsWith("/checkpoint.json")) {
                  const manifest = JSON.parse(new TextDecoder().decode(value));
                  manifest.header.source = "another-library";
                  value = new TextEncoder().encode(JSON.stringify(manifest));
                }
                if (object.includes("/checkpoint-parts/")) {
                  if ((await registrations.read(saved))?.phase === "requested") partReads++;
                  if (badPart && value) value = new Uint8Array([0]);
                  if (barrier) {
                    const waiting = barrier;
                    barrier = undefined;
                    waiting.reached();
                    await waiting.wait;
                  }
                }
                signal.throwIfAborted();
                return value;
              },
              putImmutable: (object: string, bytes: Uint8Array) => {
                signal.throwIfAborted();
                return actual.putImmutable(object, bytes);
              },
              list: (prefix: string, after?: string) => {
                signal.throwIfAborted();
                return actual.list(prefix, after);
              },
              changes: (prefix: string, cursor?: string) => {
                signal.throwIfAborted();
                return actual.changes(prefix, cursor);
              },
            };
          },
        });
      const uninitialized = async () =>
        assert(
          (await native<{ status: string }>({ action: "bootstrapObserve", scope })).status ===
            "snapshot",
          "failed join retained a partial baseline"
        );
      const failure = async (body: () => Promise<unknown>, expected: string) => {
        let failed = false;
        let actual = "resolved";
        try {
          await body();
        } catch (error) {
          actual = error instanceof Error ? error.message : String(error);
          failed = actual.includes(expected);
        }
        assert(failed, `join did not reject ${expected}: ${actual}`);
      };
      try {
        host = await restore();
        if (!host) throw new Error("join registration absent");
        const activeHost = host;
        if (name === "dirty" || name === "race" || name === "forged" || name === "scope-forged") {
          await failure(
            () => activeHost.resume(),
            name === "scope-forged" ? "REPLICA_BOOTSTRAP_INVALID" : "REPLICA_BOOTSTRAP_NOT_EMPTY"
          );
          await uninitialized();
          assert(
            (await registrations.read(saved))?.phase === "requested",
            "rejected join confirmed intent"
          );
          results[name] = {
            originalFactsPreserved: true,
            partReads,
            profileScopeRefused: name === "scope-forged",
          };
          continue;
        }
        await native({ action: "backup", name: "before-failures.db" });
        let reached: () => void = () => undefined,
          release: () => void = () => undefined;
        const reachedRead = new Promise<void>(resolve => {
            reached = resolve;
          }),
          wait = new Promise<void>(resolve => {
            release = resolve;
          });
        barrier = { reached, wait };
        const opening = host.resume();
        await reachedRead;
        const pause = host.pause();
        let drained = false;
        const drain = settleLibraryRequests().then(() => {
          drained = true;
        });
        await Promise.resolve();
        assert(!drained, "canceled join ignored an active checkpoint read");
        release();
        await Promise.all([opening, pause, drain]);
        await uninitialized();
        badManifest = true;
        await failure(() => activeHost.resume(), "REPLICA_SCHEMA_HISTORY_INVALID");
        badManifest = false;
        await uninitialized();
        badPart = true;
        await failure(() => activeHost.resume(), "检查点分页校验失败");
        badPart = false;
        await uninitialized();
        await native({
          action: "unmanaged",
          sql: "CREATE TEMP TRIGGER join_statement_fault BEFORE INSERT ON main.replica_capture_state BEGIN SELECT RAISE(ABORT,'join statement fault');END",
        });
        await failure(() => activeHost.resume(), "REPLICA_CHANGESET_DAMAGED");
        await uninitialized();
        await native({
          action: "unmanaged",
          sql: "DROP TRIGGER join_statement_fault",
        });
        await native({ action: "failJoinCommit" });
        await failure(() => activeHost.resume(), "constraint failed");
        await uninitialized();
        await native({ action: "resumeJoinCommit" });
        await native({ action: "backup", name: "after-failures.db" });
        crash = "before";
        await failure(() => activeHost.resume(), "96");
        await native({ action: "reopen" });
        crash = undefined;
        await uninitialized();
        await native({ action: "backup", name: "after-crash-before.db" });
        crash = "after";
        await failure(() => activeHost.resume(), "98");
        await native({ action: "reopen" });
        crash = undefined;
        const installed = await native<{
          state: { actor: string };
          capture: CapturedSourceConfiguration;
        }>({ action: "registrationObserve", generation: configuration.generation });
        assert(
          installed.state.actor === saved.actor &&
            canonicalJson(installed.capture) === canonicalJson(configuration),
          "committed join changed the saved identity"
        );
        assert(
          (await registrations.read(saved))?.phase === "requested",
          "lost join reply confirmed intent"
        );
        await native({ action: "backup", name: "after-commit-crash.db" });
        const beforeResume = partReads;
        await host.resume();
        assert(
          partReads === beforeResume,
          "committed join downloaded the original baseline again before ready"
        );
        assert(
          (await registrations.read(saved))?.phase === "active",
          "reopened join did not confirm original intent"
        );
        const activeIntent = await registrations.read(saved);
        if (!activeIntent) throw new Error("active control intent absent");
        const context = { database: "library", generation: configuration.generation, version: 0 };
        const control = (
          enabled: boolean,
          intentId: string,
          providerId = saved.providerId,
          fullGate = false
        ) =>
          setMobileReplicaControl({
            context,
            check,
            registrations,
            transport,
            ...(!fullGate ? { policies: () => fixture.policies } : {}),
            request: { enabled, intentId, providerId },
          });
        const paused = await control(false, activeIntent.intentId);
        assert(paused.registration?.enabled === false, "ordinary pause did not persist intent");
        // 夹具没有AppShell effect；显式执行其宿主清理，不把它算作普通后台验收。
        await host.pause();
        await native({
          action: "business",
          kind: "statement",
          sql: "UPDATE home_panel_layout SET sort=42,update_time=3 WHERE panel_id='edited'",
        });
        await native({ action: "backup", name: "after-offline-input.db" });
        const pausedIntent = await registrations.read(saved);
        if (!pausedIntent) throw new Error("paused control intent absent");
        await failure(() => control(true, activeIntent.intentId), "REPLICA_REGISTRATION_CONFLICT");
        await failure(
          () => control(true, pausedIntent.intentId, "different.provider"),
          "REPLICA_PROVIDER_CHANGED"
        );
        await failure(() => control(true, pausedIntent.intentId, saved.providerId, true), "同步");
        loseAdmissionReply = true;
        await failure(() => control(true, pausedIntent.intentId), "admission reply lost");
        assert(
          canonicalJson(await registrations.read(saved)) === canonicalJson(pausedIntent),
          "rejected resume rewrote paused intent"
        );
        await native({ action: "backup", name: "after-rejected-resumes.db" });
        const resumed = await control(true, pausedIntent.intentId);
        assert(resumed.registration?.enabled === true, "ordinary resume did not persist intent");
        const intermediate = await registrations.read(saved);
        if (!intermediate) throw new Error("resumed control intent absent");
        let reachedAdmission: () => void = () => undefined,
          releaseAdmission: () => void = () => undefined;
        const admissionReached = new Promise<void>(resolve => {
          reachedAdmission = resolve;
        });
        admissionBarrier = {
          reached: reachedAdmission,
          wait: new Promise<void>(resolve => {
            releaseAdmission = resolve;
          }),
        };
        const lateResume = failure(
          () => control(true, intermediate.intentId),
          "REPLICA_REGISTRATION_CONFLICT"
        );
        await admissionReached;
        await control(false, intermediate.intentId);
        releaseAdmission();
        await lateResume;
        const latestPause = await registrations.read(saved);
        if (!latestPause || latestPause.enabled)
          throw new Error("late resume overwrote newer pause");
        await control(true, latestPause.intentId);
        const resumedIntent = await registrations.read(saved);
        assert(
          resumedIntent?.actor === saved.actor &&
            resumedIntent.epoch === saved.epoch &&
            resumedIntent.initialization === "join",
          "ordinary resume rebound paired library"
        );
        await native({ action: "editSource" });
        await host.resume();
        await host.syncNow();
        await native({ action: "flushSource" });
        await host.syncNow();
        await native({ action: "backup", name: "final-target.db" });
        results[name] = {
          cancelDrained: true,
          badPartPreserved: true,
          wrongManifestPreserved: true,
          statementFailurePreserved: true,
          commitFailurePreserved: true,
          crashes: [96, 98],
          sameActor: true,
          committedBaselineNotReadAgain: true,
          ordinaryControl: {
            paused: pausedIntent,
            resumed: resumedIntent,
            staleIntentRefused: true,
            wrongProviderRefused: true,
            fullGateRefused: true,
            lostAdmissionReplyPreserved: true,
            lateResumeCannotOverwritePause: true,
            appShellVerified: false,
          },
          partReads,
          registration: await registrations.read(saved),
          enrollmentMaterials,
          joinProfile,
        };
      } finally {
        await host?.close();
        closed = true;
      }
    }
    return { cases: results, constructionOnly: true, fullObjectiveComplete: false };
  } finally {
    setActiveDatabase("");
  }
}

window.runMobileJoinBrowser = runMobileJoinBrowser;
