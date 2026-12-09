import argparse, collections, hashlib, json, re, sqlite3, struct, sys, time, zlib
from pathlib import Path
from local_rows import audit_local_rows
from identities import identity_rows
from preparation_originals import PreparationOriginals, digest

def typed(v):
    if v is None:
        return ('null', None)
    if isinstance(v, int):
        return ('integer', v)
    if isinstance(v, float):
        return ('real', struct.pack('>d', v))
    if isinstance(v, str):
        return ('text', v.encode())
    return ('blob', v)

def key(raw):
    if isinstance(raw, str) or not raw.startswith(b'\xa1\x01'):
        values = json.loads(raw)
        return tuple(((v['kind'], int(v['value']) if v['kind'] == 'integer' else bytes.fromhex(v['value']) if v['kind'] == 'blob' else v['value'].encode() if v['kind'] == 'text' else struct.pack('>d', v['value']) if v['kind'] == 'real' else None) for v in values))
    p = 2

    def byte():
        nonlocal p
        v = raw[p]
        p += 1
        return v

    def uint():
        v = 0
        shift = 0
        while True:
            b = byte()
            v += (b & 127) << shift
            if b < 128:
                return v
            shift += 7

    def data(n):
        nonlocal p
        r = raw[p:p + n]
        assert len(r) == n
        p += n
        return r
    result = []
    for _ in range(uint()):
        kind = byte()
        if kind == 0:
            v = ('null', None)
        elif kind == 1:
            wide = byte()
            if wide == 1:
                n = struct.unpack('>q', data(8))[0]
            else:
                assert wide == 0
                b = byte()
                sign = -1 if b & 64 else 1
                n = b & 63
                shift = 6
                while b & 128:
                    b = byte()
                    n += (b & 127) << shift
                    shift += 7
                n *= sign
            v = ('integer', n)
        elif kind == 2:
            v = ('real', data(8))
        elif kind in (3, 4):
            v = ('text' if kind == 3 else 'blob', data(uint()))
        else:
            raise ValueError('unknown key tag')
        result.append(v)
    assert p == len(raw)
    return tuple(result)

def native(v):
    kind, value = v
    return value.decode() if kind == 'text' else struct.unpack('>d', value)[0] if kind == 'real' else value

def inspect(source, target, declarations_path, source_subset=False, target_original=None, source_preparation=None):
    inputs = [Path(p).resolve() for p in (source, target)]
    hashes = [digest(path) for path in inputs]
    if source_preparation:
        assert all(not Path(str(path) + '-wal').exists() or Path(str(path) + '-wal').stat().st_size == 0 for path in inputs), 'scoped-history-proof-requires-checkpointed-inputs'
    dbs = [sqlite3.connect(Path(p).resolve().as_uri() + '?mode=ro', uri=True) for p in [source, target]]
    target_witness = sqlite3.connect(Path(target_original).resolve().as_uri() + '?mode=ro', uri=True) if target_original else None
    connections = dbs + ([target_witness] if target_witness else [])
    for d in connections:
        d.execute('PRAGMA query_only=ON')
        d.execute('BEGIN')
    h = dbs[0].execute('SELECT profile_hash FROM replica_state').fetchone()[0]
    material = dbs[0].execute('SELECT value FROM schema_meta WHERE key=?', ('replica:profile:' + h,)).fetchone()
    declarations = json.loads(Path(declarations_path).read_text())
    profile = json.loads(material[0]) if material else declarations.get('profiles', {}).get(h)
    assert profile and profile['hash'] == h, 'missing-or-mismatched-profile-witness'
    tables = {t['name']: t for t in profile['tables']}
    preparation = PreparationOriginals(source_preparation, dbs[0]) if source_preparation else None
    maps = []
    reverse = []
    for d in dbs:
        m = collections.defaultdict(dict)
        r = collections.defaultdict(dict)
        for table, g, b, raw in identity_rows(d):
            k = key(raw)
            assert k not in m[table]
            m[table][k] = (g, b)
            r[table][g, b] = k
        maps.append(m)
        reverse.append(r)
    quote = lambda v: '"' + v.replace('"', '""') + '"'
    refmaps = {}

    def reference(side, ref, values, row, idx):
        if all((v[0] == 'null' for v in values)):
            return ('empty', values)
        for empty in ref.get('emptyValues', []):
            if values == key(json.dumps(empty)):
                return ('empty', values)
        name = ref['table']
        if ref.get('discriminator'):
            variant = row[idx[ref['discriminator']]]
            if variant not in ref['variants']:
                assert ref.get('unknownVariant') == 'literal', ('unknown reference variant', ref['discriminator'])
                return ('literal', values)
            name = ref['variants'][variant]
            if name is None:
                return ('literal', values)
        cols = ref['columns']
        pk = tables[name]['primaryKey']
        types = {c['name']: c['type'].upper() for c in tables[name]['columns']}
        values = tuple((('integer', int(v[1])) if types[c] == 'INTEGER' and v[0] == 'text' and re.fullmatch(b'[+-]?\\d+', v[1]) else v for c, v in zip(cols, values)))
        if cols == pk:
            found = maps[side][name].get(values)
        else:
            cachekey = (side, name, tuple(cols))
            if cachekey not in refmaps:
                refmaps[cachekey] = {tuple((typed(v) for v in row[len(pk):])): maps[side][name].get(tuple((typed(v) for v in row[:len(pk)]))) for row in dbs[side].execute('SELECT ' + ','.join(map(quote, pk + cols)) + ' FROM ' + quote(name))}
            found = refmaps[cachekey].get(values)
        if found is None and ref.get('required') is False:
            return ('unbound-weak', name, values)
        assert found is not None, ('unmapped-reference', name, cols)
        return ('reference', name, found)

    def canonical(v):
        return json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    contracts = declarations['codecs']

    def json_reference(side, definition, value, parent):
        if value is None or value in definition.get('emptyValues', []):
            return value
        if definition.get('pluginKind'):
            kind = definition['pluginKind']
            if kind == 'entity':
                assert isinstance(value, dict) and 'kind' in value and 'id' in value
                return {**value, 'id': json_reference(side, {'pluginKind': value['kind']}, value['id'], None)}
            address, prefix, suffix = value, '', ''
            if kind == 'material':
                match = re.fullmatch(r'(excerpt|pdf-annotation|web-clip):([1-9][0-9]*)', str(value))
                assert match, 'invalid-plugin-material-reference'
                kind, address = match.groups(); prefix = kind + ':'
            elif kind in ('todo', 'event', 'content'):
                pattern = r'(todo|document):([1-9][0-9]*):([0-9]+)(:[^@]+)?(@\d{4}-\d{2}-\d{2})?' if kind == 'todo' else r'([1-9][0-9]*):([0-9]+)(@\d{4}-\d{2}-\d{2})?'
                match = re.fullmatch(pattern, str(value)); assert match, 'invalid-plugin-birth-reference'
                if kind == 'todo':
                    target, address = match.group(1), match.group(2); prefix = target + ':'
                    assert (target == 'document') == bool(match.group(4))
                    kind = 'content' if target == 'document' else 'todo'
                else: address = match.group(1)
                suffix = str(value)[len(prefix) + len(address):]
            table = declarations['pluginReferenceTables'][kind]
            normalized = json_reference(side, {'targetTable': table, 'required': False}, address, None)
            projection_checks['pluginDeclaredReferences'] += 1
            return {'address': normalized, 'prefix': prefix, 'suffix': suffix, 'number': isinstance(value, (int, float))}
        table = definition['targetTable']
        kind = None
        if definition.get('keyPrefix'):
            kind, address = value.rsplit(':', 1)
            table = definition['variants'][kind]
            value = address
        elif definition.get('variants'):
            table = definition['variants'][parent[definition['discriminator']]]
        if table is None:
            return value
        pk = tables[table]['primaryKey']
        assert len(pk) == 1
        sqltype = next((c['type'] for c in tables[table]['columns'] if c['name'] == pk[0]))
        address = int(value) if sqltype.upper() == 'INTEGER' else value
        found = maps[side][table].get((typed(address),))
        if found is None:
            assert definition.get('required') is False, ('unmapped-json-reference', table)
            return {'$auditUnbound': table, 'value': value}
        return {'$auditRef': [table, *found], 'format': 'key:' + kind if kind else 'string' if isinstance(value, str) else 'number'}

    def visit(side, value, path, definition, parent=None):
        if not path:
            return json_reference(side, definition, value, parent)
        if value is None:
            return value
        head, *tail = path
        if head == '*':
            if isinstance(value, list):
                return [visit(side, x, tail, definition, value) for x in value]
            assert isinstance(value, dict)
            return {k: visit(side, x, tail, definition, value) for k, x in value.items()}
        assert isinstance(value, (dict, list))
        if isinstance(value, list):
            return [visit(side, x, tail, definition, value) if str(i) == head else x for i, x in enumerate(value)]
        return {k: visit(side, x, tail, definition, value) if k == head else x for k, x in value.items()}
    projection_checks = collections.Counter()

    def snapshot_row(side, name, value):
        assert name in tables and isinstance(value, dict)
        table = tables[name]
        columns = list(value); indices = {column: i for i, column in enumerate(columns)}
        row = tuple(value[column] for column in columns)
        identity = maps[side][name].get(tuple(typed(value[column]) for column in table['primaryKey']))
        assert identity is not None, ('unmapped-snapshot-row', name)
        remaining = set(columns) - set(table['primaryKey']); fields = []
        for field in table['fields']:
            if not all(column in value for column in field['columns']): continue
            values = tuple(typed(value[column]) for column in field['columns'])
            normalized = reference(side, field['reference'], values, row, indices) if field.get('reference') else scalar(side, values, field, row, indices)
            fields.append((field['id'], normalized)); remaining.difference_update(field['columns'])
        projection_checks['sqlSnapshotRows'] += 1
        return (name, identity, tuple(fields), tuple((column, typed(value[column])) for column in sorted(remaining)))

    def scalar(side, values, field, row, idx):
        if not field.get('codec') and (not field.get('jsonReferences')):
            return values
        codec = field.get('codec')
        if codec in ('plugin-entity-meta@1', 'plugin-record-value@1'):
            value_index, declaration_index = (0, 1) if codec == 'plugin-entity-meta@1' else (2, 5)
            if values[declaration_index][0] == 'null': return values
            declaration = json.loads(native(values[declaration_index]))
            value = json.loads(native(values[value_index]))
            for rule in declaration.get('references', []):
                value = visit(side, value, rule['path'], {'pluginKind': rule['kind']})
            result = list(values)
            result[value_index] = ('plugin-value', canonical(value))
            result[declaration_index] = ('plugin-declaration', canonical(declaration))
            return tuple(result)
        if codec == 'plugin-operation-snapshot@1':
            entity, ident, raw = [native(value) for value in values]
            table = declarations['pluginReferenceTables'][entity]
            payload = json.loads(raw)
            result = dict(payload)
            if payload.get('row'): result['row'] = snapshot_row(side, table, payload['row'])
            if payload.get('links'): result['links'] = [snapshot_row(side, 'plugin_links', link) for link in payload['links']]
            if payload.get('restoredRow'):
                result['restoredRow'] = {**payload['restoredRow'], 'id': json_reference(side, {'targetTable': table, 'required': False}, payload['restoredRow']['id'], None)}
            if payload.get('history'):
                history = dict(payload['history'])
                for name in ['before', 'after']:
                    state = dict(history[name])
                    assert isinstance(state['rows'], dict)
                    assert all(isinstance(rows, list) for rows in state['rows'].values()), 'invalid-history-snapshot-rows'
                    state['rows'] = {
                        name: [snapshot_row(side, 'calendar_event_records' if name == 'calendar_event' else name, row) for row in rows]
                        for name, rows in state['rows'].items()
                    }
                    if state.get('mobileTaskDependencies'):
                        state['mobileTaskDependencies'] = [snapshot_row(side, 'todo_item', row) for row in state['mobileTaskDependencies']]
                    for key in ['taskRef', 'document']:
                        container = state.get(key)
                        if not container: continue
                        ref = container.get('ref') if key == 'document' else container
                        if not ref: continue
                        assert ref['kind'] in ['todo', 'document'], 'unknown-history-reference-kind'
                        target_table, column = ('todo_item', 'todoId') if ref['kind'] == 'todo' else ('contents', 'contentId')
                        mapped = {**ref, column: json_reference(side, {'targetTable': target_table, 'required': False}, ref[column], None)}
                        state[key] = {**container, 'ref': mapped} if key == 'document' else mapped
                    history[name] = state
                    projection_checks['operationHistoryStates'] += 1
                result['history'] = history
            target = json_reference(side, {'pluginKind': entity}, ident, None)
            return ('plugin-operation', entity, target, result)
        if codec == 'history-payload@1':
            assert len(values) == 2 and values[1][0] == 'text'
            encoding = native(values[1])
            assert encoding in ['raw', 'gzip-v1']
            if values[0][0] == 'null':
                return ('history-original', ('null', None))
            assert values[0][0] == 'blob'
            data = values[0][1]
            assert 0 < len(data) <= 8 * 1024 * 1024
            if encoding == 'gzip-v1':
                assert len(data) >= 54
                size = struct.unpack('<I', data[:4])[0]
                assert 0 < size <= 8 * 1024 * 1024
                remaining, original = data[36:], bytearray()
                while remaining:
                    member = zlib.decompressobj(31)
                    part = member.decompress(remaining, size - len(original) + 1)
                    original.extend(part)
                    assert len(original) <= size and member.eof and not member.unconsumed_tail, 'history-payload-length'
                    assert len(member.unused_data) < len(remaining)
                    remaining = member.unused_data
                assert len(original) == size, 'history-payload-length'
                assert hashlib.sha256(original).digest() == data[4:36], 'history-payload-digest'
                data = bytes(original)
                projection_checks['compressedHistoryOriginalsDecoded'] += 1
            return ('history-original', ('blob', data))
        if codec in ('whiteboard-page-value@1', 'whiteboard-directory-value@1'):
            slot = 'page_key' if codec == 'whiteboard-page-value@1' else 'document_id'
            if row[idx[slot]] is None:
                return values
            if codec == 'whiteboard-directory-value@1' and field['columns'] == ['snapshot']:
                doc = dbs[side].execute('SELECT board_id,revision_hash FROM whiteboard_documents WHERE document_id=?', (row[idx[slot]],)).fetchone()
                assert doc and doc[0] == row[idx['id']]
                if side == 1 and values != (('null', None),):
                    assert target_witness is not None, 'unwitnessed-whiteboard-directory-cache'
                    before = target_witness.execute('SELECT b.snapshot,d.revision_hash FROM white_boards b JOIN whiteboard_documents d ON d.board_id=b.id WHERE d.document_id=?', (row[idx[slot]],)).fetchall()
                    assert len(before) == 1 and typed(before[0][0]) == values[0] and before[0][1] == doc[1], 'unwitnessed-whiteboard-directory-cache'
                    projection_checks['retainedDirectoryCacheWitnesses'] += 1
                projection_checks['directorySnapshotsKeptLocal'] += 1
                return ('canonical-whiteboard-cache', row[idx[slot]])
            if codec == 'whiteboard-page-value@1' and field['columns'] == ['data']:
                document = dbs[side].execute('SELECT d.document_id,d.revision,p.page_id FROM whiteboard_document_pages p JOIN whiteboard_documents d ON d.document_id=p.document_id WHERE p.content_id=?', (row[idx['id']],)).fetchall()
                assert len(document) == 1
                value = json.loads(native(values[0]))
                did, revision, pid = document[0]
                assert value['documentId'] == did and value['pageId'] == pid and (value['revision'] == revision), 'stale-whiteboard-projection'
                projection_checks['currentCanonicalPageWitnesses'] += 1
                value = {k: v for k, v in value.items() if k != 'revision'}
                return ('canonical-whiteboard-page', canonical(value))
        contract = contracts.get(field.get('codec'), {})
        if field.get('codec') == 'data-table@2':
            assert len(values) == 2
            columns, rows = [json.loads(native(v)) for v in values]
            assert isinstance(columns, list) and isinstance(rows, list)
            for column in columns:
                if column['type'] == 'relation':
                    definition = {'path': ['config', 'targetTableId'], 'targetTable': 'data_tables', 'required': False}
                    column.update(visit(side, column, definition['path'], definition))
            normalized = []
            for row in rows:
                definition = {'path': ['detailContentId'], 'targetTable': 'contents', 'emptyValues': [0]}
                row = visit(side, row, definition['path'], definition)
                for column in columns:
                    model = declarations['dataTableModels'][column['type']]
                    cid = column['id']
                    if cid not in row:
                        continue
                    cell = {'value': row[cid]}
                    for path in model.get('contentRefPaths', []):
                        definition = {'path': path, 'targetTable': 'contents', 'emptyValues': [0]}
                        cell = visit(side, cell, path, definition)
                    for definition in model.get('valueReferences', []):
                        cell = visit(side, cell, definition['path'], definition)
                    row = {**row, cid: cell['value']}
                normalized.append(row)
            return ('data-table', canonical(columns), canonical(normalized))
        if contract.get('ownerDefinition'):
            assert len(values) == 2
            scope = native(values[0])
            owner = json_reference(side, contract['ownerDefinition'], native(values[1]), {'scope': scope})
            return ('owner', scope, canonical(owner))
        reference_list = field.get('codec') in ('project-items@1', 'project-roots@1', 'whiteboard-directory-pages@1')
        result = []
        for column, (tag, data) in enumerate(values):
            if tag == 'null' and field.get('codec') in ('set@1', 'project-items@1', 'project-roots@1'):
                tag, data = ('text', b'[]')
            if tag != 'text':
                result.append((tag, data))
                continue
            try:
                value = json.loads(data)
            except (json.JSONDecodeError, UnicodeDecodeError):
                result.append((tag, data))
                continue
            if field.get('codec') == 'knowledge-insights@1' and column == 0:
                assert isinstance(value, dict)
                dismissed = []
                for item in value.get('dismissed', []):
                    if isinstance(item, str):
                        kind, under, tail = item.split('\x00', 2)
                        item = {'kind': kind, 'under': under or None, 'contents': [] if kind in ('asked', 'gap', 'thin') else tail.split(','), 'text': tail if kind in ('asked', 'gap', 'thin') else ''}
                    dismissed.append(item)
                value = {**value, 'dismissed': dismissed}
            for definition in field.get('jsonReferences', []):
                value = visit(side, value, definition['path'], definition)
            for group in contract.get('sqlReferences', []):
                if group['column'] == column:
                    for definition in group['definitions']:
                        value = visit(side, value, definition['path'], definition)
            if field.get('codec') == 'knowledge-insights@1' and column == 0:
                for item in value['dismissed']:
                    item['contents'] = sorted(item['contents'], key=canonical)
                value['dismissed'] = sorted(value['dismissed'], key=canonical)
            if reference_list:
                assert len(field['codecReferences']) == 1 and isinstance(value, list)
                definition = {'path': ['*'], **field['codecReferences'][0]}
                value = visit(side, value, definition['path'], definition)
            if field.get('codec') == 'set@1':
                assert isinstance(value, list)
                value = sorted(set((canonical(x) for x in value)))
            result.append(('json', canonical(value)))
        return tuple(result)
    report = {}
    differences = collections.Counter()
    missing = collections.Counter()
    checks = collections.Counter()
    failures = collections.Counter()
    unbound_rows = []
    unbound_target_rows = []
    for name, t in tables.items():
        context_columns = ['page_key' if f.get('codec') == 'whiteboard-page-value@1' else 'document_id' for f in t['fields'] if f.get('codec') in ('whiteboard-page-value@1', 'whiteboard-directory-value@1')]
        cols = list(dict.fromkeys(t['primaryKey'] + [c for f in t['fields'] for c in f['columns']] + [f['reference']['discriminator'] for f in t['fields'] if f.get('reference', {}).get('discriminator')] + context_columns))
        idx = {c: i for i, c in enumerate(cols)}
        pk = t['primaryKey']
        sql = 'SELECT ' + ','.join(map(quote, cols)) + ' FROM ' + quote(name)
        find = sql + ' WHERE ' + ' AND '.join((quote(c) + ' IS ?' for c in pk))
        count = 0
        unbound = 0
        for address in dbs[0].execute('SELECT ' + ','.join(map(quote, pk)) + ' FROM ' + quote(name)):
            local = tuple(typed(value) for value in address)
            global_id = maps[0][name].get(local)
            if global_id is None:
                unbound += 1
                unbound_rows.append((name, local))
                continue
            row = dbs[0].execute(find, address).fetchone()
            assert row is not None, (name, 'source physical row missing')
            targetkey = reverse[1][name].get(global_id)
            assert targetkey is not None, (name, 'missing binding')
            other = dbs[1].execute(find, tuple((native(v) for v in targetkey))).fetchone()
            if other is None:
                missing[name] += 1
                continue
            count += 1
            unordered = {c for pair in t.get('unorderedReferences', []) for c in pair}
            normalized = {}
            for f in t['fields']:
                a = tuple((typed(row[idx[c]]) for c in f['columns']))
                b = tuple((typed(other[idx[c]]) for c in f['columns']))
                if f.get('reference'):
                    try:
                        a = reference(0, f['reference'], a, row, idx)
                        b = reference(1, f['reference'], b, other, idx)
                    except AssertionError as error:
                        raise AssertionError((name, f['id'], str(error))) from error
                    checks['references'] += 1
                    if len(f['columns']) == 1:
                        normalized[f['columns'][0]] = (a, b)
                else:
                    checks['fields'] += 1
                    a = scalar(0, a, f, row, idx)
                    b = scalar(1, b, f, other, idx)
                if a != b:
                    label = name + '.' + f['id'] + ':' + f.get('codec', 'raw')
                    if not set(f['columns']) & unordered:
                        differences[label] += 1
                    if f.get('reference'):
                        if f['reference'].get('required') is not False and (not set(f['columns']) & unordered):
                            failures[label] += 1
                    elif not f.get('codec') and (not f.get('jsonReferences')):
                        failures[label] += 1
            for pair in t.get('unorderedReferences', []):
                a = sorted([normalized[c][0] for c in pair], key=repr)
                b = sorted([normalized[c][1] for c in pair], key=repr)
                if a != b:
                    failures[name + '.unordered:' + str(pair)] += 1
        target_unbound = []
        for row in dbs[1].execute('SELECT ' + ','.join(map(quote, pk)) + ' FROM ' + quote(name)):
            local = tuple(typed(value) for value in row)
            if local not in maps[1][name]:
                target_unbound.append((name, local))
        unbound_target_rows.extend(target_unbound)
        report[name] = {'boundRows': count, 'unboundSourceRows': unbound, 'unboundTargetRows': len(target_unbound)}
        target_count = dbs[1].execute('SELECT count(*) FROM ' + quote(name)).fetchone()[0]
        if source_subset:
            assert target_count - len(target_unbound) >= count, (name, 'source physical rows missing')
            report[name]['additionalTargetRows'] = target_count - count
        else:
            assert target_count == count + len(target_unbound), (name, 'unaccounted target physical rows')
    local_scope = audit_local_rows(dbs[0], tables, unbound_rows, typed, native, declarations_path, preparation)
    target_local_scope = audit_local_rows(dbs[1], tables, unbound_target_rows, typed, native, declarations_path)
    if preparation:
        local_scope['preparationWitness'] = preparation.finish()
    for d in connections:
        d.rollback()
        d.close()
    assert [digest(path) for path in inputs] == hashes, 'physical-audit-input-changed'
    if source_preparation:
        assert all(not Path(str(path) + '-wal').exists() or Path(str(path) + '-wal').stat().st_size == 0 for path in inputs), 'scoped-history-proof-requires-checkpointed-inputs'
    return {'passed': not (differences or failures or missing), 'inputFilesUnchanged': True,
            'inputs': [{'file': str(path), 'sha256': value} for path, value in zip(inputs, hashes)],
            'tables': report, 'differences': dict(differences), 'scalarOrRequiredReferenceFailures': dict(failures), 'missingPhysicalRows': dict(missing), 'checks': dict(checks), 'projectionWitnessChecks': dict(projection_checks), 'localReadOnlyOriginals': local_scope, 'targetLocalReadOnlyOriginals': target_local_scope, 'codecAndWeakReferenceSemanticAuditPending': bool(differences)}
if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    for name in ('source', 'target', 'output', 'declarations'):
        parser.add_argument(name)
    parser.add_argument('target_original', nargs='?')
    parser.add_argument('--preparation')
    args = parser.parse_args()
    started = time.monotonic()
    report = inspect(args.source, args.target, args.declarations, target_original=args.target_original, source_preparation=args.preparation)
    report['seconds'] = time.monotonic() - started
    Path(args.output).write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({k: v for k, v in report.items() if k != 'tables'}))
    if report['differences'] or report['scalarOrRequiredReferenceFailures'] or report['missingPhysicalRows']:
        sys.exit(1)
