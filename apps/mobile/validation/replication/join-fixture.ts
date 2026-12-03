import type { TablePolicy } from "@tau/db-schema/replication";
import type { CapturedSourceConfiguration } from "@tau/database-replication/captured-source";

export interface MobileJoinFixture {
  readonly policies: Record<string, TablePolicy>;
  readonly configurations: Record<string, CapturedSourceConfiguration>;
  readonly relayToken: string;
  readonly pairing: string;
}
export interface MobileJoinResult {
  readonly cases: Record<string, unknown>;
  readonly constructionOnly: true;
  readonly fullObjectiveComplete: false;
}

declare global {
  interface Window {
    runMobileJoinBrowser: (fixture: MobileJoinFixture) => Promise<MobileJoinResult>;
  }
}
