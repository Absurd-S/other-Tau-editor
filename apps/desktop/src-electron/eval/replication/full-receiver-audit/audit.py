import hashlib, itertools, json, sqlite3, sys, time
from pathlib import Path
from physical import inspect
from metadata_compare import compare_metadata
root = Path(sys.argv[1]).resolve()
summary = json.loads((root / 'summary.json').read_text())
assert summary['passed'] and summary['sourceUnchanged']
source = Path(summary['source'])
target = Path(summary['target']).resolve()
assert target.is_relative_to(root / 'receiver') and target.is_file() and (not target.is_symlink())

def sha(file):
    h = hashlib.sha256()
    with file.open('rb') as stream:
        for data in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(data)
    return h.hexdigest()

def open_db(file):
    wal = Path(str(file) + '-wal')
    assert not wal.exists() or wal.stat().st_size == 0, 'full-audit-requires-checkpointed-input'
    # 已关闭的验收文件不需要创建 WAL/SHM 辅助文件。
    db = sqlite3.connect(file.as_uri() + '?mode=ro&immutable=1', uri=True)
    db.text_factory = bytes
    db.execute('PRAGMA query_only=ON')
    db.execute('BEGIN')
    assert db.execute('PRAGMA integrity_check').fetchall() == [(b'ok',)]
    assert not db.execute('PRAGMA foreign_key_check').fetchall()
    return db
started = time.monotonic()
before = [sha(source), sha(target)]
left, right = (open_db(source), open_db(target))
metadata = compare_metadata(source, target, root / 'independent-receiver-metadata.json')
counts = {'globalLogicalRows': metadata['rows'], 'globalIdentityBindings': metadata['identities']}
for name, sql in [('events', 'SELECT id,actor,sequence,lamport,payload,equivocated FROM replica_events ORDER BY id'), ('publicationGroups', 'SELECT id,manifest FROM replica_publications ORDER BY id'), ('sessionRecords', 'SELECT id,session_id,material FROM chat_session_records ORDER BY id')]:
    count = 0
    for old, current in itertools.zip_longest(left.execute(sql), right.execute(sql)):
        assert old is not None and old == current, (name, count)
        count += 1
    if name != 'sessionRecords':
        assert count > 0, name
    counts[name] = count
physical = inspect(source, target, sys.argv[2], source_preparation=summary.get('preparationManifest'))
assert not physical['missingPhysicalRows'] and (not physical['scalarOrRequiredReferenceFailures']), physical['scalarOrRequiredReferenceFailures']
assert not physical['differences'] and (not physical['codecAndWeakReferenceSemanticAuditPending']), physical['differences']
(root / 'independent-physical-sql-audit.json').write_text(json.dumps(physical, indent=2) + '\n')
expected_rows = left.execute('SELECT count(*) FROM replica_rows WHERE COALESCE(materialized,baseline) IS NOT NULL').fetchone()[0]
assert expected_rows > 0 and counts['globalLogicalRows'] == expected_rows
assert not right.execute('SELECT event_id FROM replica_outbox').fetchall()
assert right.execute('SELECT count(*) FROM replica_capture_batches').fetchone()[0] == 0
assert right.execute('SELECT count(*) FROM replica_publication_pending').fetchone()[0] == 0
manifests = {key: json.loads(material) for key, material in left.execute('SELECT id,manifest FROM resource_blobs')}
assert manifests == {key: json.loads(material) for key, material in right.execute('SELECT id,manifest FROM resource_blobs')}
excluded = {key for key, in left.execute('SELECT resource_id FROM resource_sync_blacklist WHERE resource_id IS NOT NULL')}
expected = {key: Path(file.decode()) for key, file in left.execute('SELECT blob_id,file_path FROM resource_local_files') if key not in excluded}
actual = {key: Path(file.decode()) for key, file in right.execute('SELECT blob_id,file_path FROM resource_local_files')}
assert actual.keys() == expected.keys()
files = 0
total = 0
parts = 0
for key, original in expected.items():
    file = actual[key]
    assert file.is_relative_to(root / 'receiver') and (not file.is_symlink())
    manifest = manifests[key]
    assert manifest['rootHash'] == key.decode()
    assert file.stat().st_size == original.stat().st_size == manifest['size']
    assert sha(file) == sha(original)
    with file.open('rb') as stream:
        for chunk in manifest['chunks']:
            data = stream.read(chunk['size'])
            assert len(data) == chunk['size'] and hashlib.sha256(data).hexdigest() == chunk['sha256']
            parts += 1
        assert stream.read(1) == b''
    files += 1
    total += file.stat().st_size
assert files > 0 and (not summary['received'].get('dataPuts', summary['received']['puts'])) and (not summary['received']['coldPuts'])
for db in [left, right]:
    db.rollback()
    db.close()
assert before == [sha(source), sha(target)] and before[0] == summary['sourceSha256']
result = {'passed': True, 'readOnlyIndependentAudit': True, 'currentGlobalRowsAndRawVersionsEqual': counts, 'resourceManifestsEqual': len(manifests), 'completeFilesByteEqual': files, 'fileBytes': total, 'fileChunksVerified': parts, 'explicitlyExcludedResourceIds': len(excluded), 'sourceAndReceiverUnchanged': True, 'allPutCalls': 0, 'physicalSqlBoundRows': sum((v['boundRows'] for v in physical['tables'].values())), 'physicalFactSemanticDifferences': 0, 'physicalScalarAndRequiredReferenceFailures': 0, 'preservedLocalReadonlyRows': physical['localReadOnlyOriginals'], 'codecAndWeakReferenceSemanticAuditPending': physical['codecAndWeakReferenceSemanticAuditPending'], 'physicalPhone': False, 'fullBusinessHistoryReplayPending': True, 'seconds': time.monotonic() - started}
import subprocess
subprocess.run(['node', str(Path(__file__).with_name('fields.cjs')), str(source), str(target), str(root / 'independent-field-audit.json'), *(['--require-fields'] if summary.get('largeFieldExpected') else [])], check=True, cwd=Path.cwd())
subprocess.run(['node', str(Path(__file__).with_name('history.cjs')), str(source), str(target), str(root), sys.argv[3], *(['--scope-proof', str(root / 'independent-physical-sql-audit.json')] if summary.get('preparationManifest') else [])], check=True, cwd=Path.cwd())
fields = json.loads((root / 'independent-field-audit.json').read_text())
history = json.loads((root / 'independent-full-history-audit.json').read_text())
assert fields['passed'] and history['passed'] and history['inputFilesUnchanged']
result.update(fullBusinessHistoryReplayPending=False, fieldObjectsVerified=True, fullBusinessHistoryReplayed=True, seconds=time.monotonic() - started)
(root / 'independent-receiver-audit.json').write_text(json.dumps(result, indent=2) + '\n')
print(json.dumps(result))
