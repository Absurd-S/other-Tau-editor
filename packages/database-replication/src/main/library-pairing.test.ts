// @vitest-environment node
import { expect, it } from "vitest";
import { ReplicaLibraryPairings, completeReplicaLibraryPairing } from "./library-pairing";

const request = {
  id: "pairing-one",
  name: "paired.db",
  providerId: "storage",
  pairing: JSON.stringify({
    format: "tau-replica-pairing",
    version: 1,
    sourceId: "source",
    epoch: "epoch",
    profileHash: "a".repeat(64),
    schemaRevision: 37,
  }),
};
function fixture() {
  const values = new Map<string, string>();
  let lose: string | undefined;
  const pairings = new ReplicaLibraryPairings({
    async read(key) {
      return values.get(key);
    },
    async compare(key, expected, value) {
      if (values.get(key) !== expected) return false;
      values.set(key, value);
      if (JSON.parse(value).phase === lose) {
        lose = undefined;
        throw new Error("acknowledgement lost");
      }
      return true;
    },
  });
  return {
    values,
    pairings,
    lose: (phase: string) => {
      lose = phase;
    },
  };
}

it("安装确认丢失后保留原请求，发布中断重开不重新安装旧候选", async () => {
  const f = fixture();
  await f.pairings.begin(request);
  f.lose("installed");
  const calls: string[] = [];
  let fail = true;
  const ports = {
    pairings: f.pairings,
    id: request.id,
    check: () => undefined,
    install: async () => {
      calls.push("install");
    },
    publish: async () => {
      calls.push("publish");
      if (fail) throw new Error("publication interrupted");
      return "original-target";
    },
    adopt: async (target: string) => {
      calls.push(`adopt:${target}`);
    },
  };
  await expect(completeReplicaLibraryPairing(ports)).rejects.toThrow("acknowledgement lost");
  expect((await f.pairings.read())?.phase).toBe("installed");
  await expect(completeReplicaLibraryPairing(ports)).rejects.toThrow("publication interrupted");
  fail = false;
  expect((await completeReplicaLibraryPairing(ports)).phase).toBe("complete");
  expect(calls).toEqual(["install", "publish", "publish", "adopt:original-target"]);
  await completeReplicaLibraryPairing(ports);
  expect(calls).toEqual(["install", "publish", "publish", "adopt:original-target"]);
});

it("发布或切库确认丢失后继续原目标，不分配新代次或重新准备候选", async () => {
  for (const phase of ["published", "complete"]) {
    const f = fixture();
    await f.pairings.begin(request);
    f.lose(phase);
    const calls: string[] = [];
    const ports = {
      pairings: f.pairings,
      id: request.id,
      check: () => undefined,
      install: async () => {
        calls.push("install");
      },
      publish: async () => {
        calls.push("publish");
        return "target";
      },
      adopt: async () => {
        calls.push("adopt");
      },
    };
    await expect(completeReplicaLibraryPairing(ports)).rejects.toThrow("acknowledgement lost");
    await completeReplicaLibraryPairing(ports);
    expect(calls).toEqual(
      phase === "published"
        ? ["install", "publish", "publish", "adopt"]
        : ["install", "publish", "adopt"]
    );
    expect((await f.pairings.read())?.request.id).toBe(request.id);
  }
});

it("新请求不能取代未结束的旧配对，损坏材料也不能当作缺失重建", async () => {
  const f = fixture();
  await f.pairings.begin(request);
  const before = [...f.values];
  await expect(f.pairings.begin({ ...request, id: "another" })).rejects.toThrow(
    "REPLICA_PAIRING_CONFLICT"
  );
  await expect(f.pairings.begin({ ...request, parent: "/changed" })).rejects.toThrow(
    "REPLICA_PAIRING_CONFLICT"
  );
  expect([...f.values]).toEqual(before);
  const key = [...f.values.keys()][0];
  if (!key) throw new Error("pairing record missing");
  f.values.set(key, "damaged");
  await expect(f.pairings.read()).rejects.toThrow("REPLICA_PAIRING_DAMAGED");
  await expect(f.pairings.begin(request)).rejects.toThrow("REPLICA_PAIRING_DAMAGED");
  expect(f.values.get(key)).toBe("damaged");
  const invalid = JSON.stringify({
    ...JSON.parse(before[0]?.[1] ?? "{}"),
    phase: "complete",
    retained: true,
  });
  f.values.set(key, invalid);
  await expect(f.pairings.read()).rejects.toThrow("REPLICA_PAIRING_DAMAGED");
  expect(f.values.get(key)).toBe(invalid);
});

it("保留请求后禁止迟到发布触发切库，新请求另存原恢复记录而不删原材料", async () => {
  const f = fixture();
  await f.pairings.begin(request);
  let adopted = false;
  await expect(
    completeReplicaLibraryPairing({
      pairings: f.pairings,
      id: request.id,
      check: () => undefined,
      install: async () => undefined,
      publish: async () => {
        await f.pairings.setRetained(request.id, true);
        return "target";
      },
      adopt: async () => {
        adopted = true;
      },
    })
  ).rejects.toThrow("REPLICA_PAIRING_CONFLICT");
  expect(adopted).toBe(false);
  const retained = await f.pairings.read();
  expect(retained?.phase).toBe("installed");
  expect(retained?.retained).toBe(true);
  await f.pairings.setRetained(request.id, false);
  expect((await f.pairings.read())?.phase).toBe("installed");
  await f.pairings.setRetained(request.id, true);
  const next = await f.pairings.begin({ ...request, id: "new-request", name: "new.db" });
  expect(next.phase).toBe("requested");
  expect(
    [...f.values.values()]
      .map(raw => JSON.parse(raw))
      .some(
        value =>
          value.request.id === request.id && value.phase === "installed" && value.retained === true
      )
  ).toBe(true);
});
