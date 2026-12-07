import collections
import hashlib
import json
import struct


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


def audit_local_rows(db, tables, unbound, typed, native):
    quote = lambda name: '"' + name.replace('"', '""') + '"'
    records = {}
    packet_counts = collections.Counter()
    migration_packets = 0
    for ident, table, reason, key, cells in read_local_packets(db, typed):
        packet_counts[table] += 1
        if reason == 'plugin-storage-version':
            migration_packets += 1
            continue
        assert (table, key) not in records
        records[(table, key)] = cells

    choice = db.execute("SELECT value FROM schema_meta WHERE key='replica_plugin_local_readonly'").fetchone()
    selected = set(json.loads(choice[0])) if choice else set()
    assert selected or not unbound
    rows = {}
    roots = set()
    for table, key in unbound:
        definition = tables[table]
        columns = [row[1] for row in db.execute('PRAGMA table_xinfo(' + quote(table) + ')')]
        where = ' AND '.join(quote(name) + ' IS ?' for name in definition['primaryKey'])
        arguments = tuple(native(value) for value in key)
        cells = records.get((table, key))
        assert cells is not None, (table, 'unbound row lacks preserved original')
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

        required = set(definition['primaryKey'])
        required.update(name for name in ['plugin_id', 'storage_contract', 'entity', 'action'] if name in columns)
        for field in definition['fields']:
            if field.get('reference'):
                required.update(field['columns'])
                if field['reference'].get('discriminator'):
                    required.add(field['reference']['discriminator'])
        codecs = {field.get('codec') for field in definition['fields']}
        if 'plugin-operation-snapshot@1' in codecs:
            required.add('payload')
        names = sorted(required)
        projection = ','.join('CAST(payload AS BLOB)' if name == 'payload' else quote(name) for name in names)
        row = dict(zip(names, db.execute('SELECT ' + projection + ' FROM ' + quote(table) + ' WHERE ' + where, arguments).fetchone()))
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

    proved = set(roots)
    while True:
        previous = len(proved)
        for location, row in rows.items():
            if location in proved:
                continue
            table, _ = location
            for field in tables[table]['fields']:
                reference = field.get('reference')
                if not reference:
                    continue
                target = reference['table']
                if reference.get('discriminator'):
                    target = reference.get('variants', {}).get(row[reference['discriminator']])
                if not target:
                    continue
                target_table = tables[target]
                result = db.execute(
                    'SELECT ' + ','.join(map(quote, target_table['primaryKey'])) + ' FROM ' + quote(target) +
                    ' WHERE ' + ' AND '.join(quote(name) + ' IS ?' for name in reference['columns']),
                    tuple(row[name] for name in field['columns']),
                ).fetchall()
                assert len(result) <= 1
                if result and (target, tuple(typed(value) for value in result[0])) in proved:
                    proved.add(location)
                    break
        if len(proved) == previous:
            break
    assert proved == set(unbound), 'unbound facts do not follow the explicit local readonly scope'
    return {
        'preservedRawPacketsVerified': sum(packet_counts.values()),
        'pluginVersionOriginalPacketsVerified': migration_packets,
        'unboundOriginalRowsByteVerified': len(unbound),
        'explicitReadOnlyPluginChoices': len(selected),
        'undeclaredStorageRoots': len(roots),
        'dependentReferenceRows': len(proved - roots),
        'unclassifiedUnboundRows': 0,
        'originalPacketCounts': dict(packet_counts),
    }
