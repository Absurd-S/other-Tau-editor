import hashlib
import json
import sqlite3
import struct
import subprocess
import sys
from pathlib import Path
from local_rows import read_local_packets
from physical import inspect, typed, native


root, declarations, support = [Path(value).resolve() for value in sys.argv[1:4]]
summary = json.loads((root / 'summary.json').read_text())
assert summary['passed'] and not summary['physicalPhone'] and not summary['fullRealUserLibrary']
fixture = json.loads((root / 'fixture.json').read_text())
plugin = fixture['pluginId']
source, target = root / 'final-source.db', root / 'final-native.db'
sha = lambda file: hashlib.sha256(file.read_bytes()).hexdigest()
before = [sha(file) for file in (source, target)]


def open_db(file):
    db = sqlite3.connect(file.as_uri() + '?mode=ro', uri=True)
    db.execute('PRAGMA query_only=ON')
    assert db.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
    assert db.execute('PRAGMA foreign_key_check').fetchall() == []
    return db


def records(db):
    return db.execute('SELECT id,CAST(data AS BLOB),CAST(storage_contract AS BLOB) FROM plugin_records WHERE plugin_id=? ORDER BY id', (plugin,)).fetchall()


physical = inspect(target, source, declarations)
assert not physical['differences'] and not physical['scalarOrRequiredReferenceFailures'] and not physical['missingPhysicalRows']
(root / 'independent-sdk-physical.json').write_text(json.dumps(physical, indent=2) + '\n')
dbs = [open_db(file) for file in (source, target)]
old = open_db(root / 'disabled-native.db')
rejected = open_db(root / 'rejected-native.db')
assert records(old) == records(rejected), 'failed migration changed original bytes'
for table in ('replica_events', 'local_recovery_records', 'local_recovery_record_parts'):
    assert old.execute('SELECT * FROM ' + table + ' ORDER BY 1').fetchall() == rejected.execute('SELECT * FROM ' + table + ' ORDER BY 1').fetchall(), ('failed migration committed', table)
assert len(records(old)) == summary['records'] > 1
packets = list(read_local_packets(dbs[1], typed))
assert len(packets) == len(records(old)), 'missing or extra migration original packets'
quote = lambda name: '"' + name.replace('"', '""') + '"'
for ident, table, reason, key, cells in packets:
    assert table == 'plugin_records' and reason == 'plugin-storage-version'
    assert len(key) == 1
    row_id = native(key[0])
    assert old.execute('SELECT plugin_id FROM plugin_records WHERE id=?', (row_id,)).fetchone() == (plugin,)
    columns = [row[1] for row in old.execute('PRAGMA table_xinfo(plugin_records)')]
    assert set(cells) == set(columns), 'migration original omitted a column'
    for name, (kind, raw) in cells.items():
        value = old.execute('SELECT typeof(' + quote(name) + '),CASE WHEN typeof(' + quote(name) + ") IN ('text','blob') THEN CAST(" + quote(name) + ' AS BLOB) ELSE ' + quote(name) + ' END FROM plugin_records WHERE id=?', (row_id,)).fetchone()
        actual_kind, actual = value
        encoded = b'' if kind == 'null' else struct.pack('>q', actual) if kind == 'integer' else struct.pack('>d', actual) if kind == 'real' else actual
        assert actual_kind == kind and encoded == raw, (row_id, name, 'migration original value or SQLite type changed')

for db in dbs:
    values = records(db)
    assert len(values) == len(records(old))
    for ident, data, contract in values:
        value = json.loads(data)
        assert value['renamed'] == 'SDK桌面新版 ' + ident and 'opaqueOld' not in value
        assert json.loads(contract)['version'] == 2
    for table, columns in [('replica_events', 'id,payload'), ('replica_publication_pending', '*'), ('replica_capture_batches', '*')]:
        assert db.execute('SELECT ' + columns + ' FROM ' + table + ' ORDER BY 1').fetchall() == dbs[0].execute('SELECT ' + columns + ' FROM ' + table + ' ORDER BY 1').fetchall(), table
    assert db.execute('SELECT count(*) FROM replica_capture_batches').fetchone() == (0,)
    assert db.execute('SELECT count(*) FROM replica_publication_pending').fetchone() == (0,)

inputs = []
for label in ('SDK起点正文', 'SDK桌面并发卡片', 'SDK移动端并发卡片'):
    text = label + ' ' + plugin
    rows = dbs[0].execute('SELECT d.document_id FROM content_documents d JOIN contents c ON c.id=d.content_id WHERE instr(c.content,?)>0', (text,)).fetchall()
    assert len(rows) == 1, ('missing actual creation input', label)
    inputs.append({'document': rows[0][0], 'text': text, 'currentOnly': True})
expected = root / 'independent-sdk-document-inputs.json'
expected.write_text(json.dumps(inputs, ensure_ascii=False, indent=2) + '\n')
for db in [*dbs, old, rejected]:
    db.close()
history = root / 'independent-sdk-history'
history.mkdir(exist_ok=True)
subprocess.run(['node', str(Path(__file__).with_name('history.cjs')), str(source), str(target), str(history), str(support), str(expected), '--explicit-input-only'], cwd=Path.cwd(), check=True)
assert before == [sha(file) for file in (source, target)], 'independent auditor wrote a live input'
report = {'passed': True, 'readOnlyIndependentAudit': True, 'physicalPhone': False, 'fullRealUserLibrary': False, 'migrationOriginalRowsAndAllColumnBytes': len(packets), 'failedMigrationPreserved': True, 'currentRecordsPerReplica': summary['records'], 'actualCreationInputs': len(inputs), 'allPhysicalPolicies': True, 'eventsRawBytesEqual': True}
(root / 'independent-sdk-summary.json').write_text(json.dumps(report, indent=2) + '\n')
print(json.dumps(report))
