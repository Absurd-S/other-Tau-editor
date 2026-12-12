import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  databaseReplacementState,
  replaceLocalLibrary,
  setActiveDatabase,
} from "../../../services/database-runtime";
import type {
  PublicShareOverviewResponse,
  PublicSharePollPairingResponse,
} from "../../../services/tauri";
import { publicShareKeys } from "../../contentExport/publicShare";
import { PublicShareManagePage } from "../PublicShareManagePage";

const { overview, poll } = vi.hoisted(() => ({
  overview: vi.fn<() => Promise<PublicShareOverviewResponse>>(),
  poll: vi.fn<() => Promise<PublicSharePollPairingResponse>>(),
}));
vi.mock("../../../services/tauri", () => ({
  publicShareOverview: overview,
  publicSharePollPairing: poll,
}));
vi.mock("../../../router", () => ({ useNavigator: () => ({}) }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

const database = "share-manage.db";
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
function response(status: PublicShareOverviewResponse["status"]): PublicShareOverviewResponse {
  return {
    sourceId: "source1",
    status,
    spaceId: null,
    usage: null,
    shares: [],
    pendingPairings: [],
    deviceCount: null,
    updatedAt: 0,
    pairing:
      status === "pairing"
        ? { pairingId: "pair", code: "123456", expiresAt: Date.now() + 10000 }
        : null,
  };
}
function render() {
  return act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <PublicShareManagePage />
      </QueryClientProvider>
    )
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  setActiveDatabase(database);
  client = new QueryClient();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  document.body.innerHTML = "";
  setActiveDatabase("");
  vi.resetAllMocks();
  vi.useRealTimers();
});

it("倒计时重渲染不触发额外刷新，慢轮询仅有一个在途，过期后忽略迟到的批准", async () => {
  const slow = deferred<PublicSharePollPairingResponse>();
  poll.mockReturnValue(slow.promise);
  overview
    .mockResolvedValueOnce(response("pairing"))
    .mockResolvedValueOnce(response("needs-pairing"));
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(9000));
  expect(overview).toHaveBeenCalledTimes(1);
  expect(poll).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  await act(async () => slow.resolve({ pairingId: "pair", state: "approved", spaceId: "space" }));
  await act(async () => vi.advanceTimersByTimeAsync(6000));
  expect(poll).toHaveBeenCalledTimes(1);
  expect(overview).toHaveBeenCalledTimes(2);
  expect(
    client.getQueryData(publicShareKeys.overview(database, databaseReplacementState().version))
  ).toMatchObject({ status: "needs-pairing" });
});

it("替换同名资料库后迟到的旧概览不会回填缓存或重启轮询", async () => {
  const old = deferred<PublicShareOverviewResponse>();
  const oldKey = publicShareKeys.overview(database, databaseReplacementState().version);
  overview.mockReturnValueOnce(old.promise).mockResolvedValueOnce(response("offline"));
  await render();
  await act(async () => replaceLocalLibrary(database, async () => undefined));
  await act(async () => old.resolve(response("pairing")));
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(client.getQueryData(oldKey)).toBeUndefined();
  expect(
    client.getQueryData(publicShareKeys.overview(database, databaseReplacementState().version))
  ).toMatchObject({ status: "offline" });
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  expect(poll).not.toHaveBeenCalled();
});

it("待审批请求过期时从入口缓存移除，不影响仍有效的请求", async () => {
  const now = Date.now();
  const request = {
    pairingId: "first",
    deviceName: "desktop",
    code: "123456",
    createdAt: now,
    expiresAt: now + 2000,
  };
  overview.mockResolvedValue({
    ...response("ready"),
    spaceId: "space",
    pendingPairings: [request, { ...request, pairingId: "second", expiresAt: now + 5000 }],
  });
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  const cached = client.getQueryData<PublicShareOverviewResponse>(
    publicShareKeys.overview(database, databaseReplacementState().version)
  );
  expect(cached?.pendingPairings.map(item => item.pairingId)).toEqual(["second"]);
});
