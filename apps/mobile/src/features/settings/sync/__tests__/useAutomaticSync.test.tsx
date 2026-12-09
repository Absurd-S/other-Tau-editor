import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type {
  MainReplicaControlRequest,
  MainReplicaControlStatus,
} from "@tau/database-replication/main/registration";
import { useAutomaticSync } from "../useAutomaticSync";
import { setActiveDatabase } from "../../../../services/database-runtime";

const boundary = vi.hoisted(() => ({ read: vi.fn(), set: vi.fn() }));
vi.mock("../../../../services/replica-control", () => ({
  readMobileReplicaControl: boundary.read,
  setMobileReplicaControl: boundary.set,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, input: { name: string }) => {
    if (command === "database_generation") return `generation-${input.name}`;
    throw new Error(`unexpected native boundary: ${command}`);
  },
}));

it.each([undefined, "history"] as const)(
  "%s中止请求沿原登记发出，切库后迟到完成不会覆盖新库或锁住新操作",
  async target => {
    const status = (intentId: string): MainReplicaControlStatus => ({
      registration: {
        enabled: true,
        phase: "active",
        intentId,
        providerId: `provider-${intentId}`,
      },
      runtime: { phase: "idle" },
    });
    const first = status("first"),
      second = status("second");
    boundary.read.mockImplementation(async ({ context }) =>
      context.database === "first" ? first : second
    );
    let enteredResolve: () => void = () => undefined;
    let complete: (status: MainReplicaControlStatus) => void = () => undefined;
    const entered = new Promise<void>(resolve => {
      enteredResolve = resolve;
    });
    const completing = new Promise<MainReplicaControlStatus>(resolve => {
      complete = resolve;
    });
    let request: MainReplicaControlRequest | undefined;
    let originalCheck: (() => void) | undefined;
    boundary.set.mockImplementation(async input => {
      request = input.request;
      originalCheck = input.check;
      enteredResolve();
      return completing;
    });
    let state: ReturnType<typeof useAutomaticSync> | undefined;
    const current = () => {
      if (!state) throw new Error("hook not mounted");
      return state;
    };
    function Screen({ database }: { database: string }) {
      state = useAutomaticSync(database);
      return null;
    }
    const host = document.createElement("div"),
      root = createRoot(host);
    const render = async (database: string) => {
      setActiveDatabase(database);
      await act(async () => root.render(<Screen database={database} />));
    };
    try {
      await render("first");
      expect(current().status).toEqual(first);
      await act(async () => {
        current().cancelCollection("a".repeat(64), target);
        await entered;
      });
      expect(current().busy).toBe(true);
      expect(request).toEqual({
        enabled: true,
        providerId: "provider-first",
        intentId: "first",
        collection: { action: "cancel", id: "a".repeat(64), ...(target ? { target } : {}) },
      });
      await render("second");
      expect(current().status).toEqual(second);
      expect(current().busy).toBe(false);
      if (!originalCheck) throw new Error("original check missing");
      expect(originalCheck).toThrow("DATABASE_REPLACED");
      await act(async () => complete(first));
      expect(current().status).toEqual(second);
      expect(current().error).toBeUndefined();
      expect(current().busy).toBe(false);
    } finally {
      complete(first);
      await act(async () => root.unmount());
      setActiveDatabase("");
      vi.clearAllMocks();
    }
  }
);
