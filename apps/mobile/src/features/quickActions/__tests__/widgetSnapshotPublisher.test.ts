import { describe, expect, it } from "vitest";
import { buildWidgetSnapshot } from "../quickActionRouter";
import { createWidgetSnapshotPublisher } from "../widgetSnapshotPublisher";

const context = { database: "notes.db", generation: "first", version: 0 };
function snapshot(count: number) {
  return buildWidgetSnapshot({
    now: new Date(2026, 11, 12),
    themeMode: "light",
    calendarEvents: [],
    todoItems: [],
    todoTotals: { total: count, uncompleted: count, completed: 0 },
    decks: [],
    reviewedToday: 0,
    diaryEntries: [],
  });
}

describe("快照发布顺序", () => {
  it("慢写入期间只保留最新快照，旧回执不会吞掉新数据", async () => {
    let release!: () => void;
    const written: number[] = [];
    const publisher = createWidgetSnapshotPublisher(
      async value => {
        if (value.todos.totalCount === 1)
          await new Promise<void>(resolve => {
            release = resolve;
          });
        written.push(value.todos.totalCount);
      },
      error => {
        throw error;
      }
    );
    const first = publisher.publish(snapshot(1), context);
    void publisher.publish(snapshot(2), context);
    void publisher.publish(snapshot(3), context);
    release();
    await first;
    expect(written).toEqual([1, 3]);
  });

  it("失败不记为成功，同一内容可以重试且切库后仍须重新写入", async () => {
    let failed = true;
    const writes: string[] = [];
    const errors: unknown[] = [];
    const publisher = createWidgetSnapshotPublisher(
      async (_value, source) => {
        if (failed) {
          failed = false;
          throw new Error("disk full");
        }
        writes.push(source.database);
      },
      error => errors.push(error)
    );
    await publisher.publish(snapshot(1), context);
    await publisher.publish(snapshot(1), context);
    await publisher.publish(snapshot(1), context);
    await publisher.publish(snapshot(1), { ...context, database: "other.db" });
    expect(errors).toHaveLength(1);
    expect(writes).toEqual(["notes.db", "other.db"]);
  });

  it("同步去重回执窗口内到达的不同内容不会滞留", async () => {
    const written: number[] = [];
    const publisher = createWidgetSnapshotPublisher(
      async value => {
        written.push(value.todos.totalCount);
      },
      error => {
        throw error;
      }
    );
    await publisher.publish(snapshot(1), context);
    const unchanged = publisher.publish(snapshot(1), context);
    const changed = publisher.publish(snapshot(2), context);
    await Promise.all([unchanged, changed]);
    expect(written).toEqual([1, 2]);
  });
});
