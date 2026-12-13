import type { TablePolicy } from "./profile";

export const REPLICA_METADATA = [
  "replica_state",
  "replica_identity",
  "replica_events",
  "replica_inbox",
  "replica_outbox",
  "replica_applications",
  "replica_rows",
  "replica_row_origins",
  "replica_reference_basis",
  "replica_publications",
  "replica_publication_members",
  "replica_publication_pending",
  "replica_publication_links",
  "replica_publication_disputes",
  "replica_install_context",
  "replica_capture_state",
  "replica_capture_batches",
  "replica_capture_parts",
  "replica_schema_versions",
  "replica_unknown_state",
  "replica_reference_index",
  "replica_reference_index_state",
  "replica_reference_targets",
  "replica_peer_records",
  "replica_peer_counter",
  "replica_resource_cache",
  "replica_rollup_state",
  "replica_rollup_frames",
  "replica_resource_gc_fences",
  "replica_resource_gc_releases",
  "replica_field_objects",
  "replica_payload_chunks",
] as const;

export const replicaMetadataPolicies: Readonly<Record<string, TablePolicy>> = Object.fromEntries(
  REPLICA_METADATA.map(table => [table, { scope: "local" as const }])
);
