from pathlib import Path
import hashlib
import json
import sqlite3
import subprocess
import sys
import uuid
from identities import identity_rows

repo = Path.cwd()
source, target, root, declarations = [Path(value).resolve() for value in sys.argv[1:5]]
manifest = json.loads((root / 'summary.json').read_text()) if (root / 'summary.json').exists() else {}
originals = manifest.get('originals', [])
target_original = manifest.get('originalSource') or (originals[1] if len(originals) > 1 else None)
preparation = manifest.get('preparationManifest')
directory = root / 'audit-negative-controls' / str(uuid.uuid4())
directory.mkdir(parents=True)
copy = directory / 'owned-corrupted-copy.db'

def sha(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()

before = sha(source)
origin = sqlite3.connect(target.as_uri() + '?mode=ro', uri=True)
origin.execute('PRAGMA query_only=ON')
destination = sqlite3.connect(copy)
origin.backup(destination)
destination.close()
origin.close()
db = sqlite3.connect(copy)
db.execute('PRAGMA foreign_keys=ON')
db.execute("UPDATE replica_install_context SET active=1 WHERE id='main'")
db.commit()
cases = []

def rejected(name, expected=None, marker=None):
    assert not db.in_transaction
    assert db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0] == 0
    report = directory / (name + '.json')
    with (directory / (name + '.log')).open('w') as stream:
        result = subprocess.run(
            ['python3', str(Path(__file__).with_name('physical.py')), str(source), str(copy), str(report), str(declarations)] + ([str(target_original)] if target_original else []) + (['--preparation', str(preparation)] if preparation else []),
            cwd=repo, stdout=stream, stderr=subprocess.STDOUT, timeout=180,
        )
    assert result.returncode != 0, name + ' corruption escaped the independent physical audit'
    if expected:
        value = json.loads(report.read_text())
        assert value['scalarOrRequiredReferenceFailures'].get(expected, 0) > 0
    if marker:
        assert marker in (directory / (name + '.log')).read_text()
    cases.append({'case': name, 'rejected': True, 'specificContract': expected or marker})

if sys.argv[5:] == ['--local-scope']:
    from local_rows import audit_scope_graph
    from physical import key, typed, native
    material = json.loads(declarations.read_text())
    profile_hash = db.execute('SELECT profile_hash FROM replica_state').fetchone()[0]
    profile = material['profiles'].get(profile_hash)
    if not profile:
        profile = json.loads(db.execute('SELECT value FROM schema_meta WHERE key=?', ('replica:profile:' + profile_hash,)).fetchone()[0])
    tables = {table['name']: table for table in profile['tables']}
    bindings = {(table, key(raw)) for table, _, _, raw in identity_rows(db)}
    rows, roots = {}, set()
    for table, definition in tables.items():
        columns = [row[1] for row in db.execute('PRAGMA table_xinfo("' + table + '")')]
        for values in db.execute('SELECT * FROM "' + table + '"'):
            row = dict(zip(columns, values))
            location = (table, tuple(typed(row[column]) for column in definition['primaryKey']))
            if location not in bindings:
                rows[location] = row
                if row.get('storage_contract', '') is None and any(field.get('codec') in ('plugin-entity-meta@1', 'plugin-record-value@1') for field in definition['fields']):
                    roots.add(location)
    assert roots and rows
    def check(kept=rows, seeds=roots):
        return audit_scope_graph(db, tables, kept, seeds, typed, native, declarations)
    positive = check()
    opaque = db.execute("SELECT id,CAST(meta AS BLOB),typeof(meta) FROM plugin_entities WHERE storage_contract IS NULL").fetchall()
    assert opaque and all(kind == 'text' for _, _, kind in opaque)
    db.execute("UPDATE plugin_entities SET meta=CAST(x'FF00' AS TEXT) WHERE storage_contract IS NULL"); db.commit()
    try:
        assert check() == positive
    finally:
        for ident, original, _ in opaque:
            db.execute('UPDATE plugin_entities SET meta=CAST(? AS TEXT) WHERE id=?', (original, ident))
        db.commit()
    def scope_rejected(name, task, marker):
        try:
            task()
        except AssertionError as error:
            assert marker in str(error), (name, str(error))
            cases.append({'case': name, 'rejected': True, 'specificContract': marker})
        else:
            raise AssertionError(name + ' escaped the owner cut proof')
    content = next(native(location[1][0]) for location in rows if location[0] == 'contents')
    db.execute('SAVEPOINT shared_owner')
    db.execute('INSERT INTO cards(content_id,create_time,update_time)VALUES(?,1,1)', (content,))
    scope_rejected('external-sql-holder', check, 'unbound material has a global holder')
    db.execute('ROLLBACK TO shared_owner'); db.execute('RELEASE shared_owner')
    db.execute('SAVEPOINT stale_alias')
    assert db.execute("UPDATE entity_identities SET created_at=created_at+1 WHERE entity_kind='data-table'").rowcount > 0
    scope_rejected('different-birth-alias', check, 'unbound owned material has no declared holder')
    db.execute('ROLLBACK TO stale_alias'); db.execute('RELEASE stale_alias')
    outside = {location: row for location, row in rows.items() if not any(field.get('codec') == 'node-document@3' for field in tables[location[0]]['fields'])}
    assert len(outside) < len(rows)
    scope_rejected('external-retained-node-holder', lambda: check(outside), 'unbound material has a global holder')
    scope_rejected('unanchored-owner-cycle', lambda: check(seeds=set()), 'unbound facts do not follow')
    db.close()
    assert sha(source) == before
    summary = {'passed': True, 'scope': 'private owner cut contracts in an isolated consistent copy', 'positive': positive, 'opaqueUndeclaredBytesNotDecoded': True, 'cases': cases, 'originalSourceUnchanged': True, 'liveReceiverWritten': False}
    (directory / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')
    (root / 'auditor-negative-controls-latest.json').write_text(json.dumps({'directory': str(directory), **summary}, indent=2) + '\n')
    print(json.dumps(summary))
    sys.exit(0)

primary = [row[1] for row in db.execute('PRAGMA table_info(home_panel_layout)') if row[5]]
assert len(primary) == 1
key_column = '"' + primary[0].replace('"', '""') + '"'
ident, original = db.execute('SELECT ' + key_column + ',sort FROM home_panel_layout LIMIT 1').fetchone()
db.execute('UPDATE home_panel_layout SET sort=? WHERE ' + key_column + '=?', (original + 1, ident)); db.commit()
rejected('ordinary-field', 'home_panel_layout.sort:raw')
db.execute('UPDATE home_panel_layout SET sort=? WHERE ' + key_column + '=?', (original, ident)); db.commit()

ident, original = db.execute('SELECT id,content_id FROM cards WHERE content_id IS NOT NULL LIMIT 1').fetchone()
replacement = db.execute('SELECT id FROM contents WHERE id<>? LIMIT 1', (original,)).fetchone()[0]
db.execute('UPDATE cards SET content_id=? WHERE id=?', (replacement, ident)); db.commit()
rejected('required-reference', 'cards.$ref:["content_id"]:raw')
db.execute('UPDATE cards SET content_id=? WHERE id=?', (original, ident)); db.commit()

ident = db.execute('SELECT id FROM white_board_contents WHERE page_key IS NOT NULL LIMIT 1').fetchone()[0]
db.execute("UPDATE white_board_contents SET data=json_set(data,'$.revision',json_extract(data,'$.revision')+1) WHERE id=?", (ident,)); db.commit()
rejected('stale-projection', marker='stale-whiteboard-projection')
db.close()
assert sha(source) == before
summary = {'passed': True, 'scope': 'three deliberate corruptions in a separate consistent owned copy', 'cases': cases, 'originalSourceUnchanged': True, 'liveReceiverWritten': False, 'cloneRetained': True}
(directory / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')
(root / 'auditor-negative-controls-latest.json').write_text(json.dumps({'directory': str(directory), **summary}, indent=2) + '\n')
print(json.dumps(summary))
