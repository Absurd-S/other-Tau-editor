// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import schema from "@tau/db-schema/schema/main.sql?raw";
import { mainReplicaBootstrapPreparation } from "@tau/database-replication/main/preparation";
import { prepareLegacyFlashcardSchedules } from "@tau/database-replication/main/flashcard-projection";
import { ReplicaStore } from "@tau/database-replication/store";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import FlashcardTable from "../../main/modules/tables/flashcard";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import {
  flashcardPolicies,
  flashcardProjection,
  prepareFlashcardQuestion as question,
} from "./flashcard-fixture";
import type { ReplicaCheckpoint } from "@tau/db-schema/replication";

const owned: ReplicaStore[] = [];
afterEach(() => {
  for (const store of owned.splice(0)) store.close();
  vi.useRealTimers();
});
const state = (store: ReplicaStore) =>
  store.driver.db
    .prepare(
      "SELECT due_time,last_review_time,review_count,memory_stability,memory_difficulty,status,suspended FROM flashcards ORDER BY id"
    )
    .all();
async function open(actor: string, checkpoint?: ReplicaCheckpoint, seed?: string) {
  const driver = new ReplicaDriver();
  driver.db.exec(schema);
  if (seed) driver.db.exec(seed);
  const store = await ReplicaStore.open(
    driver,
    { source: "library", epoch: "flashcards", actor },
    flashcardPolicies(driver.db),
    checkpoint,
    undefined,
    desktopReplicaCodecs,
    { projector: flashcardProjection }
  );
  owned.push(store);
  return store;
}
async function exchange(left: ReplicaStore, right: ReplicaStore) {
  for (const [target, source] of [
    [left, right],
    [right, left],
  ]) {
    for (const frame of [...source.frames()].reverse()) {
      await target.receive(frame);
      await target.receive(frame);
    }
    target.reconcile();
  }
}
const current = (store: ReplicaStore) => {
  const managed = managedReplicaDatabase(store);
  const card = store.driver.db
    .prepare("SELECT id,deck_id FROM flashcards LIMIT 1")
    .safeIntegers(false)
    .get() as { id: number; deck_id: number };
  return { managed, card };
};

it("两端离线复习全部计入排期和统计，暂停与另一端评分并发后保持暂停且重放顺序不影响结果", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1700000000000);
  const left = await open("a"),
    right = await open("b", left.checkpoint()),
    full = await open("full", left.checkpoint());
  const db = managedReplicaDatabase(left);
  const material = await question("question");
  db.transaction(() => {
    const deck = FlashcardTable.createDeck(db, { name: "deck" });
    FlashcardTable.createFlashcard(db, {
      deckId: deck.id,
      type: "qa",
      ...material,
      data: { answer: "answer" },
    });
  })();
  await exchange(left, right);
  for (let round = 0; round < 3; round++) {
    vi.setSystemTime(1700000000000 + round * 86400000);
    for (const [store, rating] of [
      [left, "normal"],
      [right, "easy"],
    ] as const) {
      const { managed, card } = current(store);
      managed.transaction(() =>
        FlashcardTable.submitReview(managed, {
          cardId: card.id,
          deckId: card.deck_id,
          rating,
          notes: `${store.configuration.actor}-${round}`,
        })
      )();
    }
    if (round === 2) {
      const { managed, card } = current(left);
      managed.transaction(() =>
        FlashcardTable.updateFlashcard(managed, { id: card.id, status: "suspended" })
      )();
    }
    await exchange(left, right);
    for (const store of [left, right])
      expect(store.driver.db.prepare("SELECT review_count FROM flashcards").pluck().get()).toBe(
        BigInt((round + 1) * 2)
      );
  }
  expect(state(left)).toEqual(state(right));
  expect(state(left)[0]).toMatchObject({ status: "suspended", suspended: 1n, review_count: 6n });
  const { managed, card } = current(left);
  managed.transaction(() =>
    FlashcardTable.updateFlashcard(managed, { id: card.id, status: "review" })
  )();
  await exchange(left, right);
  for (const frame of [...left.frames()].reverse()) await full.receive(frame);
  full.reconcile();
  expect(state(full)).toEqual(state(left));
  expect(state(right)).toEqual(state(left));
  expect(
    left.driver.db.prepare("SELECT notes FROM flashcard_reviews ORDER BY notes").pluck().all()
  ).toEqual(["a-0", "a-1", "a-2", "b-0", "b-1", "b-2"]);
  expect(state(left)[0]).toMatchObject({ status: "review", suspended: 0n });
  expect(
    right
      .diagnosticSummary()
      .recent.some(
        event =>
          event.phase === "plan" && (event.fsrs ?? 0) >= 6 && event.tables?.includes("flashcards")
      )
  ).toBe(true);
});
it("撤销只移除本人最近一次评分，另一端评分到达后旧撤销凭据不能覆盖合并排期", async () => {
  const left = await open("a"),
    right = await open("b", left.checkpoint());
  const db = managedReplicaDatabase(left);
  const material = await question("question");
  db.transaction(() => {
    const deck = FlashcardTable.createDeck(db, { name: "deck" });
    FlashcardTable.createFlashcard(db, {
      deckId: deck.id,
      type: "qa",
      ...material,
      data: { answer: "a" },
    });
  })();
  await exchange(left, right);
  const before = state(left),
    l = current(left),
    r = current(right);
  const first = l.managed.transaction(() =>
    FlashcardTable.submitReview(l.managed, {
      cardId: l.card.id,
      deckId: l.card.deck_id,
      rating: "normal",
    })
  )();
  if (!first) throw new Error("review absent");
  const legacyReceipt = { ...first.undo };
  delete legacyReceipt.scheduleToken;
  expect(() =>
    l.managed.transaction(() => FlashcardTable.undoReview(l.managed, legacyReceipt))()
  ).toThrow("评分记录已变化");
  l.managed.transaction(() => FlashcardTable.undoReview(l.managed, first.undo))();
  expect(state(left)).toEqual(before);
  const second = l.managed.transaction(() =>
    FlashcardTable.submitReview(l.managed, {
      cardId: l.card.id,
      deckId: l.card.deck_id,
      rating: "normal",
    })
  )();
  if (!second) throw new Error("review absent");
  r.managed.transaction(() =>
    FlashcardTable.submitReview(r.managed, {
      cardId: r.card.id,
      deckId: r.card.deck_id,
      rating: "hard",
    })
  )();
  await exchange(left, right);
  const merged = state(left);
  expect(() =>
    l.managed.transaction(() => FlashcardTable.undoReview(l.managed, second.undo))()
  ).toThrow("评分记录已变化");
  expect(state(left)).toEqual(merged);
  expect(merged[0]).toMatchObject({ review_count: 2n });
});
it("旧历史只作为保留材料，首次准备保存原排期而新增评分从共同起点推进", async () => {
  const sql =
    "INSERT INTO flashcard_decks(id,name,create_time,update_time)VALUES(1,'old deck',1,1);INSERT INTO flashcards(id,deck_id,type,prompt,detail,data,due_time,last_review_time,review_count,memory_stability,memory_difficulty,status,create_time,update_time)VALUES(7,1,'qa','[]','[]','{}',1700100000000,1700000000000,9,5.25,4.5,'review',1,2);INSERT INTO flashcard_reviews(card_id,deck_id,rating,review_time,interval)VALUES(7,1,'easy',1600000000000,123)";
  const driver = new ReplicaDriver();
  driver.db.exec(schema + sql);
  const preparation = mainReplicaBootstrapPreparation("library", flashcardPolicies(driver.db));
  if (!preparation) throw new Error("闪卡首次准备未装配");
  await preparation.run(driver.db, () => undefined, driver);
  const store = await ReplicaStore.open(
    driver,
    { source: "library", epoch: "flashcards", actor: "a" },
    flashcardPolicies(driver.db),
    undefined,
    undefined,
    desktopReplicaCodecs,
    { projector: flashcardProjection }
  );
  owned.push(store);
  store.reconcile();
  expect(state(store)[0]).toMatchObject({
    review_count: 9n,
    memory_stability: 5.25,
    due_time: 1700100000000n,
  });
  const { managed, card } = current(store);
  managed.transaction(() =>
    FlashcardTable.submitReview(managed, {
      cardId: card.id,
      deckId: card.deck_id,
      rating: "normal",
    })
  )();
  expect(state(store)[0]).toMatchObject({ review_count: 10n });
  expect(
    store.driver.db
      .prepare("SELECT interval FROM flashcard_reviews WHERE schedule_version IS NULL")
      .pluck()
      .get()
  ).toBe(123n);
});

it("旧卡共同起点失败回滚，带版本评分或未知队列不能被重新解释", () => {
  const driver = new ReplicaDriver();
  driver.db.exec(schema);
  driver.db.exec(
    "INSERT INTO flashcard_decks(id,name,create_time,update_time)VALUES(1,'old',1,1);INSERT INTO flashcards(id,deck_id,type,prompt,data,due_time,review_count,status,create_time,update_time)VALUES(7,1,'qa','[]','{}',100,3,'review',1,2);CREATE TRIGGER fail_seed BEFORE UPDATE OF schedule_seed ON flashcards BEGIN SELECT RAISE(ABORT,'seed-failure');END"
  );
  try {
    const before = driver.db.prepare("SELECT * FROM flashcards").all();
    expect(() => prepareLegacyFlashcardSchedules(driver.db, () => undefined)).toThrow(
      "seed-failure"
    );
    expect(driver.db.prepare("SELECT * FROM flashcards").all()).toEqual(before);
    driver.db.exec(
      "DROP TRIGGER fail_seed;INSERT INTO flashcard_reviews(card_id,deck_id,rating,review_time,interval,schedule_version)VALUES(7,1,'normal',10,100,1)"
    );
    expect(() => prepareLegacyFlashcardSchedules(driver.db, () => undefined)).toThrow(
      "有版本评分但缺共同起点"
    );
    expect(driver.db.prepare("SELECT * FROM flashcards").all()).toEqual(before);
    driver.db.exec(
      "DELETE FROM flashcard_reviews;INSERT INTO replica_inbox VALUES('unknown',x'00FF80',NULL,'received',NULL)"
    );
    expect(() => prepareLegacyFlashcardSchedules(driver.db, () => undefined)).toThrow(
      "已有复制材料需显式迁移"
    );
    expect(driver.db.prepare("SELECT hex(payload) FROM replica_inbox").pluck().get()).toBe(
      "00FF80"
    );
    expect(driver.db.prepare("SELECT * FROM flashcards").all()).toEqual(before);
  } finally {
    driver.db.close();
  }
});

it("并发改题型与题面按完整题目快照竞争，不拼出混合答案且坏契约写入完整回滚", async () => {
  const left = await open("a"),
    right = await open("b", left.checkpoint());
  const initial = await question("original"),
    a = await question("left"),
    b = await question("right");
  const db = managedReplicaDatabase(left);
  db.transaction(() => {
    const deck = FlashcardTable.createDeck(db, { name: "snapshot" });
    FlashcardTable.createFlashcard(db, {
      deckId: deck.id,
      type: "qa",
      ...initial,
      data: { answer: "original" },
    });
  })();
  await exchange(left, right);
  const l = current(left),
    r = current(right);
  l.managed.transaction(() =>
    FlashcardTable.updateFlashcard(l.managed, {
      id: l.card.id,
      type: "boolean",
      ...a,
      data: { booleanAnswer: true },
    })
  )();
  r.managed.transaction(() =>
    FlashcardTable.updateFlashcard(r.managed, {
      id: r.card.id,
      type: "qa",
      ...b,
      data: { answer: "right answer" },
    })
  )();
  await exchange(left, right);
  const view = (store: ReplicaStore) => {
    const row = store.driver.db.prepare("SELECT type,prompt,data FROM flashcards").get() as {
      type: string;
      prompt: string;
      data: string;
    };
    return {
      type: row.type,
      text: JSON.parse(row.prompt)[0].children[0].text,
      data: JSON.parse(row.data),
    };
  };
  expect([
    { type: "boolean", text: "left", data: { booleanAnswer: true } },
    { type: "qa", text: "right", data: { answer: "right answer" } },
  ]).toContainEqual(view(left));
  expect(view(right)).toEqual(view(left));
  const before = view(left),
    frames = left.frames();
  expect(() =>
    l.managed.transaction(() =>
      FlashcardTable.updateFlashcard(l.managed, {
        id: l.card.id,
        prompt: [{ type: "paragraph", children: [{ type: "formatted", text: "unprepared" }] }],
        promptContracts: {},
      })
    )()
  ).toThrow("契约");
  expect(view(left)).toEqual(before);
  expect(left.frames()).toEqual(frames);
});
