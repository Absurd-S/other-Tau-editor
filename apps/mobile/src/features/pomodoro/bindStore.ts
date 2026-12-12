// 番茄主页未启动前的暂存专注对象（随当前库隔离，切库自动失效）。

import { create } from "zustand";
import type { PomodoroBindTarget } from "../../types";
import {
  assertContentWriteContext,
  captureContentWriteContext,
  type ContentWriteContext,
} from "../../services/content-write-context";

export interface StagedPomodoroTarget {
  target: PomodoroBindTarget;
  title: string;
  context: ContentWriteContext;
}

interface PomodoroBindState {
  database: string;
  staged: StagedPomodoroTarget | null;
  setStaged: (
    database: string,
    next: Omit<StagedPomodoroTarget, "context"> | null
  ) => Promise<void>;
  clearStaged: () => void;
}

let selectionRevision = 0;

export const usePomodoroBindStore = create<PomodoroBindState>(set => ({
  database: "",
  staged: null,
  setStaged: async (database, next) => {
    const revision = ++selectionRevision;
    if (!next) {
      set({ database, staged: null });
      return;
    }
    const context = await captureContentWriteContext(database);
    if (revision !== selectionRevision) return;
    assertContentWriteContext(context);
    set({ database, staged: { ...next, context } });
  },
  clearStaged: () => {
    selectionRevision += 1;
    set({ staged: null });
  },
}));
