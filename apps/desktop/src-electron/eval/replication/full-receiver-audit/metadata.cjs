const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

// 独立审计只依赖格式契约与只读SQL，不调用复制引擎的存储读取器。
const canonical = value => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  assert(value === null || ["string", "boolean", "number"].includes(typeof value));
  if (typeof value === "number") assert(Number.isFinite(value));
  return JSON.stringify(value);
};
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const quote = value => `"${value.replaceAll('"', '""')}"`;
const refKey = ref => JSON.stringify([ref.table, ref.key, ref.birth]);
const crcTable = Array.from({ length: 256 }, (_, byte) => {
  for (let bit = 0; bit < 8; bit++) byte = byte & 1 ? 0xedb88320 ^ (byte >>> 1) : byte >>> 1;
  return byte >>> 0;
});
function crc(bytes, seed = 0) {
  let value = seed ^ 0xffffffff;
  for (const byte of bytes) value = (value >>> 8) ^ crcTable[(value ^ byte) & 255];
  return (value ^ 0xffffffff) >>> 0;
}
const referenceSeeds = new WeakMap();
function freezeBasis(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeBasis(child);
    Object.freeze(value);
  }
  return value;
}
function referenceSeed(basis) {
  return referenceSeeds.get(basis) ?? crc(Buffer.from(canonical(basis)));
}
class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.position = 0;
  }
  take(size) {
    assert(
      Number.isSafeInteger(size) && size >= 0 && size <= this.bytes.length - this.position,
      "truncated-metadata"
    );
    const value = this.bytes.subarray(this.position, this.position + size);
    this.position += size;
    return value;
  }
  byte() {
    return this.take(1)[0];
  }
  uint() {
    let result = 0,
      factor = 1,
      byte;
    do {
      byte = this.byte();
      result += (byte & 127) * factor;
      factor *= 128;
      assert(Number.isSafeInteger(result), "oversized-metadata-integer");
    } while (byte & 128);
    return result;
  }
  data() {
    return this.take(this.uint());
  }
  text() {
    const value = this.data();
    const text = value.toString("utf8");
    assert(Buffer.from(text).equals(value), "invalid-metadata-text");
    return text;
  }
  end() {
    assert.equal(this.position, this.bytes.length, "trailing-metadata");
  }
  sql() {
    const kind = this.byte();
    if (kind === 0) return { kind: "null" };
    if (kind === 1) {
      const wide = this.byte();
      let number;
      if (wide === 1) number = this.take(8).readBigInt64BE().toString();
      else {
        assert.equal(wide, 0);
        let byte = this.byte(),
          result = byte & 63,
          factor = 64;
        const negative = Boolean(byte & 64);
        while (byte & 128) {
          byte = this.byte();
          result += (byte & 127) * factor;
          factor *= 128;
        }
        assert(Number.isSafeInteger(result));
        number = String(negative ? -result : result);
      }
      return { kind: "integer", value: number };
    }
    if (kind === 2) {
      const value = this.take(8).readDoubleBE();
      assert(Number.isFinite(value));
      return { kind: "real", value };
    }
    if (kind === 3) return { kind: "text", value: this.text() };
    assert.equal(kind, 4);
    return { kind: "blob", value: this.data().toString("hex") };
  }
  reference() {
    return { table: this.text(), key: this.text(), birth: this.text() };
  }
  bool() {
    const value = this.byte();
    assert(value === 0 || value === 1);
    return Boolean(value);
  }
  field() {
    const kind = this.byte();
    if (kind === 1) return { kind: "reference", target: this.reference() };
    assert.equal(kind, 0);
    const value = { kind: "values", values: Array.from({ length: this.uint() }, () => this.sql()) };
    if (this.bool())
      value.references = Array.from({ length: this.uint() }, () => ({
        target: this.reference(),
        required: this.bool(),
      }));
    return value;
  }
}
function uint(value) {
  assert(Number.isSafeInteger(value) && value >= 0);
  const bytes = [];
  do {
    const byte = value % 128;
    value = Math.floor(value / 128);
    bytes.push(byte | (value ? 128 : 0));
  } while (value);
  return Buffer.from(bytes);
}
const data = bytes => Buffer.concat([uint(bytes.length), bytes]);
const text = value => data(Buffer.from(value));
function sql(value) {
  if (value.kind === "null") return Buffer.from([0]);
  if (value.kind === "integer") {
    const integer = BigInt(value.value),
      number = Number(integer);
    if (!Number.isSafeInteger(number)) {
      const bytes = Buffer.alloc(10);
      bytes[0] = 1;
      bytes[1] = 1;
      bytes.writeBigInt64BE(integer, 2);
      return bytes;
    }
    let rest = Math.abs(number);
    const bytes = [1, 0, (rest % 64) | (number < 0 ? 64 : 0)];
    rest = Math.floor(rest / 64);
    if (rest) bytes[2] |= 128;
    while (rest) {
      const byte = rest % 128;
      rest = Math.floor(rest / 128);
      bytes.push(byte | (rest ? 128 : 0));
    }
    return Buffer.from(bytes);
  }
  if (value.kind === "real") {
    const bytes = Buffer.alloc(9);
    bytes[0] = 2;
    bytes.writeDoubleBE(value.value, 1);
    return bytes;
  }
  assert(value.kind === "text" || value.kind === "blob");
  return Buffer.concat([
    Buffer.from([value.kind === "text" ? 3 : 4]),
    data(Buffer.from(value.value, value.kind === "text" ? "utf8" : "hex")),
  ]);
}
function localKey(values) {
  return Buffer.concat([Buffer.from([0xa1, 1]), uint(values.length), ...values.map(sql)]);
}
function localValues(raw) {
  if (typeof raw === "string" || raw[0] !== 0xa1) return JSON.parse(String(raw));
  const reader = new Reader(raw);
  assert.equal(reader.byte(), 0xa1);
  assert.equal(reader.byte(), 1);
  const values = Array.from({ length: reader.uint() }, () => reader.sql());
  reader.end();
  return values;
}
function referenceText(value) {
  if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value))
    return Buffer.concat([Buffer.from([1]), Buffer.from(value.replaceAll("-", ""), "hex")]);
  if (/^(?:[a-f0-9]{2}){16,}$/.test(value))
    return Buffer.concat([Buffer.from([2]), data(Buffer.from(value, "hex"))]);
  if (value.startsWith("["))
    try {
      const parsed = JSON.parse(value);
      if (
        Array.isArray(parsed) &&
        parsed.every(v => v && ["null", "integer", "real", "text", "blob"].includes(v.kind)) &&
        canonical(parsed) === value
      ) {
        const encoded = localKey(parsed);
        if (canonical(localValues(encoded)) === value)
          return Buffer.concat([Buffer.from([3]), data(encoded)]);
      }
    } catch {}
  return Buffer.from(value).toString() === value
    ? Buffer.concat([Buffer.from([0]), text(value)])
    : Buffer.concat([Buffer.from([4]), text(JSON.stringify(value))]);
}
function referenceBytes(ref, basis) {
  const index = basis.tables?.indexOf(ref.table) ?? -1;
  const body = Buffer.concat([
    Buffer.from([0xb1, 2]),
    index < 0 ? referenceText(ref.table) : Buffer.concat([Buffer.from([5]), uint(index)]),
    referenceText(ref.key),
    Buffer.from([ref.birth === basis.sharedBirth ? 0 : 1]),
    ...(ref.birth === basis.sharedBirth ? [] : [referenceText(ref.birth)]),
  ]);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc(body, referenceSeed(basis)));
  return Buffer.concat([body, check]);
}
function reference(raw, basis) {
  assert.equal(raw[0], 0xb1);
  assert.equal(raw[1], 2);
  assert.equal(
    raw.readUInt32BE(raw.length - 4),
    crc(raw.subarray(0, -4), referenceSeed(basis)),
    "reference-crc-mismatch"
  );
  const reader = new Reader(raw.subarray(2, -4));
  const read = () => {
    const mode = reader.byte();
    if (mode === 0) return reader.text();
    if (mode === 1) {
      const hex = reader.take(16).toString("hex");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
    if (mode === 2) return reader.data().toString("hex");
    if (mode === 3) return canonical(localValues(reader.data()));
    if (mode === 4) {
      const raw = reader.text(),
        value = JSON.parse(raw);
      assert.equal(JSON.stringify(value), raw);
      assert.equal(typeof value, "string");
      return value;
    }
    assert.equal(mode, 5);
    const name = basis.tables?.[reader.uint()];
    assert.equal(typeof name, "string");
    return name;
  };
  const table = read(),
    key = read(),
    mode = reader.byte();
  assert(mode === 0 || mode === 1);
  const birth = mode ? read() : basis.sharedBirth;
  reader.end();
  return { table, key, birth };
}
const fromNative = value =>
  value === null
    ? { kind: "null" }
    : typeof value === "bigint"
      ? { kind: "integer", value: String(value) }
      : typeof value === "number"
        ? { kind: "real", value }
        : typeof value === "string"
          ? { kind: "text", value }
          : { kind: "blob", value: Buffer.from(value).toString("hex") };
const toNative = value =>
  value.kind === "null"
    ? null
    : value.kind === "integer"
      ? BigInt(value.value)
      : value.kind === "blob"
        ? Buffer.from(value.value, "hex")
        : value.value;
const immutableJson = new Set([
  "resource-manifest@1",
  "resource-manifest@2",
  "history-resources@1",
  "session-record@1",
]);
function ordered(references) {
  const unique = new Map();
  for (const value of references) {
    const key = refKey(value.target);
    unique.set(key, {
      target: value.target,
      required: value.required || Boolean(unique.get(key)?.required),
    });
  }
  return [...unique].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, value]) => value);
}
function visit(value, path, transform, parent) {
  if (!path.length) return transform(value, parent);
  if (value === null) return value;
  const [head, ...tail] = path;
  if (Array.isArray(value))
    return value.map((item, index) =>
      head === "*" || String(index) === head ? visit(item, tail, transform, value) : item
    );
  assert(value && typeof value === "object", "invalid-reference-path");
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      head === "*" || key === head ? visit(item, tail, transform, value) : item,
    ])
  );
}
class Metadata {
  constructor(db, schema = "main", profiles = new Map()) {
    this.db = db;
    this.schema = schema;
    this.prefix = `${quote(schema)}.`;
    this.statements = new Map();
    this.profiles = profiles;
    this.physicalReads = new Map();
    this.encoding = this.get(`PRAGMA ${quote(schema)}.encoding`).encoding;
    assert(
      ["UTF-8", "UTF-16le", "UTF-16be"].includes(this.encoding),
      "unsupported-sql-text-encoding"
    );
    this.integer =
      this.get("SELECT 1 FROM pragma_table_info('replica_rows',?)WHERE name='id'", schema) !==
      undefined;
    if (this.integer) {
      const raw = this.get(
        `SELECT material FROM ${this.prefix}replica_reference_basis WHERE id='main'`
      ).material;
      const material = JSON.parse(String(raw));
      assert.equal(hash(canonical(material.basis)), material.sha256);
      assert.equal(material.version, 2);
      this.basis = freezeBasis(material.basis);
      referenceSeeds.set(this.basis, crc(Buffer.from(canonical(this.basis))));
    }
    const header = this.get(`SELECT checkpoint FROM ${this.prefix}replica_state WHERE id='main'`);
    this.dictionary = Buffer.from(JSON.parse(String(header.checkpoint)).id);
    for (const row of this.statement(
      `SELECT key,value FROM ${this.prefix}schema_meta WHERE key GLOB 'replica:compiled:*' OR key GLOB 'replica:profile:*' OR key GLOB 'replica:definition:*'`
    ).iterate()) {
      const profile = JSON.parse(row.value),
        expected = row.key.slice(row.key.lastIndexOf(":") + 1);
      if (row.key.startsWith("replica:definition:")) {
        this.profile(expected);
        continue;
      }
      if (profile.hash !== undefined) assert.equal(profile.hash, expected);
      if (profile.fingerprint) {
        assert.equal(hash(canonical(profile.fingerprint)), expected);
        this.profiles.set(expected, { hash: expected, tables: profile.fingerprint.tables });
      }
    }
  }
  statement(sql) {
    let value = this.statements.get(sql);
    if (!value) {
      value = this.db.prepare(sql).safeIntegers(true);
      this.statements.set(sql, value);
    }
    return value;
  }
  get(sql, ...args) {
    return this.statement(sql).get(...args);
  }
  *identities() {
    const rows = this.statement(`SELECT * FROM ${this.prefix}replica_identity`).iterate();
    for (const row of rows) {
      const ref = this.integer
        ? reference(row.row_key, this.basis)
        : { table: row.table_name, key: row.global_key, birth: row.birth };
      assert.equal(ref.table, row.table_name);
      yield { ref, local: row.local_key, id: row.id };
    }
  }
  binding(ref) {
    return this.integer
      ? this.get(
          `SELECT id,local_key FROM ${this.prefix}replica_identity WHERE row_key=?`,
          referenceBytes(ref, this.basis)
        )
      : this.get(
          `SELECT local_key FROM ${this.prefix}replica_identity WHERE table_name=? AND global_key=? AND birth=?`,
          ref.table,
          ref.key,
          ref.birth
        );
  }
  bound(table, values) {
    const found =
      this.get(
        `SELECT * FROM ${this.prefix}replica_identity WHERE table_name=? AND local_key=?`,
        table,
        localKey(values)
      ) ??
      this.get(
        `SELECT * FROM ${this.prefix}replica_identity WHERE table_name=? AND local_key=?`,
        table,
        canonical(values)
      );
    assert(found, "unbound-physical-reference");
    return this.integer
      ? reference(found.row_key, this.basis)
      : { table, key: found.global_key, birth: found.birth };
  }
  row(ref) {
    const binding = this.binding(ref);
    if (!binding) return;
    return this.integer
      ? this.get(
          `SELECT baseline,materialized FROM ${this.prefix}replica_rows WHERE id=?`,
          binding.id
        )
      : this.get(
          `SELECT baseline,materialized FROM ${this.prefix}replica_rows WHERE row_key=?`,
          refKey(ref)
        );
  }
  *rows() {
    const sql = this.integer
      ? `SELECT i.row_key,i.table_name,r.baseline,r.materialized FROM ${this.prefix}replica_identity i JOIN ${this.prefix}replica_rows r ON r.id=i.id WHERE COALESCE(r.materialized,r.baseline)IS NOT NULL`
      : `SELECT row_key,table_name,global_key,birth,baseline,materialized FROM ${this.prefix}replica_rows`;
    for (const row of this.statement(sql).iterate()) {
      const ref = this.integer
        ? reference(row.row_key, this.basis)
        : { table: row.table_name, key: row.global_key, birth: row.birth };
      assert.equal(ref.table, row.table_name);
      yield { ...row, ref };
    }
  }
  profile(hashValue) {
    let profile = this.profiles.get(hashValue);
    if (profile) return profile;
    const definition = this.get(
      `SELECT value FROM ${this.prefix}schema_meta WHERE key=?`,
      `replica:definition:${hashValue}`
    );
    if (definition) {
      assert(process.env.TAU_AUDIT_SUPPORT, "independent-profile-compiler-not-provided");
      profile = JSON.parse(
        execFileSync(process.execPath, [path.join(__dirname, "profile-material.cjs")], {
          input: JSON.stringify({ hash: hashValue, definition: JSON.parse(definition.value) }),
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
        })
      );
    }
    if (!profile)
      for (const kind of ["compiled", "profile"]) {
        const row = this.get(
          `SELECT value FROM ${this.prefix}schema_meta WHERE key=?`,
          `replica:${kind}:${hashValue}`
        );
        if (row) {
          profile = JSON.parse(row.value);
          break;
        }
      }
    if (!profile) {
      const row = this.get(
        `SELECT material FROM ${this.prefix}replica_schema_versions WHERE profile_hash=?`,
        hashValue
      );
      assert(row, "missing-witness-profile");
      profile = JSON.parse(String(row.material));
    }
    if (profile.fingerprint) {
      assert.equal(hash(canonical(profile.fingerprint)), hashValue);
      profile = { hash: hashValue, tables: profile.fingerprint.tables };
    } else {
      assert.equal(hash(canonical(profile)), hashValue, "unverified-witness-profile");
      profile = { hash: hashValue, tables: profile.tables };
    }
    this.profiles.set(hashValue, profile);
    return profile;
  }
  resolve(profile, name, columns, values) {
    const table = profile.tables.find(table => table.name === name);
    assert(table, "missing-reference-table");
    if (canonical(columns) !== canonical(table.primaryKey)) {
      const row = this.statement(
        `SELECT ${table.primaryKey.map(quote).join(",")} FROM ${this.prefix}${quote(name)} WHERE ${columns.map(column => `${quote(column)} IS ?`).join(" AND ")}`
      )
        .raw()
        .get(...values.map(toNative));
      assert(row, "missing-reference-key");
      values = row.map(fromNative);
    }
    values = values.map((value, index) => {
      const type = String(
        table.columns.find(column => column.name === table.primaryKey[index]).type
      ).toUpperCase();
      if (type !== "INTEGER" || value.kind !== "text") return value;
      assert(/^-?(0|[1-9][0-9]*)$/.test(value.value), "noncanonical-integer-reference");
      return { kind: "integer", value: String(BigInt(value.value)) };
    });
    return this.bound(name, values);
  }
  reconstruct(ref, origin) {
    const profile = this.profile(origin.profile_hash),
      table = profile.tables.find(table => table.name === ref.table);
    assert(table?.appendOnly, "witness-requires-immutable-fact");
    assert(
      !this.get(
        `SELECT 1 FROM ${this.prefix}replica_unknown_state WHERE table_name=? AND global_key=? AND birth=? LIMIT 1`,
        ref.table,
        ref.key,
        ref.birth
      ),
      "witness-has-unknown-state"
    );
    const binding = this.binding(ref);
    assert(
      binding?.local_key !== null && binding?.local_key !== undefined,
      "witness-has-no-physical-binding"
    );
    let read = this.physicalReads.get(`${origin.profile_hash}:${ref.table}`);
    if (!read) {
      const columns = table.columns.map(column => quote(column.name));
      read = this.statement(
        `SELECT ${columns.concat(columns.map(column => `CASE WHEN typeof(${column})='text' THEN CAST(${column} AS BLOB)END`)).join(",")} FROM ${this.prefix}${quote(ref.table)} WHERE ${table.primaryKey.map(column => `${quote(column)} IS ?`).join(" AND ")}`
      ).raw();
      this.physicalReads.set(`${origin.profile_hash}:${ref.table}`, read);
    }
    const input = read.get(...localValues(binding.local_key).map(toNative));
    assert(input, "witness-physical-row-missing");
    const row = Object.fromEntries(
      table.columns.map((column, index) => {
        const value = input[index];
        if (typeof value === "string") {
          const bytes = Buffer.from(value, this.encoding === "UTF-8" ? "utf8" : "utf16le");
          if (this.encoding === "UTF-16be") bytes.swap16();
          assert(bytes.equals(input[table.columns.length + index]), "physical-text-not-lossless");
        }
        return [column.name, fromNative(value)];
      })
    );
    const stamp = { actor: origin.actor, clock: origin.clock, sequence: origin.sequence },
      fields = {};
    for (const field of table.fields) {
      let values = field.columns.map(column => row[column]),
        references;
      if (field.reference) {
        const definition = field.reference;
        let name = definition.table;
        if (definition.variants) {
          const kind = row[definition.discriminator]?.value;
          if (Object.hasOwn(definition.variants, kind)) name = definition.variants[kind];
          else {
            assert.equal(definition.unknownVariant, "literal");
            name = null;
          }
        }
        const empty =
          values.every(value => value.kind === "null") ||
          (definition.emptyValues ?? []).some(empty => canonical(empty) === canonical(values));
        if (name && !empty) {
          fields[field.id] = {
            value: {
              kind: "reference",
              target: this.resolve(profile, name, definition.columns, values),
            },
            stamp,
            event: origin.event_id,
          };
          continue;
        }
      }
      if (field.jsonReferences) {
        references = [];
        assert.equal(values.length, 1);
        if (values[0].kind !== "null") {
          assert.equal(values[0].kind, "text");
          let json = JSON.parse(values[0].value);
          for (const definition of field.jsonReferences)
            json = visit(json, definition.path, (value, parent) => {
              if (value === null || (definition.emptyValues ?? []).includes(value)) return value;
              let name = definition.targetTable;
              if (definition.variants) {
                const kind = parent[definition.discriminator];
                assert(Object.hasOwn(definition.variants, kind));
                name = definition.variants[kind];
              }
              if (!name) return value;
              assert(!definition.keyPrefix, "unsupported-witness-json-key-prefix");
              const targetTable = profile.tables.find(table => table.name === name);
              assert.equal(targetTable.primaryKey.length, 1);
              const address =
                typeof value === "number"
                  ? { kind: "integer", value: String(value) }
                  : { kind: "text", value };
              const target = this.resolve(profile, name, targetTable.primaryKey, [address]);
              references.push({ target, required: definition.required !== false });
              return { $tauRef: target, $type: typeof value };
            });
          values = [{ kind: "text", value: canonical(json) }];
        }
      }
      if (field.codec) {
        assert(immutableJson.has(field.codec), `unsupported-physical-witness-codec:${field.codec}`);
        assert.equal(values.length, 1);
        assert(values[0].kind === "text" || values[0].kind === "null");
        if (values[0].kind === "text")
          values = [{ kind: "text", value: canonical(JSON.parse(values[0].value)) }];
      }
      if (field.codecReferences) {
        assert.equal(field.codec, "session-record@1", "unsupported-witness-codec-references");
        const record = JSON.parse(values[0].value);
        references = [
          ...(typeof record.line === "string" ? [] : [record.line.blob]),
          ...Object.values(record.assets),
        ]
          .map(value => {
            assert(value.startsWith("tau-resource:"));
            const target = field.codecReferences.find(
              definition => definition.targetTable === "resource_blobs"
            );
            assert(target);
            return {
              required: target.required,
              target: {
                table: target.targetTable,
                key: canonical([
                  ["id", { kind: "values", values: [{ kind: "text", value: value.slice(13) }] }],
                ]),
                birth: "keyed",
              },
            };
          })
          .concat(
            [...Object.values(record.links), ...(record.parent ? [record.parent] : [])].map(
              value => ({
                required: true,
                target: {
                  table: ref.table,
                  key: canonical([["id", { kind: "values", values: [{ kind: "text", value }] }]]),
                  birth: "keyed",
                },
              })
            )
          );
      }
      fields[field.id] = {
        value: {
          kind: "values",
          values,
          ...(references ? { references: ordered(references) } : {}),
        },
        stamp,
        event: origin.event_id,
      };
    }
    return { ref, deleted: false, lifecycle: stamp, lifecycleEvent: origin.event_id, fields };
  }
  logical(raw, ref) {
    if (raw === null) return null;
    if (typeof raw === "string" || raw[0] === 123) {
      const row = JSON.parse(String(raw));
      assert.equal(refKey(row.ref), refKey(ref));
      return row;
    }
    assert(
      raw[0] === 0x54 && (raw[1] === 0x52 || raw[1] === 0x57) && raw[2] === 1 && raw[3] === 0,
      "unknown-row-format"
    );
    const end = raw.indexOf(124, 4);
    assert(end > 4 && end < 15);
    const lengthText = raw.subarray(4, end).toString();
    assert(/^[1-9]\d{0,9}$/.test(lengthText));
    const length = Number(lengthText);
    assert(Number.isSafeInteger(length) && length > 0 && length <= 0xffffffff);
    const header = new Reader(raw.subarray(end + 1));
    let row;
    if (raw[1] === 0x57) {
      const origin = this.get(
        `SELECT profile_hash,event_id,actor,clock,sequence FROM ${this.prefix}replica_row_origins WHERE id=?`,
        header.uint()
      );
      assert(origin, "missing-row-origin");
      const digest = header.data();
      assert.equal(digest.length, 32);
      header.end();
      row = this.reconstruct(ref, origin);
      assert.equal(hash(canonical(row)), digest.toString("hex"), "physical-witness-hash-mismatch");
    } else {
      const bytes = header.uint();
      assert(bytes > 0 && bytes <= 2 * length + 65536);
      const compressed = header.bytes.subarray(header.position);
      const inflated = zlib.inflateSync(compressed, {
        dictionary: this.dictionary,
        maxOutputLength: bytes + 1,
        info: true,
      });
      assert.equal(inflated.engine.bytesWritten, compressed.length, "trailing-compressed-row");
      const packed = inflated.buffer;
      assert.equal(packed.length, bytes);
      const reader = new Reader(packed),
        deleted = reader.bool(),
        versions = Array.from({ length: reader.uint() }, () => ({
          stamp: { clock: reader.text(), actor: reader.text(), sequence: reader.text() },
          event: reader.text(),
        }));
      const lifecycle = versions[reader.uint()];
      assert(lifecycle);
      const fields = {};
      for (let count = reader.uint(); count > 0; count--) {
        const name = reader.text();
        assert(!Object.hasOwn(fields, name));
        const version = versions[reader.uint()];
        assert(version);
        fields[name] = { ...version, value: reader.field() };
        if (reader.bool())
          fields[name].sources = Array.from({ length: reader.uint() }, () => reader.text());
      }
      reader.end();
      row = { ref, deleted, lifecycle: lifecycle.stamp, lifecycleEvent: lifecycle.event, fields };
    }
    assert.equal(Buffer.byteLength(canonical(row)), length, "logical-row-length-mismatch");
    return row;
  }
}
function compareMetadata(source, target, options = {}) {
  const result = { rows: 0, identities: 0, payloads: 0, nonNullPayloads: 0 };
  if (!options.bindingsOnly)
    for (const row of source.rows()) {
      const received = target.row(row.ref);
      assert(received, "missing-logical-row");
      for (const kind of options.baselineOnly ? ["baseline"] : ["baseline", "materialized"]) {
        assert(
          canonical(target.logical(received[kind], row.ref)) ===
            canonical(source.logical(row[kind], row.ref)),
          `logical-${kind}-differs`
        );
        result.payloads++;
        if (row[kind] !== null) result.nonNullPayloads++;
      }
      result.rows++;
    }
  for (const identity of source.identities()) {
    const received = target.binding(identity.ref);
    assert(received, "missing-global-identity");
    if (options.preserveBindings)
      assert(
        canonical(identity.local === null ? null : localValues(identity.local)) ===
          canonical(received.local_key === null ? null : localValues(received.local_key)),
        "original-local-binding-differs"
      );
    result.identities++;
  }
  if (!options.subset) {
    if (!options.bindingsOnly) {
      let rows = 0;
      for (const _row of target.rows()) rows++;
      assert.equal(rows, result.rows, "logical-row-count-differs");
    }
    let identities = 0;
    for (const _identity of target.identities()) identities++;
    assert.equal(identities, result.identities, "identity-count-differs");
  }
  assert(
    result.identities && (options.bindingsOnly || (result.rows && result.payloads)),
    "metadata-scan-empty"
  );
  if (options.bindingsOnly) result.bindingsOnly = true;
  return result;
}
module.exports = {
  Metadata,
  Reader,
  canonical,
  reference,
  referenceBytes,
  localValues,
  localKey,
  refKey,
  compareMetadata,
};
