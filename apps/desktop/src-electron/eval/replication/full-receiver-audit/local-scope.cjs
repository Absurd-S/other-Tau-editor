const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const Database = createRequire(path.resolve("apps/desktop/package.json"))("better-sqlite3");
const declarations = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
const { Y } = require(declarations.localScopeDecoder.support);
const request = JSON.parse(fs.readFileSync(0, "utf8"));
const tables = request.tables;
const interesting = new Set(request.targets);
const db = new Database(process.argv[2], { readonly: true, fileMustExist: true });
db.pragma("query_only=ON");
db.exec("BEGIN");
const quote = name => '"' + name.replaceAll('"', '""') + '"';
const cell = value => {
  if (value === null) return { kind: "null" };
  if (typeof value === "bigint") return { kind: "integer", value: String(value) };
  if (typeof value === "string") return { kind: "text", value };
  if (Buffer.isBuffer(value)) return { kind: "blob", value: value.toString("hex") };
  assert.equal(typeof value, "number");
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleBE(value);
  return { kind: "real", value: bytes.toString("hex") };
};
const address = (table, row) => [table, tables[table].primaryKey.map(name => cell(row[name]))];
const edges = [];
let decodedFields = 0,
  retainedNodeSlots = 0;
function located(table, where, values, source, required) {
  if (!interesting.has(table)) return;
  for (const row of db
    .prepare(
      `SELECT ${tables[table].primaryKey.map(quote).join(",")} FROM ${quote(table)} WHERE ${where}`
    )
    .safeIntegers(true)
    .iterate(...values))
    edges.push({ source, target: address(table, row), required });
}
function target(table, value, source, required = false) {
  if (value === null || value === undefined || !interesting.has(table)) return;
  const definition = tables[table];
  assert.equal(definition.primaryKey.length, 1);
  const column = definition.primaryKey[0];
  const type = definition.columns.find(item => item.name === column).type.toUpperCase();
  if (type === "INTEGER" && typeof value === "string") {
    assert(/^-?(0|[1-9][0-9]*)$/.test(value));
    value = BigInt(value);
  }
  located(table, `${quote(column)} IS ?`, [value], source, required);
}
function walk(value, path, visit, parent) {
  if (!path.length) return visit(value, parent);
  if (!value || typeof value !== "object") return;
  const [part, ...tail] = path;
  if (part === "*") for (const child of Object.values(value)) walk(child, tail, visit, value);
  else if (Object.hasOwn(value, part)) walk(value[part], tail, visit, value);
}
function jsonReference(value, rule, source) {
  walk(value, rule.path, (value, parent) => {
    if (value === null || value === undefined || rule.emptyValues?.includes(value)) return;
    const table = rule.variants ? rule.variants[parent[rule.discriminator]] : rule.targetTable;
    if (table) target(table, value, source, rule.required !== false);
  });
}
function resource(value, source) {
  if (typeof value === "string" && value.startsWith("tau-resource:"))
    target("resource_blobs", value.slice(13), source, true);
}
function entity(value, source) {
  assert(
    value &&
      typeof value === "object" &&
      typeof value.kind === "string" &&
      typeof value.entityId === "string"
  );
  located(
    "entity_identities",
    "entity_kind=? AND entity_id=?",
    [value.kind, value.entityId],
    source,
    false
  );
}
function resources(value, rules, source) {
  for (const rule of rules ?? [])
    walk(
      value,
      Array.isArray(rule.path) ? rule.path : rule.path.replaceAll("[]", ".*").split("."),
      (value, parent) => {
        resource(value, source);
        if (rule.preview) resource(parent?.[rule.preview], source);
      }
    );
}
function nodePool(doc, root, source) {
  const contracts = doc.getMap("node-tree:contracts");
  for (const node of doc.getMap(root).values()) {
    assert(node instanceof Y.Map);
    const properties = node.get("properties").toJSON();
    const contract = contracts.get(properties.tauContract);
    assert(contract, "retained node contract missing");
    if (contract.domain !== "editor-node") continue;
    const slot = declarations.contentEntityContracts[contract.type];
    if (slot && slot.owner === contract.owner) {
      assert.equal(properties.entityRef?.kind, slot.kind);
      entity(properties.entityRef, source);
      retainedNodeSlots++;
    }
    const metadata = declarations.contentMetadataSlots[contract.type];
    if (metadata && metadata.owner === contract.owner)
      walk(properties, metadata.path, value => {
        if (value?.kind === metadata.kind) entity(value, source);
      });
    resources({ ...properties, ...node.get("fields").toJSON() }, contract.resources, source);
  }
}
function inlineDocument(content, contracts, source) {
  assert(Array.isArray(content) && contracts && typeof contracts === "object");
  const visit = node => {
    if (!Array.isArray(node.children)) {
      assert.equal(typeof node.text, "string");
      return;
    }
    const contract = contracts[node.tauContract];
    assert(contract?.domain === "editor-node" && contract.type === node.type);
    const slot = declarations.contentEntityContracts[contract.type];
    if (slot && slot.owner === contract.owner) {
      assert.equal(node.entityRef?.kind, slot.kind);
      entity(node.entityRef, source);
      retainedNodeSlots++;
    }
    const metadata = declarations.contentMetadataSlots[contract.type];
    if (metadata && metadata.owner === contract.owner)
      walk(node, metadata.path, value => {
        if (value?.kind === metadata.kind) entity(value, source);
      });
    resources(node, contract.resources, source);
    node.children.forEach(visit);
  };
  content.forEach(visit);
}
function pluginReference(kind, value, source) {
  if (value === null || value === "") return;
  if (kind === "entity") return pluginReference(value.kind, value.id, source);
  let address = String(value);
  if (kind === "material") {
    const match = /^(excerpt|pdf-annotation|web-clip):([1-9][0-9]*)$/.exec(address);
    assert(match, "invalid-plugin-material-reference");
    [, kind, address] = match;
  } else if (kind === "todo") {
    const match = /^(todo|document):([1-9][0-9]*):([0-9]+)(:[^@]+)?(@\d{4}-\d{2}-\d{2})?$/.exec(
      address
    );
    assert(
      match && (match[1] === "document") === Boolean(match[4]),
      "invalid-plugin-task-reference"
    );
    kind = match[1] === "document" ? "content" : "todo";
    address = match[2];
  } else if (kind === "event" || kind === "content") {
    const match = /^([1-9][0-9]*):([0-9]+)(@\d{4}-\d{2}-\d{2})?$/.exec(address);
    assert(match && (kind !== "content" || !match[3]), "invalid-plugin-birth-reference");
    address = match[1];
  }
  const table = declarations.pluginReferenceTables[kind];
  assert(table, "unknown-plugin-reference-kind");
  target(table, address, source);
}
function snapshot(name, row, source) {
  const table = tables[name];
  assert(table, "unknown-snapshot-table");
  for (const field of table.fields) {
    if (!field.columns.every(column => Object.hasOwn(row, column))) continue;
    if (field.reference) {
      const rule = field.reference;
      const name = rule.variants ? rule.variants[row[rule.discriminator]] : rule.table;
      if (!name || !interesting.has(name)) continue;
      const values = field.columns.map(column => row[column]);
      if (values.every(value => value === null)) continue;
      located(
        name,
        rule.columns.map(column => `${quote(column)} IS ?`).join(" AND "),
        values,
        source,
        rule.required !== false
      );
    } else if (field.codecReferences?.some(rule => interesting.has(rule.targetTable)))
      decode(field, row, source);
    for (const rule of field.jsonReferences ?? [])
      jsonReference(JSON.parse(row[field.columns[0]]), rule, source);
  }
}
function decode(field, row, source) {
  const values = field.columns.map(name => row[name]);
  if (field.codec === "node-document@3" || field.codec === "whiteboard-document@2") {
    const doc = new Y.Doc({ gc: false });
    try {
      assert(Buffer.isBuffer(values[0]));
      Y.applyUpdate(doc, values[0]);
      assert(!doc.store.pendingStructs && !doc.store.pendingDs);
      if (field.codec === "node-document@3" || doc.share.has("meta"))
        assert.equal(
          doc.getMap("meta").get("version"),
          declarations.documentVersions[field.codec === "node-document@3" ? "node" : "whiteboard"],
          "unsupported local scope document version"
        );
      if (field.codec === "node-document@3") {
        nodePool(doc, "node-tree:nodes", source);
        resource(doc.getMap("meta").get("bannerBg"), source);
      } else
        for (const element of doc.getMap("whiteboard:elements").values()) {
          if (element.has("entity")) entity(element.get("entity"), source);
          const body = element.get("fieldBindings")?.body;
          if (body?.mode === "richtext")
            nodePool(
              doc,
              body.rootId === "content"
                ? "node-tree:nodes"
                : `node-tree:roots:${body.rootId}:nodes`,
              source
            );
        }
    } finally {
      doc.destroy();
    }
  } else if (field.codec === "data-table@2") {
    const [columns, rows] = values.map(value => JSON.parse(value));
    for (const column of columns)
      if (column.type === "relation") target("data_tables", column.config?.targetTableId, source);
    for (const row of rows) {
      if (row.detailContentId) target("contents", row.detailContentId, source, true);
      for (const column of columns) {
        const model = declarations.dataTableModels[column.type];
        assert(model, "unknown table field model");
        const value = { value: row[column.id] };
        for (const path of model.contentRefPaths ?? [])
          jsonReference(value, { path, targetTable: "contents", emptyValues: [0] }, source);
        for (const rule of model.valueReferences ?? []) jsonReference(value, rule, source);
        resources(value, model.resources, source);
      }
    }
  } else if (
    (field.codec === "plugin-entity-meta@1" && values[1] === null) ||
    (field.codec === "plugin-record-value@1" && values[5] === null)
  ) {
    // 无声明材料没有可解释的业务引用；只按共同SQL关系核验。
    return;
  } else if (field.codec === "whiteboard-directory-pages@1") {
    for (const value of JSON.parse(values[0])) target("white_board_contents", value, source, true);
  } else if (field.codec === "resource-aliases@1") {
    for (const entry of Object.values(JSON.parse(values[0]))) resource(entry.reference, source);
  } else if (declarations.codecs[field.codec]?.ownerDefinition) {
    jsonReference(
      { scope: values[0], target: values[1] },
      declarations.codecs[field.codec].ownerDefinition,
      source
    );
  } else if (declarations.codecs[field.codec]?.sqlReferences) {
    for (const group of declarations.codecs[field.codec].sqlReferences) {
      if (values[group.column] === null) continue;
      const value = JSON.parse(values[group.column]);
      if (field.codec === "knowledge-insights@1" && group.column === 0)
        value.dismissed = (value.dismissed ?? []).map(item => {
          if (typeof item !== "string") return item;
          const [kind, under, tail] = item.split("\0");
          return {
            kind,
            under: under || null,
            contents: ["asked", "gap", "thin"].includes(kind) ? [] : tail.split(","),
          };
        });
      for (const rule of group.definitions) jsonReference(value, rule, source);
    }
  } else if (
    [
      "resource-source@1",
      "resource-source@2",
      "resource-appearance@1",
      "learning-source@1",
    ].includes(field.codec)
  ) {
    resource(values[0], source);
    if (values.length === 1 && typeof values[0] === "string" && values[0].startsWith("{")) {
      const meta = JSON.parse(values[0]);
      const column = {
        local: "filePath",
        recording: "resourcePath",
        remote: "url",
        image: "value",
      }[meta.type];
      if (column) resource(meta[column], source);
    }
  } else if (field.codec === "session-record@1") {
    const record = JSON.parse(values[0]);
    if (typeof record.line !== "string") resource(record.line.blob, source);
    for (const ref of Object.values(record.assets)) resource(ref, source);
    for (const ref of [...Object.values(record.links), record.parent])
      target("chat_session_records", ref, source, true);
  } else if (field.codec === "inline-document@1" || field.codec === "flashcard-question@1") {
    for (const [body, contracts] of field.codec === "inline-document@1"
      ? [[0, 1]]
      : [
          [1, 2],
          [3, 4],
        ])
      inlineDocument(
        values[body] === null ? [] : JSON.parse(values[body]),
        JSON.parse(values[contracts]),
        source
      );
  } else if (field.codec === "inline-notes@1") {
    for (const note of JSON.parse(values[0])) inlineDocument(note.note, note.contracts, source);
  } else if (field.codec === "plugin-link-target@1") {
    if (values[1] !== null) pluginReference(values[0], values[1], source);
  } else if (field.codec === "plugin-entity-meta@1" || field.codec === "plugin-record-value@1") {
    const [payload, declaration] = field.codec === "plugin-entity-meta@1" ? [0, 1] : [2, 5];
    const contract = JSON.parse(values[declaration]);
    if (contract.references?.length || contract.resources?.length) {
      const value = JSON.parse(values[payload]);
      for (const rule of contract.references ?? [])
        walk(value, rule.path, value => pluginReference(rule.kind, value, source));
      resources(value, contract.resources, source);
    }
  } else if (field.codec === "plugin-operation-snapshot@1") {
    const name = declarations.pluginReferenceTables[values[0]];
    assert(name, "unknown-operation-target");
    target(name, values[1], source);
    const payload = JSON.parse(values[2]);
    assert.deepEqual(
      Object.keys(payload).filter(
        key => !["row", "links", "restoredRow", "contentCreatedAt"].includes(key)
      ),
      [],
      "unsupported-local-scope-operation-snapshot"
    );
    if (payload.contentCreatedAt !== undefined)
      assert(Number.isSafeInteger(payload.contentCreatedAt));
    if (payload.row) snapshot(name, payload.row, source);
    for (const link of payload.links ?? []) snapshot("plugin_links", link, source);
    if (payload.restoredRow) target(name, payload.restoredRow.id, source);
  } else {
    throw new Error(`unhandled-local-scope-codec:${field.codec}`);
  }
}
try {
  for (const [name, table] of Object.entries(tables)) {
    const fields = table.fields.filter(field =>
      field.codecReferences?.some(rule => interesting.has(rule.targetTable))
    );
    if (!fields.length) continue;
    const columns = [...new Set([...table.primaryKey, ...fields.flatMap(field => field.columns)])];
    const opaque = new Map(
      fields.flatMap(field =>
        field.codec === "plugin-entity-meta@1"
          ? [[field.columns[0], field.columns[1]]]
          : field.codec === "plugin-record-value@1"
            ? [[field.columns[2], field.columns[5]]]
            : []
      )
    );
    const projection = columns
      .map(column =>
        opaque.has(column)
          ? `CASE WHEN ${quote(opaque.get(column))} IS NULL THEN NULL ELSE ${quote(column)} END AS ${quote(column)}`
          : quote(column)
      )
      .join(",");
    for (const row of db
      .prepare(`SELECT ${projection} FROM ${quote(name)}`)
      .safeIntegers(true)
      .iterate())
      for (const field of fields) {
        decode(field, row, address(name, row));
        decodedFields++;
      }
  }
  process.stdout.write(JSON.stringify({ edges, decodedFields, retainedNodeSlots }));
} finally {
  db.close();
}
