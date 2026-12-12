import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { TodoGroup } from "@/types";
import type { DocTaskItem, DocTaskSource } from "@/types/doc-tasks";
import { AgendaPanel, type AgendaMode } from "../components/AgendaPanel";

vi.mock("@/services/open-content", () => ({ openEntity: vi.fn() }));

it("切换分段方式后，未分组和已分组的文档待办仍可打开与勾选", async () => {
  const now = new Date(2026, 11, 12, 12).getTime();
  const group: TodoGroup = {
    id: 1,
    title: "工作",
    sortIndex: 0,
    isArchived: false,
    isSystem: false,
    systemType: null,
    createTime: now,
    updateTime: now,
  };
  const ungrouped: DocTaskItem = {
    contentId: 10,
    taskId: "ungrouped",
    title: "整理文档",
    checked: false,
    depth: 0,
    parentTaskId: null,
    sortIndex: 0,
    groupId: null,
    dateHint: null,
    dueAt: null,
  };
  const grouped: DocTaskItem = { ...ungrouped, taskId: "grouped", groupId: group.id };
  const source: DocTaskSource = {
    contentId: 10,
    ref: { kind: "project-item", id: 20 },
    title: "项目文档",
    meta: "项目",
    updateTime: now,
    openCount: 2,
    doneCount: 0,
  };
  const opened: string[] = [];
  const toggled: string[] = [];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    for (const mode of ["date", "group", "priority"] satisfies AgendaMode[]) {
      await act(async () =>
        root.render(
          <AgendaPanel
            entries={[]}
            snapshot={{ groups: [group], archivedGroups: [], entries: [], byId: new Map() }}
            groups={[group]}
            mode={mode}
            now={now}
            showGroup
            selectedId={null}
            onOpen={() => undefined}
            onToggle={() => undefined}
            renderMenu={() => null}
            docTasks={{
              items: [ungrouped, grouped],
              sources: new Map([[source.contentId, source]]),
              selected: null,
              onOpen: task => opened.push(task.taskId),
              onToggle: task => toggled.push(task.taskId),
            }}
          />
        )
      );
      opened.length = 0;
      toggled.length = 0;
      for (const task of [ungrouped, grouped]) {
        const rows = host.querySelectorAll<HTMLElement>(`[data-doc-task="${task.taskId}"]`);
        expect(rows, `${mode} 应保留每条文档待办且不重复`).toHaveLength(1);
        const row = rows[0];
        if (mode === "group")
          expect(row.closest("section")?.dataset.groupId).toBe(
            task.groupId == null ? undefined : String(task.groupId)
          );
        await act(async () => {
          row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          row.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
        });
      }
      expect(opened).toEqual([ungrouped.taskId, grouped.taskId]);
      expect(toggled).toEqual([ungrouped.taskId, grouped.taskId]);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
