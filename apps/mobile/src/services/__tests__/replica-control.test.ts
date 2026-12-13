import { it, expect, vi } from "vitest";
import { ReplicaRegistrations } from "@tau/database-replication/registration";
import { setMobileReplicaControl } from "../replica-control";
import { setActiveDatabase } from "../database-runtime";

it("批注正文异常能定位到笔记和子节点，日志不包含正文", async () => {
  setActiveDatabase("library");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const metadata = JSON.stringify({
      notes: [
        { id: "one", note: [] },
        {
          id: "two",
          note: [{ type: "paragraph", children: [{ text: "private-sample" }, { children: [] }] }],
        },
      ],
    });
    await expect(
      setMobileReplicaControl({
        context: { database: "library", generation: "generation", version: 0 },
        check: () => {},
        registrations: new ReplicaRegistrations({
          read: async () => undefined,
          compare: async () => false,
        }),
        request: { enabled: true, activationId: "activation", providerId: "local" },
        policies: () => ({ ebook_annotations: {} }),
        transport: async <T>(command: string) => {
          if (command === "replica_registration_observe")
            return { generation: "generation", sourceId: "source", catalog: [] } as T;
          if (command === "replica_file_sources")
            return { source: "source", rows: [{ id: "9007199254740993", metadata }] } as T;
          throw new Error(command);
        },
      })
    ).rejects.toMatchObject({ nodePath: [0, 1] });
    expect(log.mock.calls.map(([, details]) => details)).toContainEqual(
      expect.objectContaining({
        table: "ebook_annotations",
        rowId: "9007199254740993",
        field: "notes",
        noteIndex: 1,
        nodePath: [0, 1],
        reason: "invalid-type",
      })
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-sample");
  } finally {
    log.mockRestore();
    setActiveDatabase("");
  }
});
