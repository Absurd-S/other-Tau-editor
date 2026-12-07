import collections, hashlib, json, sqlite3, struct, sys, zlib
from pathlib import Path
from physical import key, typed


class Reader:
    def __init__(self, data):
        self.data, self.position = data, 0

    def take(self, size):
        assert 0 <= size <= len(self.data) - self.position, 'truncated-stored-row'
        value = self.data[self.position:self.position + size]
        self.position += size
        return value

    def byte(self):
        return self.take(1)[0]

    def uint(self):
        value, shift = 0, 0
        while True:
            byte = self.byte()
            value += (byte & 127) << shift
            assert value <= 9007199254740991, 'oversized-stored-integer'
            if byte < 128:
                return value
            shift += 7

    def string(self):
        return self.take(self.uint()).decode('utf8')

    def boolean(self):
        value = self.byte()
        assert value in (0, 1), 'invalid-stored-boolean'
        return bool(value)

    def reference(self):
        return dict(zip(('table', 'key', 'birth'), (self.string() for _ in range(3))))

    def sql(self):
        kind = self.byte()
        if kind == 0:
            return {'kind': 'null'}
        if kind == 1:
            wide = self.byte()
            if wide == 1:
                value = struct.unpack('>q', self.take(8))[0]
            else:
                assert wide == 0
                byte = self.byte()
                sign, value, shift = (-1 if byte & 64 else 1), byte & 63, 6
                while byte & 128:
                    byte = self.byte()
                    value += (byte & 127) << shift
                    shift += 7
                    assert shift <= 59
                value *= sign
            return {'kind': 'integer', 'value': str(value)}
        if kind == 2:
            return {'kind': 'real', 'value': struct.unpack('>d', self.take(8))[0]}
        if kind == 3:
            return {'kind': 'text', 'value': self.string()}
        assert kind == 4, 'unknown-stored-sql-kind'
        return {'kind': 'blob', 'value': self.take(self.uint()).hex()}

    def field(self):
        kind = self.byte()
        if kind == 1:
            return {'kind': 'reference', 'target': self.reference()}
        assert kind == 0, 'unknown-stored-field-kind'
        result = {'kind': 'values', 'values': [self.sql() for _ in range(self.uint())]}
        if self.boolean():
            result['references'] = [
                {'target': self.reference(), 'required': self.boolean()}
                for _ in range(self.uint())
            ]
        return result


def logical(raw, ref, original, dictionary):
    if not raw.startswith(b'TR'):
        return json.loads(raw)
    assert raw.startswith(b'TR\x01\x00'), 'unknown-stored-row-version'
    end = raw.index(b'|', 4, 15)
    assert int(raw[4:end]) == len(original), 'changed-original-logical-row-length'
    header = Reader(raw[end + 1:])
    expected = header.uint()
    # The retained plaintext bounds the size of an unchanged compact scalar stream.
    assert 0 < expected <= 2 * len(original) + 65536, 'oversized-legacy-row-conversion'
    compressed = header.data[header.position:]
    decoder = zlib.decompressobj(zdict=dictionary) if compressed[1] & 32 else zlib.decompressobj()
    data = decoder.decompress(compressed, expected + 1)
    assert len(data) == expected and decoder.eof and not decoder.unused_data and not decoder.unconsumed_tail, 'damaged-stored-row-stream'
    reader = Reader(data)
    deleted = reader.boolean()
    versions = [
        {'stamp': dict(zip(('clock', 'actor', 'sequence'), (reader.string() for _ in range(3)))), 'event': reader.string()}
        for _ in range(reader.uint())
    ]
    lifecycle = versions[reader.uint()]
    fields = {}
    for _ in range(reader.uint()):
        name = reader.string()
        assert name not in fields, 'duplicate-stored-field'
        value = {**versions[reader.uint()], 'value': reader.field()}
        if reader.boolean():
            value['sources'] = [reader.string() for _ in range(reader.uint())]
        fields[name] = value
    assert reader.position == len(data), 'trailing-stored-row-bytes'
    return {'ref': ref, 'deleted': deleted, 'lifecycle': lifecycle['stamp'], 'lifecycleEvent': lifecycle['event'], 'fields': fields}


def audit(source, target, output):
    paths = [Path(value).resolve() for value in (source, target)]
    hashes = [hashlib.sha256(path.read_bytes()).hexdigest() for path in paths]
    dbs = [sqlite3.connect(path.as_uri() + '?mode=ro', uri=True) for path in paths]
    for db in dbs:
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        assert db.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
        assert db.execute('PRAGMA foreign_key_check').fetchall() == []
    dictionary = json.loads(dbs[1].execute("SELECT checkpoint FROM replica_state WHERE id='main'").fetchone()[0])['id'].encode()
    target_rows = {tuple(row[1:4]): row for row in dbs[1].execute('SELECT row_key,table_name,global_key,birth,baseline,materialized FROM replica_rows')}
    count, payloads = 0, 0
    for row in dbs[0].execute('SELECT row_key,table_name,global_key,birth,baseline,materialized FROM replica_rows'):
        identity = tuple(row[1:4])
        assert identity in target_rows, 'missing-original-logical-row'
        current = target_rows[identity]
        assert row[0] == current[0], 'changed-original-row-reference'
        ref = dict(zip(('table', 'key', 'birth'), identity))
        for original, received in zip(row[4:], current[4:]):
            if original is None:
                assert received is None, 'changed-original-null-payload'
                continue
            assert original.startswith(b'{'), 'this-audit-requires-retained-legacy-json'
            expected = json.loads(original)
            assert expected['ref'] == ref
            assert logical(received, ref, original, dictionary) == expected, 'changed-original-logical-row'
            payloads += 1
        count += 1
    bindings = []
    for db in dbs:
        bindings.append({tuple(row[:3]): key(row[3]) for row in db.execute('SELECT table_name,global_key,birth,local_key FROM replica_identity')})
    assert count and payloads and bindings[0], 'empty-legacy-metadata-audit'
    assert all(bindings[1].get(identity) == address for identity, address in bindings[0].items()), 'changed-original-identity-binding'
    mutable = {'schema_meta', 'data_change_log', 'replica_state', 'replica_capture_state', 'replica_rows', 'replica_identity'}
    tables = {}
    for table, in dbs[0].execute("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'"):
        if table in mutable:
            continue
        columns = [row[1] for row in dbs[0].execute('PRAGMA table_info("' + table + '")')]
        sql = 'SELECT ' + ','.join('"' + name + '"' for name in columns) + ' FROM "' + table + '"'
        before, after = [collections.Counter(tuple(typed(value) for value in row) for row in db.execute(sql)) for db in dbs]
        assert not before - after, 'changed-original-physical-rows:' + table
        tables[table] = {'preservedRows': sum(before.values()), 'newRows': sum((after - before).values())}
    for name in ('source_id', 'epoch', 'actor_id'):
        assert dbs[0].execute('SELECT ' + name + ' FROM replica_state').fetchall() == dbs[1].execute('SELECT ' + name + ' FROM replica_state').fetchall(), 'changed-original-source-identity'
    assert dbs[0].execute("SELECT value FROM schema_meta WHERE key='local_generation'").fetchall() == dbs[1].execute("SELECT value FROM schema_meta WHERE key='local_generation'").fetchall()
    captures = [json.loads(db.execute("SELECT configuration FROM replica_capture_state WHERE id='main'").fetchone()[0]) for db in dbs]
    for name in ('sourceId', 'generation', 'epoch', 'actor'):
        assert name in captures[0] and captures[0][name] == captures[1][name], 'changed-original-capture-binding'
    witness_query = "SELECT key,value FROM schema_meta WHERE key GLOB 'replica:definition:*' OR key GLOB 'replica:compiled:*' OR key GLOB 'replica:profile:*'"
    old_materials = dict(dbs[0].execute(witness_query))
    new_materials = dict(dbs[1].execute(witness_query))
    assert all(new_materials.get(name) == value for name, value in old_materials.items()), 'changed-original-profile-witness'
    for db in dbs:
        db.rollback()
        db.close()
    assert hashes == [hashlib.sha256(path.read_bytes()).hexdigest() for path in paths]
    report = {'passed': True, 'legacyLogicalRowsPreserved': count, 'completeLogicalPayloadsPreserved': payloads, 'identityBindingsPreserved': len(bindings[0]), 'originalProfileWitnessesPreserved': len(old_materials), 'originalPhysicalTablesChecked': len(tables), 'physicalTables': tables, 'inputFilesUnchanged': True, 'scope': 'unchanged legacy JSON rows, compact payloads, identity addresses and retained old physical rows; new rows permitted'}
    Path(output).write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({name: value for name, value in report.items() if name != 'physicalTables'}))


if __name__ == '__main__':
    audit(*sys.argv[1:])
