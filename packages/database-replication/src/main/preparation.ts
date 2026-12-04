import preparationTables from "@tau/db-schema/schema/main/replica-preparation.json";
import { mainReplicaStorageTypes } from "@tau/db-schema/main-replication";
import type { TablePolicy } from "@tau/db-schema/replication";
import type { ReplicaBootstrapAccess } from "../bootstrap";
import { taskRecurrenceBootstrapPreparation } from "./prepare-task-recurrence";
import { prepareLegacyPomodoroCalendars } from "./prepare-pomodoro-calendars";
import { prepareLegacyCalendarRecords } from "./prepare-calendar-records";

export function mainReplicaBootstrapPreparation(
  source: string,
  policies: Readonly<Record<string, TablePolicy>>
): ReplicaBootstrapAccess["preparation"] {
  const types = mainReplicaStorageTypes(policies);
  const recurrence = types.includes("task-recurrence"),
    calendar = types.includes("calendar-records");
  if (!calendar) return recurrence ? taskRecurrenceBootstrapPreparation(source) : undefined;
  return {
    kind: recurrence ? "main" : "calendar-records",
    tables: preparationTables[recurrence ? "main" : "calendar-records"],
    run(database, check) {
      if (recurrence) taskRecurrenceBootstrapPreparation(source).run(database, check);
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
