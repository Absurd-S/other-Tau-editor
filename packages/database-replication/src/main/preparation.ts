import preparationTables from "@tau/db-schema/schema/main/replica-preparation.json";
import { mainReplicaStorageTypes } from "@tau/db-schema/main-replication";
import type { TablePolicy } from "@tau/db-schema/replication";
import type { ReplicaBootstrapAccess } from "../bootstrap";
import { taskRecurrenceBootstrapPreparation } from "./prepare-task-recurrence";
import { prepareLegacyPomodoroCalendars } from "./prepare-pomodoro-calendars";
import { prepareLegacyFlashcardSchedules } from "./flashcard-projection";
import { prepareLegacyCalendarRecords } from "./prepare-calendar-records";

export function mainReplicaBootstrapPreparation(
  source: string,
  policies: Readonly<Record<string, TablePolicy>>
): ReplicaBootstrapAccess["preparation"] {
  const types = mainReplicaStorageTypes(policies);
  const recurrence = types.includes("task-recurrence"),
    calendar = types.includes("calendar-records"),
    flashcards = types.includes("flashcards");
  if (!calendar && !flashcards)
    return recurrence ? taskRecurrenceBootstrapPreparation(source) : undefined;
  const base: keyof typeof preparationTables | undefined = calendar
    ? recurrence
      ? "main"
      : "calendar-records"
    : recurrence
      ? "task-recurrence"
      : undefined;
  const kinds: (keyof typeof preparationTables)[] = [
    ...(base ? [base] : []),
    ...(flashcards ? ["flashcards" as const] : []),
  ];
  return {
    kind: kinds.join("+"),
    tables: [...new Set(kinds.flatMap(kind => preparationTables[kind]))],
    run(database, check) {
      if (recurrence) taskRecurrenceBootstrapPreparation(source).run(database, check);
      if (flashcards) prepareLegacyFlashcardSchedules(database, check);
      if (!calendar) return;
      let after: bigint | undefined;
      do {
        check();
        const page = prepareLegacyPomodoroCalendars(database, { source, after });
        if (page.unresolved.length)
          throw new Error(
            `REPLICA_LEGACY_MATERIAL: 番茄钟 ${page.unresolved[0]!.session}: ${page.unresolved[0]!.reason}`
          );
        if (!page.hasMore) break;
        after = page.after;
      } while (true);
      after = undefined;
      do {
        check();
        const page = prepareLegacyCalendarRecords(database, { source, after });
        if (page.unresolved.length)
          throw new Error(
            `REPLICA_LEGACY_MATERIAL: 日程 ${page.unresolved[0]!.event}: ${page.unresolved[0]!.reason}`
          );
        if (!page.hasMore) break;
        after = page.after;
      } while (true);
    },
  };
}
