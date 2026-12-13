import { snapshotQueryCommand } from "../database-command";
import Database from "better-sqlite3";
import { SetWebViewPreferencePayload, WebViewPreference } from "@/types";

export default class WebViewPreferenceTable {
  static parse(row: Record<string, unknown>): WebViewPreference {
    return {
      projectItemId: row.project_item_id as number,
      preferredContentId: (row.preferred_content_id as number | null | undefined) ?? null,
    };
  }

  static getListenEvents() {
    return {
      "web-view-preference:get": snapshotQueryCommand(this.getByProjectItemId.bind(this)),
      "web-view-preference:set": this.setPreference.bind(this),
    };
  }

  static getByProjectItemId(
    db: Database.Database,
    projectItemId: number
  ): WebViewPreference | null {
    const row = db
      .prepare(`SELECT * FROM web_view_preference WHERE project_item_id = ?`)
      .get(projectItemId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const preference = this.parse(row);
    if (
      preference.preferredContentId !== null &&
      !db
        .prepare("SELECT 1 FROM web_note WHERE project_item_id=? AND content_id=?")
        .get(projectItemId, preference.preferredContentId)
    )
      return { ...preference, preferredContentId: null };
    return preference;
  }

  static setPreference(
    db: Database.Database,
    payload: SetWebViewPreferencePayload
  ): WebViewPreference {
    if (!db.prepare("SELECT 1 FROM project_item WHERE id=?").get(payload.projectItemId))
      throw new Error("网页条目已删除");
    if (
      payload.preferredContentId !== null &&
      !db
        .prepare("SELECT 1 FROM web_note WHERE project_item_id=? AND content_id=?")
        .get(payload.projectItemId, payload.preferredContentId)
    )
      throw new Error("偏好正文不属于此网页条目");
    const stmt = db.prepare(`
      INSERT INTO web_view_preference (project_item_id, preferred_content_id)
      VALUES (?, ?)
      ON CONFLICT(project_item_id) DO UPDATE SET preferred_content_id = excluded.preferred_content_id
    `);
    stmt.run(payload.projectItemId, payload.preferredContentId);
    const preference = this.getByProjectItemId(db, payload.projectItemId);
    if (!preference) {
      throw new Error("Failed to update web view preference");
    }
    return preference;
  }
}
