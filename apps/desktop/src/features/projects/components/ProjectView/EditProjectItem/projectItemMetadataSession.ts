import type { ProjectItem, ProjectItemMetadataPatch } from "@/types/project";

const sameTags = (left?: string[], right?: string[]) =>
  JSON.stringify(left ?? []) === JSON.stringify(right ?? []);
const version = (item: ProjectItem) => item.metadataUpdateTime ?? item.updateTime;
function merge(current: ProjectItem, base: ProjectItem | null, incoming: ProjectItem): ProjectItem {
  return {
    ...incoming,
    ...(current.contentId === incoming.contentId
      ? {
          content: current.content,
          count: current.count,
          contentUpdateTime: current.contentUpdateTime,
          updateTime: Math.max(current.updateTime, incoming.updateTime),
        }
      : {}),
    tags: base && !sameTags(current.tags, base.tags) ? current.tags : incoming.tags,
  };
}

export class ProjectItemMetadataSession {
  current: ProjectItem | null = null;
  baseline: ProjectItem | null = null;
  revision = 0;
  private saving: Promise<ProjectItem | undefined> | null = null;
  private listeners = new Set<(item: ProjectItem | null) => void>();

  constructor(
    readonly id: number,
    private persist: (patch: ProjectItemMetadataPatch) => Promise<ProjectItem | null>
  ) {}

  subscribe(listener: (item: ProjectItem | null) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setDraft(value: ProjectItem | null | ((current: ProjectItem | null) => ProjectItem | null)) {
    const next = typeof value === "function" ? value(this.current) : value;
    if (next && next.id !== this.id) return;
    this.current = next;
    for (const listener of this.listeners) listener(next);
  }

  receive(incoming: ProjectItem) {
    if (incoming.id !== this.id || (this.baseline && version(incoming) < version(this.baseline)))
      return;
    const base = this.baseline;
    this.baseline = incoming;
    this.revision++;
    this.setDraft(this.current ? merge(this.current, base, incoming) : incoming);
  }

  async save(): Promise<ProjectItem | undefined> {
    if (this.saving) {
      await this.saving;
      return this.save();
    }
    const submitted = this.current;
    if (!submitted || !this.baseline) return;
    if (sameTags(submitted.tags, this.baseline.tags)) return;
    const revision = this.revision;
    const promise = (async () => {
      const saved = await this.persist({ id: this.id, tags: submitted.tags ?? [] });
      if (!saved) return;
      const acknowledged =
        this.revision !== revision && this.baseline && version(this.baseline) > version(saved)
          ? this.baseline
          : saved;
      this.baseline = acknowledged;
      this.revision++;
      this.setDraft(this.current ? merge(this.current, submitted, acknowledged) : acknowledged);
      return acknowledged === saved ? saved : undefined;
    })();
    this.saving = promise;
    try {
      return await promise;
    } finally {
      if (this.saving === promise) this.saving = null;
    }
  }
}
