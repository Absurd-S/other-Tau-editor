import { asynchronousDatabaseCommand, singleQueryCommand } from "../database-command";
import {
  legacyClipMarkdownPath,
  prepareReplicaLearningResource,
  prepareLearningMarkdownPath,
} from "../content-runtime/learning-resource-input";
import ContentTable from "./content";
import Database from "better-sqlite3";
import {
  VLResource,
  CreateVLResource,
  UpdateVLResource,
  VLResourceType,
  VLResourceSourceType,
  VLNoteType,
} from "@/types/vibe-learning";
import Operation from "./operation";
import log from "electron-log";
import { canonicalContractJson } from "@tau/db-schema/content-contracts";
import { isOnlineVideoType, onlineVideoRef } from "@/types/online-video";

interface VLResourceRecord {
  id: number;
  project_id: number;
  sort_index: number;
  create_time: number;
  update_time: number;
  name: string;
  original_path: string;
  markdown_path: string | null;
  markdown_resource: string | null;
  source_content_id: number | null;
  thumbnail_resource: string | null;
  resource_type: string;
  file_size: number | null;
  duration: number | null;
  source_type: string | null;
  source_meta_info: string | null;
  transcript_segments: string | null;
}

const RESOURCE_SORT_STEP = 1024;
const RESOURCE_SORT_BASE_OFFSET = 2;
const RESOURCE_LIST_ORDER_SQL = "ORDER BY sort_index ASC, create_time DESC, id DESC";

export default class VibeLearningResourceTable {
  static getListenEvents() {
    return {
      "vl-create-resource": asynchronousDatabaseCommand(
        async (db: Database.Database, input: CreateVLResource) => {
          const prepared = await prepareReplicaLearningResource(db, input);
          return db.transaction(() => this.createResource(db, prepared))();
        }
      ),
      "vl-ensure-online-video-resources": asynchronousDatabaseCommand(
        async (db: Database.Database, inputs: CreateVLResource[]) => {
          if (!Array.isArray(inputs) || !inputs.length || inputs.length > 500)
            throw new Error("请选择有效的视频资料");
          const prepared: CreateVLResource[] = [];
          for (const input of inputs)
            prepared.push(await prepareReplicaLearningResource(db, input));
          return this.ensureOnlineVideoResources(db, prepared);
        }
      ),
      "vl-ensure-note-resource": this.ensureNoteResource.bind(this),
      "vl-update-resource": asynchronousDatabaseCommand(
        async (db: Database.Database, input: UpdateVLResource) => {
          const existing = this.getResourceById(db, input.id);
          if (!existing) return null;
          const prepared = await prepareReplicaLearningResource(db, { ...existing, ...input });
          return db.transaction(() =>
            this.updateResource(db, { ...input, originalPath: prepared.originalPath })
          )();
        }
      ),
      "vl-update-markdown-path": asynchronousDatabaseCommand(
        async (db: Database.Database, id: number, path: string) => {
          const resource = await prepareLearningMarkdownPath(db, id, path);
          return db.transaction(() => this.updateMarkdownPath(db, id, path, resource))();
        }
      ),
      "vl-delete-resource": this.deleteResource.bind(this),
      "vl-get-resource": singleQueryCommand(this.getResourceById.bind(this)),
      "vl-get-resources-by-project": singleQueryCommand(this.getResourcesByProjectId.bind(this)),
      "vl-get-all-resources": singleQueryCommand(this.getAllResources.bind(this)),
      "vl-get-resources-by-ids": singleQueryCommand(this.getResourcesByIds.bind(this)),
      "vl-reorder-resources": this.reorderResources.bind(this),
    };
  }

  static parseResource(record: VLResourceRecord): VLResource {
    const metadata = record.source_meta_info ? JSON.parse(record.source_meta_info) : null;
    const meta =
      metadata && typeof metadata === "object"
        ? {
            ...metadata,
            ...(record.source_content_id ? { contentId: record.source_content_id } : {}),
            ...(record.thumbnail_resource ? { thumbnail: record.thumbnail_resource } : {}),
          }
        : metadata;
    let markdownPath = record.markdown_resource || record.markdown_path || null;
    if (
      !record.markdown_resource &&
      record.resource_type === "md" &&
      record.source_type === "remote"
    ) {
      if (
        record.original_path.startsWith("tau-resource:") &&
        (!markdownPath || markdownPath.startsWith("resources/clip-"))
      )
        markdownPath = record.original_path;
      else markdownPath ??= legacyClipMarkdownPath(record.original_path);
    }
    return {
      id: record.id,
      projectId: record.project_id,
      sortIndex: record.sort_index,
      createTime: record.create_time,
      updateTime: record.update_time,
      name: record.name,
      originalPath: record.original_path,
      markdownPath,
      sourceContentId: record.source_content_id,
      thumbnailResource: record.thumbnail_resource,
      resourceType: record.resource_type as VLResourceType,
      fileSize: record.file_size || null,
      duration: record.duration || null,
      sourceType: (record.source_type as VLResourceSourceType) || null,
      sourceMetaInfo: meta ? JSON.stringify(meta) : null,
      transcriptSegments: record.transcript_segments
        ? JSON.parse(record.transcript_segments)
        : null,
    };
  }

  static normalizeProjectsWithZeroSortIndex(db: Database.Database) {
    const projects = db
      .prepare(
        `
          SELECT DISTINCT project_id
          FROM vibe_learning_resources
          WHERE sort_index = 0
        `
      )
      .all() as Array<{ project_id: number }>;

    for (const project of projects) {
      this.normalizeProjectSortIndexes(db, project.project_id);
    }
  }

  static normalizeProjectSortIndexes(db: Database.Database, projectId: number) {
    const orderedIds = db
      .prepare(
        `
          SELECT id
          FROM vibe_learning_resources
          WHERE project_id = ?
          ORDER BY
            CASE WHEN sort_index = 0 THEN 1 ELSE 0 END ASC,
            sort_index ASC,
            create_time DESC,
            id DESC
        `
      )
      .all(projectId) as Array<{ id: number }>;

    if (orderedIds.length === 0) {
      return;
    }

    const now = Date.now();
    const updateStmt = db.prepare(
      `
        UPDATE vibe_learning_resources
        SET sort_index = ?, update_time = ?
        WHERE id = ?
      `
    );

    orderedIds.forEach(({ id }, index) => {
      updateStmt.run((index + RESOURCE_SORT_BASE_OFFSET) * RESOURCE_SORT_STEP, now, id);
    });
  }

  static getMinSortIndex(db: Database.Database, projectId: number): number | null {
    const row = db
      .prepare(
        `
          SELECT MIN(sort_index) AS min_sort
          FROM vibe_learning_resources
          WHERE project_id = ?
        `
      )
      .get(projectId) as { min_sort: number | null };

    return row?.min_sort ?? null;
  }

  static getCreateSortIndex(db: Database.Database, projectId: number): number {
    const minSortIndex = this.getMinSortIndex(db, projectId);

    if (minSortIndex === null) {
      return RESOURCE_SORT_STEP * RESOURCE_SORT_BASE_OFFSET;
    }

    if (minSortIndex > RESOURCE_SORT_STEP) {
      return minSortIndex - RESOURCE_SORT_STEP;
    }

    this.normalizeProjectSortIndexes(db, projectId);
    return RESOURCE_SORT_STEP;
  }

  static createResource(db: Database.Database, params: CreateVLResource): VLResource {
    const now = Date.now();
    const sortIndex = this.getCreateSortIndex(db, params.projectId);
    const metadata = params.sourceMetaInfo ? JSON.parse(params.sourceMetaInfo) : null;
    const sourceContentId =
      params.sourceType === "note" ? (params.sourceContentId ?? metadata?.contentId) : null;
    const thumbnail = params.thumbnailResource ?? metadata?.thumbnail ?? null;
    if (
      sourceContentId !== null &&
      (!Number.isSafeInteger(sourceContentId) ||
        sourceContentId <= 0 ||
        !db.prepare("SELECT 1 FROM contents WHERE id=?").get(sourceContentId))
    )
      throw new Error("学习来源原正文缺失");
    if (metadata && params.sourceType === "note") delete metadata.contentId;
    if (metadata) delete metadata.thumbnail;
    const stmt = db.prepare(`
      INSERT INTO vibe_learning_resources
      (project_id, sort_index, create_time, update_time, name, original_path, markdown_path, resource_type, file_size, duration, source_type, source_meta_info, source_content_id, thumbnail_resource)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const res = stmt.run(
      params.projectId,
      sortIndex,
      now,
      now,
      params.name,
      params.originalPath,
      null, // markdown_path 初始为空
      params.resourceType,
      params.fileSize || null,
      params.duration || null,
      params.sourceType || null,
      metadata ? JSON.stringify(metadata) : null,
      sourceContentId,
      thumbnail
    );

    const resourceId = Number(res.lastInsertRowid);
    if (sourceContentId !== null) ContentTable.retain(db, sourceContentId);
    Operation.insertOperation(db, "vibe-learning-resource", "insert", resourceId, now);

    log.info(
      `[VibeLearningResource] Created resource: ${resourceId} for project ${params.projectId}, sourceType: ${params.sourceType || "local"}`
    );

    const resource = this.getResourceById(db, resourceId);
    if (!resource) {
      throw new Error(`Failed to retrieve created resource: ${resourceId}`);
    }
    return resource;
  }

  static ensureOnlineVideoResources(
    db: Database.Database,
    inputs: CreateVLResource[]
  ): VLResource[] {
    if (!Array.isArray(inputs) || !inputs.length || inputs.length > 500)
      throw new Error("请选择有效的视频资料");
    const projectId = inputs[0].projectId;
    const identity = (sourceType: unknown, sourceMetaInfo: string | null | undefined) => {
      if (!isOnlineVideoType(sourceType) || !sourceMetaInfo) throw new Error("在线视频来源无效");
      const meta = JSON.parse(sourceMetaInfo);
      if (!meta || typeof meta !== "object" || Array.isArray(meta) || meta.type !== sourceType)
        throw new Error("在线视频引用无效");
      return canonicalContractJson([sourceType, onlineVideoRef(meta)]);
    };
    return db.transaction(() => {
      const existing = new Map<string, VLResource>();
      for (const resource of this.getResourcesByProjectId(db, projectId)) {
        if (resource.resourceType !== "video" || !isOnlineVideoType(resource.sourceType)) continue;
        try {
          existing.set(identity(resource.sourceType, resource.sourceMetaInfo), resource);
        } catch {
          // 损坏的历史引用不参与来源去重。
        }
      }
      const resources = inputs.map(input => {
        if (input.projectId !== projectId || input.resourceType !== "video")
          throw new Error("视频资料的目标项目无效");
        const key = identity(input.sourceType, input.sourceMetaInfo);
        const resource = existing.get(key) ?? this.createResource(db, input);
        existing.set(key, resource);
        return resource;
      });
      this.reorderResources(db, {
        projectId,
        orderedIds: [...new Set(resources.map(item => item.id))],
      });
      return resources;
    })();
  }

  static getNoteResourcesByContentId(db: Database.Database, contentId: number): VLResource[] {
    const stmt = db.prepare(
      `
        SELECT *
        FROM vibe_learning_resources
        WHERE source_type = 'note'
          AND original_path = ?
        ORDER BY create_time DESC
      `
    );
    const records = stmt.all(`note://${contentId}`) as VLResourceRecord[];
    return records.map(record => this.parseResource(record));
  }

  static getNoteResourceByContentId(
    db: Database.Database,
    projectId: number,
    contentId: number
  ): VLResource | null {
    const stmt = db.prepare(
      `
        SELECT *
        FROM vibe_learning_resources
        WHERE project_id = ?
          AND source_type = 'note'
          AND COALESCE(source_content_id,json_extract(source_meta_info,'$.contentId')) = ?
        ORDER BY create_time DESC
        LIMIT 1
      `
    );
    const record = stmt.get(projectId, contentId) as VLResourceRecord | undefined;

    if (!record) {
      return null;
    }

    return this.parseResource(record);
  }

  static ensureNoteResource(
    db: Database.Database,
    params: {
      projectId: number;
      contentId: number;
      title: string;
      noteType: VLNoteType | string;
      originalId: number;
    }
  ): { resource: VLResource; created: boolean } {
    const existing = this.getNoteResourceByContentId(db, params.projectId, params.contentId);
    if (existing) {
      return {
        resource: existing,
        created: false,
      };
    }

    const safeTitle = params.title.trim() || "未命名笔记";
    const resource = this.createResource(db, {
      projectId: params.projectId,
      name: `${safeTitle}.md`,
      originalPath: `note://${params.contentId}`,
      resourceType: "md",
      sourceType: "note",
      sourceMetaInfo: JSON.stringify({
        contentId: params.contentId,
        type: params.noteType,
        title: safeTitle,
        originalId: params.originalId,
      }),
    });

    return {
      resource,
      created: true,
    };
  }

  static updateResource(
    db: Database.Database,
    params: UpdateVLResource,
    markdownResource?: string | null,
    markdownImages?: string | null
  ): VLResource | null {
    const existing = this.getResourceById(db, params.id);
    if (!existing) {
      return null;
    }

    const now = Date.now();
    const stmt = db.prepare(`
      UPDATE vibe_learning_resources SET
        update_time = ?,
        name = ?,
        original_path = ?,
        markdown_path = CASE WHEN ? THEN ? ELSE markdown_path END,
        markdown_resource = CASE WHEN ? THEN ? ELSE markdown_resource END,
        markdown_images = CASE WHEN ? THEN ? ELSE markdown_images END,
        file_size = ?,
        duration = ?,
        source_meta_info = ?
      WHERE id = ?
    `);

    stmt.run(
      now,
      params.name ?? existing.name,
      params.originalPath ?? existing.originalPath,
      Number(params.markdownPath !== undefined),
      params.markdownPath ?? null,
      Number(markdownResource !== undefined),
      markdownResource ?? null,
      Number(markdownImages !== undefined),
      markdownImages ?? null,
      params.fileSize ?? existing.fileSize,
      params.duration ?? existing.duration,
      params.sourceMetaInfo !== undefined ? params.sourceMetaInfo : existing.sourceMetaInfo,
      params.id
    );

    Operation.insertOperation(db, "vibe-learning-resource", "update", params.id, now);

    return this.getResourceById(db, params.id);
  }

  static updateMarkdownPath(
    db: Database.Database,
    id: number,
    markdownPath: string,
    markdownResource?: string | null
  ): boolean {
    // 同一受管资源只需修正本机缓存路径。未托管的同名文件可能已经改写。
    if (
      markdownResource &&
      db
        .prepare("SELECT 1 FROM vibe_learning_resources WHERE id=? AND markdown_resource=?")
        .get(id, markdownResource)
    ) {
      db.prepare(
        "UPDATE vibe_learning_resources SET markdown_path=? WHERE id=? AND markdown_path IS NOT ?"
      ).run(markdownPath, id, markdownPath);
      return true;
    }
    const now = Date.now();
    const stmt = db.prepare(`
      UPDATE vibe_learning_resources SET
        update_time = ?,
        markdown_path = ?,
        markdown_resource = COALESCE(?,markdown_resource)
      WHERE id = ?
    `);

    const res = stmt.run(now, markdownPath, markdownResource ?? null, id);

    if (res.changes > 0) {
      Operation.insertOperation(db, "vibe-learning-resource", "update", id, now);
      log.info(`[VibeLearningResource] Updated markdown path for resource: ${id}`);
      return true;
    }

    return false;
  }

  static updateTranscriptSegments(
    db: Database.Database,
    id: number,
    segments: Array<{ text: string; start: number; end: number }>
  ): boolean {
    const now = Date.now();
    const stmt = db.prepare(`
      UPDATE vibe_learning_resources SET
        update_time = ?,
        transcript_segments = ?
      WHERE id = ?
    `);

    const res = stmt.run(now, JSON.stringify(segments), id);

    if (res.changes > 0) {
      log.info(
        `[VibeLearningResource] Updated transcript segments for resource: ${id}, count=${segments.length}`
      );
      return true;
    }

    return false;
  }

  static deleteResource(db: Database.Database, id: number): boolean {
    const existing = this.getResourceById(db, id);
    const stmt = db.prepare("DELETE FROM vibe_learning_resources WHERE id = ?");
    const res = stmt.run(id);

    if (res.changes > 0) {
      if (existing?.sourceContentId) ContentTable.deleteContent(db, existing.sourceContentId);
      Operation.insertOperation(db, "vibe-learning-resource", "delete", id, Date.now());
      log.info(`[VibeLearningResource] Deleted resource: ${id}`);
      return true;
    }

    return false;
  }

  static deleteResourcesByProjectId(db: Database.Database, projectId: number): number {
    const resources = this.getResourcesByProjectId(db, projectId);
    let deletedCount = 0;

    for (const resource of resources) {
      if (this.deleteResource(db, resource.id)) {
        deletedCount++;
      }
    }

    log.info(`[VibeLearningResource] Deleted ${deletedCount} resources for project ${projectId}`);
    return deletedCount;
  }

  static getResourceById(db: Database.Database, id: number): VLResource | null {
    const stmt = db.prepare("SELECT * FROM vibe_learning_resources WHERE id = ?");
    const record = stmt.get(id) as VLResourceRecord | undefined;

    if (!record) {
      return null;
    }

    return this.parseResource(record);
  }

  static getResourcesByProjectId(db: Database.Database, projectId: number): VLResource[] {
    const stmt = db.prepare(
      `SELECT * FROM vibe_learning_resources WHERE project_id = ? ${RESOURCE_LIST_ORDER_SQL}`
    );
    const records = stmt.all(projectId) as VLResourceRecord[];

    return records.map(record => this.parseResource(record));
  }

  static recoveryFileOwners(db: Database.Database, blobId: string): number[] | undefined {
    if (!/^[a-f0-9]{64}$/.test(blobId)) return;
    const ref = `tau-resource:${blobId}`;
    // 只给地址完整的小批次签发范围，超限交给分页恢复。
    const ids = db
      .prepare(`
      SELECT id FROM vibe_learning_resources WHERE original_path GLOB 'tau-resource:*' AND original_path=?
      UNION ALL SELECT id FROM vibe_learning_resources WHERE markdown_resource GLOB 'tau-resource:*' AND markdown_resource=?
      UNION ALL SELECT id FROM vibe_learning_resources WHERE markdown_path GLOB 'tau-resource:*' AND markdown_path=?
      LIMIT 129`)
      .pluck()
      .all(ref, ref, ref) as number[];
    if (ids.every(id => Number.isSafeInteger(id) && id > 0) && ids.length <= 128)
      return [...new Set(ids)];
  }

  // 分页间释放游标，避免索引恢复期间持有主库读快照或解析无关的字幕。
  static *recoveryResources(db: Database.Database, ids?: ReadonlySet<number>) {
    const columns = `id,project_id,sort_index,create_time,update_time,name,original_path,markdown_path,
      markdown_resource,source_content_id,thumbnail_resource,resource_type,file_size,duration,
      source_type,source_meta_info,NULL AS transcript_segments`;
    const read = db.prepare(`SELECT ${columns} FROM vibe_learning_resources WHERE
      ${ids ? "id IN (SELECT value FROM json_each(?))" : "id>?"} ORDER BY id LIMIT 32`);
    const keys = ids && [...ids];
    let after = 0;
    for (let offset = 0; ; offset += 32) {
      const page = read.all(
        keys ? JSON.stringify(keys.slice(offset, offset + 32)) : after
      ) as VLResourceRecord[];
      for (const row of page) {
        after = row.id;
        yield this.parseResource(row);
      }
      if (keys ? offset + 32 >= keys.length : page.length < 32) return;
    }
  }

  static getAllResources(db: Database.Database): VLResource[] {
    const stmt = db.prepare(
      `SELECT * FROM vibe_learning_resources ORDER BY project_id ASC, sort_index ASC, create_time DESC, id DESC`
    );
    const records = stmt.all() as VLResourceRecord[];

    return records.map(record => this.parseResource(record));
  }

  static getResourcesByIds(db: Database.Database, ids: number[]): VLResource[] {
    if (ids.length === 0) {
      return [];
    }

    const placeholders = ids.map(() => "?").join(",");
    const stmt = db.prepare(
      `SELECT * FROM vibe_learning_resources WHERE id IN (${placeholders}) ${RESOURCE_LIST_ORDER_SQL}`
    );
    const records = stmt.all(...ids) as VLResourceRecord[];

    return records.map(record => this.parseResource(record));
  }

  static reorderResources(
    db: Database.Database,
    params: { projectId: number; orderedIds: number[] }
  ): number {
    const currentIds = this.getResourcesByProjectId(db, params.projectId).map(
      resource => resource.id
    );

    if (currentIds.length === 0) {
      return 0;
    }

    const currentIdSet = new Set(currentIds);
    const orderedIds = params.orderedIds.filter(
      (id, index, array) => currentIdSet.has(id) && array.indexOf(id) === index
    );
    const remainingIds = currentIds.filter(id => !orderedIds.includes(id));
    const nextIds = [...orderedIds, ...remainingIds];
    const now = Date.now();
    const updateStmt = db.prepare(
      `
        UPDATE vibe_learning_resources
        SET sort_index = ?, update_time = ?
        WHERE id = ? AND project_id = ?
      `
    );

    nextIds.forEach((id, index) => {
      updateStmt.run(
        (index + RESOURCE_SORT_BASE_OFFSET) * RESOURCE_SORT_STEP,
        now,
        id,
        params.projectId
      );
      Operation.insertOperation(db, "vibe-learning-resource", "update", id, now);
    });

    return nextIds.length;
  }

  static getPendingResources(db: Database.Database, projectId?: number): VLResource[] {
    if (projectId !== undefined) {
      const stmt = db.prepare(
        "SELECT * FROM vibe_learning_resources WHERE markdown_path IS NULL AND markdown_resource IS NULL AND project_id = ? ORDER BY create_time ASC"
      );
      const records = stmt.all(projectId) as VLResourceRecord[];
      return records.map(record => this.parseResource(record));
    }

    const stmt = db.prepare(
      "SELECT * FROM vibe_learning_resources WHERE markdown_path IS NULL AND markdown_resource IS NULL ORDER BY create_time ASC"
    );
    const records = stmt.all() as VLResourceRecord[];
    return records.map(record => this.parseResource(record));
  }
}
