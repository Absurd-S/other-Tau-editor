import { contentReplicaProjection } from "@tau/database-replication/main/content-projection";
import type { ReplicaProjectorFactory } from "@tau/database-replication/projections";
import { createContentMetrics } from "@tau/db-schema/content-metrics";
import { editorMetricRules } from "@tau/editor/content-metrics";

const metrics = createContentMetrics(editorMetricRules);
export const mobileContentReplicaProjection: ReplicaProjectorFactory = (db, profile, scope) =>
  contentReplicaProjection(db, profile, { count: content => metrics.count(content) }, scope);
