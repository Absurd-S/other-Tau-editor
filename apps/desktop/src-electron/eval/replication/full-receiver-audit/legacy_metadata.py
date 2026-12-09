import collections, hashlib, json, sqlite3, struct, sys, subprocess
from pathlib import Path
from physical import key, typed
from identities import identity_rows
from metadata_compare import compare_metadata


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


def audit(source, target, output):
    paths = [Path(value).resolve() for value in (source, target)]
    hashes = [hashlib.sha256(path.read_bytes()).hexdigest() for path in paths]
    dbs = [sqlite3.connect(path.as_uri() + '?mode=ro', uri=True) for path in paths]
    for db in dbs:
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        assert db.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
        assert db.execute('PRAGMA foreign_key_check').fetchall() == []
    metadata = compare_metadata(paths[0], paths[1], Path(output).with_name(Path(output).stem + '-logical.json'), '--subset', '--preserve-bindings')
    count, payloads = metadata['rows'], metadata['nonNullPayloads']
    bindings = []
    for db in dbs:
        bindings.append({tuple(row[:3]): key(row[3]) for row in identity_rows(db)})
    assert count and payloads and bindings[0], 'empty-legacy-metadata-audit'
    assert all(bindings[1].get(identity) == address for identity, address in bindings[0].items()), 'changed-original-identity-binding'
    mutable = {'schema_meta', 'data_change_log', 'replica_state', 'replica_capture_state', 'replica_rows', 'replica_identity'}
    tables = {}
    rowid_tables = {name for name, wr in dbs[0].execute("SELECT name,wr FROM pragma_table_list WHERE schema='main'") if not wr}
    rowids_checked = 0
    for table, in dbs[0].execute("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'"):
        if table in mutable:
            continue
        columns = [row[1] for row in dbs[0].execute('PRAGMA table_info("' + table + '")')]
        target_columns = {row[1] for row in dbs[1].execute('PRAGMA table_info("' + table + '")')}
        alias = next((name for name in ('rowid', '_rowid_', 'oid') if name not in set(columns) | target_columns), None) if table in rowid_tables else None
        if table in rowid_tables:
            assert alias is not None, 'unverifiable-original-implicit-rowid:' + table
            rowids_checked += 1
        sql = 'SELECT ' + (('"' + alias + '",') if alias else '') + ','.join('"' + name + '"' for name in columns) + ' FROM "' + table + '"'
        before, after = [collections.Counter(tuple(typed(value) for value in row) for row in db.execute(sql)) for db in dbs]
        assert not before - after, 'changed-original-physical-rows:' + table
        tables[table] = {'preservedRows': sum(before.values()), 'newRows': sum((after - before).values())}
    for name in ('source_id', 'epoch', 'actor_id'):
        assert dbs[0].execute('SELECT ' + name + ' FROM replica_state').fetchall() == dbs[1].execute('SELECT ' + name + ' FROM replica_state').fetchall(), 'changed-original-source-identity'
    assert dbs[0].execute("SELECT value FROM schema_meta WHERE key='local_generation'").fetchall() == dbs[1].execute("SELECT value FROM schema_meta WHERE key='local_generation'").fetchall()
    captures = [db.execute("SELECT configuration FROM replica_capture_state WHERE id='main'").fetchone() for db in dbs]
    assert all((row is None) == (captures[0] is None) for row in captures), 'changed-original-capture-presence'
    capture_present = captures[0] is not None
    if capture_present:
        registrations = [json.loads(row[0]) for row in captures]
        for name in ('sourceId', 'generation', 'epoch', 'actor'):
            assert name in registrations[0] and registrations[0][name] == registrations[1][name], 'changed-original-capture-binding'
    witness_query = "SELECT key,value FROM schema_meta WHERE key GLOB 'replica:definition:*' OR key GLOB 'replica:compiled:*'"
    old_materials = dict(dbs[0].execute(witness_query))
    new_materials = dict(dbs[1].execute(witness_query))
    assert all(new_materials.get(name) == value for name, value in old_materials.items()), 'changed-original-profile-witness'
    caches = [dict(db.execute("SELECT key,value FROM schema_meta WHERE key GLOB 'replica:profile:*'")) for db in dbs]
    for name, original in caches[0].items():
        assert name in caches[1], 'missing-original-profile-cache'
        profile_hash = name.rsplit(':', 1)[1]
        definition = old_materials.get('replica:definition:' + profile_hash)
        material = old_materials.get('replica:compiled:' + profile_hash)
        for raw in (original, caches[1][name]):
            request = {'hash': profile_hash, 'cache': json.loads(raw)}
            if definition is not None:
                request['definition'] = json.loads(definition)
            else:
                assert material is not None, 'missing-authoritative-profile-material'
                request['material'] = material
            checked = subprocess.run(['node', str(Path(__file__).with_name('profile-material.cjs'))], input=json.dumps(request), text=True, capture_output=True, check=True)
            assert json.loads(checked.stdout)['cacheValidated'], 'unverified-profile-cache'
    for db in dbs:
        db.rollback()
        db.close()
    assert hashes == [hashlib.sha256(path.read_bytes()).hexdigest() for path in paths]
    report = {'passed': True, 'legacyLogicalRowsPreserved': count, 'completeLogicalPayloadsPreserved': payloads, 'identityBindingsPreserved': len(bindings[0]), 'originalProfileWitnessesPreserved': len(old_materials), 'profileCachesValidated': len(caches[0]), 'originalCaptureRegistrationPresent': capture_present, 'originalPhysicalTablesChecked': len(tables), 'implicitRowidTablesChecked': rowids_checked, 'physicalTables': tables, 'inputFilesUnchanged': True, 'scope': 'unchanged complete logical values and versions, identity addresses, implicit rowids and retained original physical rows; immutable profile witnesses retained and mutable caches contract-equivalent; new rows permitted'}
    Path(output).write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({name: value for name, value in report.items() if name != 'physicalTables'}))


if __name__ == '__main__':
    audit(*sys.argv[1:])
