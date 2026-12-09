import collections
import hashlib
import json
import struct
import subprocess
from pathlib import Path


def read_local_packets(db, typed):
    for ident, table, reason, length, count in db.execute(
        'SELECT id,table_name,reason_code,byte_length,part_count FROM local_recovery_records'
    ):
        parts = db.execute(
            'SELECT part_index,data FROM local_recovery_record_parts WHERE record_id=? ORDER BY part_index',
            (ident,),
        ).fetchall()
        assert [row[0] for row in parts] == list(range(count))
        raw = b''.join(row[1] for row in parts)
        assert len(raw) == length and hashlib.sha256(raw).hexdigest() == ident
        assert raw[:8] == b'TAUREC01'
        size = struct.unpack('>I', raw[8:12])[0]
        header = json.loads(raw[12:12 + size])
        assert header['format'] == 'tau/sqlite-row' and header['version'] == 1
        assert header['table'] == table and header['reason'] == reason
        assert reason in ('local-storage-undeclared', 'plugin-storage-version')
        assert header['encoding'] == 'UTF-8'
        offset = 12 + size
        cells = {}
        keys = []
        for column in header['columns']:
            data = raw[offset:offset + column['bytes']]
            assert len(data) == column['bytes']
            offset += column['bytes']
            kind = column['storage']
            cells[column['name']] = (kind, data)
            if column['primaryKey']:
                value = (None if kind == 'null' else struct.unpack('>q', data)[0]
                         if kind == 'integer' else struct.unpack('>d', data)[0]
                         if kind == 'real' else data.decode() if kind == 'text' else data)
                keys.append((column['primaryKey'], typed(value)))
        assert offset == len(raw) and keys
        key = tuple(value for _, value in sorted(keys))
        yield ident, table, reason, key, cells


def scope_columns(tables, scopes):
    needed = {name: set(table['primaryKey']) for name, table in tables.items()}
    for name, table in tables.items():
        columns = {column['name'] for column in table['columns']}
        needed[name].update(columns & {'plugin_id', 'storage_contract', 'entity', 'action'})
        for field in table['fields']:
            rule = field.get('reference')
            if rule:
                needed[name].update(field['columns'])
                if rule.get('discriminator'):
                    needed[name].add(rule['discriminator'])
                for target in [rule['table'], *rule.get('variants', {}).values()]:
                    if target in needed:
                        needed[target].update(rule['columns'])
            if field.get('jsonReferences') or field.get('codec') == 'plugin-operation-snapshot@1':
                needed[name].update(field['columns'])
        for alias in scopes.get(name, {}).get('aliases', []):
            needed[name].update(alias.get('matches', {}))
            needed[name].update(alias.get('when', {}))
            needed[name].add(alias['column'])
            field = next(field for field in table['fields'] if alias['column'] in field['columns'])
            rule = field['reference']
            for target in [rule['table'], *rule.get('variants', {}).values()]:
                if target in needed and scopes.get(target, {}).get('owned'):
                    needed[target].update(alias.get('matches', {}).values())
    return {name: [column['name'] for column in table['columns'] if column['name'] in needed[name]] for name, table in tables.items()}


def scope_projection(columns):
    quote = lambda name: '"' + name.replace('"', '""') + '"'
    return ','.join('CAST(payload AS BLOB)' if name == 'payload' else quote(name) for name in columns)


def audit_scope_graph(db, tables, rows, roots, typed, native, declarations_path):
    declarations = json.loads(Path(declarations_path).read_text())
    scopes = declarations.get('localScopes', {})
    owned = {name for name, rule in scopes.items() if rule.get('owned')}
    needed_columns = scope_columns(tables, scopes)
    locations = set(rows)
    owners = collections.defaultdict(set)
    dependencies = collections.defaultdict(set)
    quote = lambda name: '"' + name.replace('"', '""') + '"'

    def cell(value):
        kind = value['kind']
        if kind == 'null':
            return typed(None)
        raw = value['value']
        return typed(int(raw) if kind == 'integer' else bytes.fromhex(raw) if kind == 'blob'
                     else (struct.unpack('>d', bytes.fromhex(raw))[0] if isinstance(raw, str) else float(raw)) if kind == 'real' else raw)

    def select(table, columns, values):
        assert table in tables
        names = needed_columns[table]
        sql = 'SELECT ' + scope_projection(names) + ' FROM ' + quote(table) + ' WHERE ' + ' AND '.join(quote(column) + ' IS ?' for column in columns)
        for result in db.execute(sql, tuple(values)):
            row = dict(zip(names, result))
            location = (table, tuple(typed(row[column]) for column in tables[table]['primaryKey']))
            yield location, row

    def reference(field, row):
        rule = field['reference']
        table = rule['table']
        if rule.get('discriminator'):
            value = row[rule['discriminator']]
            assert value in rule.get('variants', {}) or rule.get('unknownVariant') == 'literal'
            table = rule.get('variants', {}).get(value)
        values = tuple(row[column] for column in field['columns'])
        if not table or all(value is None for value in values):
            return []
        if any(tuple(typed(value) for value in values) == tuple(cell(value) for value in empty) for empty in rule.get('emptyValues', [])):
            return []
        return list(select(table, rule['columns'], values))

    def holding(table, field, target):
        return field['reference'].get('retains') or any(
            rule['table'] == table and rule.get('column') in field['columns']
            for rule in scopes.get(target, {}).get('holders', [])
        )

    # 先检查割集：独占资料的所有持有者必须在同一本机原件集合内。
    for location, row in rows.items():
        table, _ = location
        for field in tables[table]['fields']:
            if not field.get('reference'):
                continue
            for target, _target_row in reference(field, row):
                if target in locations and not (target[0] in owned and holding(table, field, target[0])):
                    dependencies[location].add(target)
        if table not in owned:
            continue
        for name, definition in tables.items():
            for field in definition['fields']:
                rule = field.get('reference')
                if not rule or not holding(name, field, table) or table not in [rule['table'], *rule.get('variants', {}).values()]:
                    continue
                for owner, candidate in select(name, field['columns'], (row[column] for column in rule['columns'])):
                    if any(target == location for target, _ in reference(field, candidate)):
                        owners[location].add(owner)
        for rule in scopes.get(table, {}).get('holders', []):
            if not rule.get('relation'):
                continue
            relation = rule['relation']
            assert len(tables[table]['primaryKey']) == len(tables[rule['table']]['primaryKey']) == 1
            for value, in db.execute('SELECT ' + quote(relation['owner']) + ' FROM ' + quote(relation['table']) + ' WHERE ' + quote(relation['target']) + ' IS ?', (row[tables[table]['primaryKey'][0]],)):
                owners[location].update(owner for owner, _ in select(rule['table'], tables[rule['table']]['primaryKey'], [value]))

    targets = {table for table, _ in locations if table in owned}
    decoded = {'edges': [], 'decodedFields': 0, 'retainedNodeSlots': 0}
    if targets:
        targets.update(name for name, rule in scopes.items() if rule.get('aliases') and name in tables)
        decoder = declarations['localScopeDecoder']
        database = next(file for _, name, file in db.execute('PRAGMA database_list') if name == 'main')
        assert database
        decoded = json.loads(subprocess.check_output(
            [decoder['node'], decoder['script'], database, str(declarations_path)],
            input=json.dumps({'tables': tables, 'targets': sorted(targets)}).encode(),
        ))

    def address(value):
        return value[0], tuple(cell(part) for part in value[1])

    def walk(value, path, parent=None):
        if not path:
            yield value, parent
        elif isinstance(value, (dict, list)):
            head, *tail = path
            if head == '*':
                for child in value.values() if isinstance(value, dict) else value:
                    yield from walk(child, tail, value)
            elif isinstance(value, dict) and head in value:
                yield from walk(value[head], tail, value)

    edges = [(address(edge['source']), address(edge['target']), edge['required']) for edge in decoded['edges']]
    for name, definition in tables.items():
        fields = [field for field in definition['fields'] if field.get('jsonReferences')]
        for field in fields:
            required_target = any(rule.get('required', True) and set([rule['targetTable'], *rule.get('variants', {}).values()]) & targets for rule in field['jsonReferences'])
            if not required_target and not any(table == name for table, _ in locations):
                continue
            assert len(field['columns']) == 1
            column = field['columns'][0]
            names = needed_columns[name]
            for record in db.execute('SELECT ' + scope_projection(names) + ' FROM ' + quote(name) + ' WHERE ' + quote(column) + ' IS NOT NULL'):
                row = dict(zip(names, record))
                source = (name, tuple(typed(row[key]) for key in definition['primaryKey']))
                if source not in locations and not required_target:
                    continue
                value = json.loads(row[column])
                for rule in field['jsonReferences']:
                    for raw, parent in walk(value, rule['path']):
                        if raw is None or raw in rule.get('emptyValues', []):
                            continue
                        target = rule['targetTable']
                        if rule.get('keyPrefix'):
                            kind, raw = raw.rsplit(':', 1)
                            target = rule['variants'][kind]
                        elif rule.get('variants'):
                            target = rule['variants'][parent[rule['discriminator']]]
                        if target is None:
                            continue
                        assert target in tables and len(tables[target]['primaryKey']) == 1
                        for location, _ in select(target, tables[target]['primaryKey'], [raw]):
                            edges.append((source, location, rule.get('required', True)))

    for source, target, required in edges:
        if target in locations:
            if required and target[0] in owned:
                owners[target].add(source)
            elif source in locations:
                dependencies[source].add(target)
        for rule in scopes.get(target[0], {}).get('aliases', []):
            alias = dict(next(select(target[0], tables[target[0]]['primaryKey'], map(native, target[1])))[1])
            if any(typed(alias[column]) != cell(value) for column, value in rule.get('when', {}).items()):
                continue
            field = next(field for field in tables[target[0]]['fields'] if rule['column'] in field['columns'])
            for held, material in reference(field, alias):
                if held not in locations or held[0] not in owned:
                    continue
                if all(typed(alias[column]) == typed(material[match]) for column, match in rule.get('matches', {}).items()):
                    owners[held].add(source)

    causes = collections.defaultdict(set)
    for location in locations - roots:
        if location[0] in owned:
            assert owners[location], (location[0], 'unbound owned material has no declared holder')
            assert owners[location] <= locations, (location[0], 'unbound material has a global holder')
            for owner in owners[location]:
                causes[owner].add(location)
        else:
            for target in dependencies[location]:
                causes[target].add(location)
    proved = set(roots)
    pending = list(roots)
    while pending:
        for dependent in causes[pending.pop()] - proved:
            proved.add(dependent)
            pending.append(dependent)
    assert proved == locations, ('unbound facts do not follow the explicit local readonly scope', dict(collections.Counter(table for table, _ in locations - proved)))
    return {'dependentReferenceRows': len(proved - roots), 'ownedMaterialRows': sum(table in owned for table, _ in locations),
            'declaredHoldingEdges': sum(map(len, owners.values())), 'decodedReferenceFields': decoded['decodedFields'],
            'retainedNodeSlots': decoded['retainedNodeSlots'], 'unclassifiedUnboundRows': 0}


def audit_local_rows(db, tables, unbound, typed, native, declarations_path, preparation=None):
    quote = lambda name: '"' + name.replace('"', '""') + '"'
    records = {}
    record_ids = {}
    packet_counts = collections.Counter()
    migration_packets = 0
    for ident, table, reason, key, cells in read_local_packets(db, typed):
        packet_counts[table] += 1
        if reason == 'plugin-storage-version':
            migration_packets += 1
            continue
        assert (table, key) not in records
        records[(table, key)] = cells
        record_ids[(table, key)] = ident

    choice = db.execute("SELECT value FROM schema_meta WHERE key='replica_plugin_local_readonly'").fetchone()
    selected = set(json.loads(choice[0])) if choice else set()
    assert selected or not unbound
    rows = {}
    roots = set()
    scopes = json.loads(Path(declarations_path).read_text()).get('localScopes', {})
    needed = scope_columns(tables, scopes)
    generated = 0
    migrated = 0
    for table, key in unbound:
        definition = tables[table]
        columns = [row[1] for row in db.execute('PRAGMA table_xinfo(' + quote(table) + ')')]
        where = ' AND '.join(quote(name) + ' IS ?' for name in definition['primaryKey'])
        arguments = tuple(native(value) for value in key)
        cells = records.get((table, key))
        if cells is None:
            assert preparation is not None, (table, 'unbound row lacks preserved original')
            cells = preparation.cells(table, key, definition, columns, native)
            generated += 1
        elif preparation is not None:
            preparation.verify_packet(table, key, record_ids[table, key], typed)
            normalized = preparation.cells(table, key, definition, columns, native, require_new=False)
            if any(normalized.get(name) != value for name, value in cells.items()):
                migrated += 1
            cells = normalized
        assert set(cells) <= set(columns)
        sql = 'SELECT ' + ','.join(
            'typeof(' + quote(name) + '),CASE WHEN typeof(' + quote(name) +
            ") IN ('text','blob') THEN CAST(" + quote(name) + ' AS BLOB) ELSE ' + quote(name) + ' END'
            for name in cells
        ) + ' FROM ' + quote(table) + ' WHERE ' + where
        values = db.execute(sql, arguments).fetchone()
        assert values is not None
        for index, (name, (kind, original)) in enumerate(cells.items()):
            current_kind, current = values[index * 2:index * 2 + 2]
            encoded = (b'' if kind == 'null' else struct.pack('>q', current)
                       if kind == 'integer' else struct.pack('>d', current)
                       if kind == 'real' else current)
            assert current_kind == kind and encoded == original, (table, name, 'original row bytes changed')

        names = needed[table]
        row = dict(zip(names, db.execute('SELECT ' + scope_projection(names) + ' FROM ' + quote(table) + ' WHERE ' + where, arguments).fetchone()))
        codecs = {field.get('codec') for field in definition['fields']}
        rows[(table, key)] = row
        if row.get('plugin_id') not in selected:
            continue
        if codecs & {'plugin-record-value@1', 'plugin-entity-meta@1'}:
            assert 'storage_contract' in row and row['storage_contract'] is None
            roots.add((table, key))
        if 'plugin-operation-snapshot@1' in codecs and row.get('entity') == 'plugin-entity' and row.get('action') == 'delete':
            try:
                payload = json.loads(row['payload'])
                undeclared = payload.get('row', {}).get('storage_contract') is None
            except (ValueError, UnicodeDecodeError):
                undeclared = True
            assert undeclared
            roots.add((table, key))

    graph = audit_scope_graph(db, tables, rows, roots, typed, native, declarations_path)
    local_documents = []
    for table, key in unbound:
        if table == 'content_documents':
            where = ' AND '.join(quote(name) + ' IS ?' for name in tables[table]['primaryKey'])
            local_documents.append(db.execute('SELECT document_id FROM content_documents WHERE ' + where, tuple(map(native, key))).fetchone()[0])
    assert len(local_documents) == len(set(local_documents))
    return {
        'preservedRawPacketsVerified': sum(packet_counts.values()),
        'pluginVersionOriginalPacketsVerified': migration_packets,
        'unboundOriginalRowsByteVerified': len(unbound) - generated,
        'preparationGeneratedRowsByteVerified': generated,
        'preparationMigratedOriginalRowsVerified': migrated,
        'byteComparisonBoundary': 'frozen completed preparation; preserved packets exact' if preparation else 'preserved original rows',
        'explicitReadOnlyPluginChoices': len(selected),
        'undeclaredStorageRoots': len(roots),
        'localOnlyDocuments': sorted(local_documents),
        **graph,
        'originalPacketCounts': dict(packet_counts),
    }
