import hashlib, itertools, json, sqlite3, sys, time
from pathlib import Path
from identities import identity_rows
from physical import inspect, key as local_key
from metadata_compare import compare_metadata
if not __debug__:
    raise RuntimeError('receiver audit requires assertions')
constructed = sys.argv[4:] == ['--constructed-library']
root = Path(sys.argv[1]).resolve()
if constructed:
    assert root.parent == (Path.cwd() / 'output/replica-business/mobile-full-join').resolve()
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
if constructed:
    fixture_rows = left.execute("SELECT count(*) FROM plugin_kv WHERE plugin_id='fixture.reading'").fetchone()[0]
physical = inspect(source, target, sys.argv[2], source_preparation=summary.get('preparationManifest'))
assert not physical['missingPhysicalRows'] and (not physical['scalarOrRequiredReferenceFailures']), physical['scalarOrRequiredReferenceFailures']
assert not physical['differences'] and (not physical['codecAndWeakReferenceSemanticAuditPending']), physical['differences']
(root / 'independent-physical-sql-audit.json').write_text(json.dumps(physical, indent=2) + '\n')
expected_rows = left.execute('SELECT count(*) FROM replica_rows WHERE COALESCE(materialized,baseline) IS NOT NULL').fetchone()[0]
assert expected_rows > 0 and counts['globalLogicalRows'] == expected_rows
receiver_outbox = {row[0].decode() for row in right.execute('SELECT event_id FROM replica_outbox')}
assert right.execute('SELECT count(*) FROM replica_capture_batches').fetchone()[0] == 0
assert right.execute('SELECT count(*) FROM replica_publication_pending').fetchone()[0] == 0
manifests = {key: json.loads(material) for key, material in left.execute('SELECT id,manifest FROM resource_blobs')}
assert manifests == {key: json.loads(material) for key, material in right.execute('SELECT id,manifest FROM resource_blobs')}
excluded = {key for key, in left.execute('SELECT resource_id FROM resource_sync_blacklist WHERE resource_id IS NOT NULL')}
expected = {key: Path(file.decode()) for key, file in left.execute('SELECT blob_id,file_path FROM resource_local_files') if key not in excluded}
actual = {key: Path(file.decode()) for key, file in right.execute('SELECT blob_id,file_path FROM resource_local_files')}
if 'receiverDailyActorWrite' in summary:
    # 双向用例的接收端也导入一本书，来源按需下载，不能用接收端自身缓存证明字节正确。
    original = root / 'receiver-new-book.txt'
    assert original.read_bytes() == '第一章\nreceiver 原件\n'.encode() * 24000
    [(reference,)] = right.execute("SELECT file_path FROM ebooks WHERE title='protocol one receiver book'")
    assert reference.startswith(b'tau-resource:')
    resource = reference.removeprefix(b'tau-resource:')
    assert resource not in expected and resource not in excluded
    expected[resource] = original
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
data_puts = summary['received'].get('dataPuts', summary['received']['puts'])
receiver_activity_events = 0
receiver_event_ids = set()
if 'receiverDailyActorWrite' in summary:
    date = summary['receiverDailyActorWrite']['date']
    actor = right.execute("SELECT actor_id FROM replica_state WHERE id='main'").fetchone()[0].decode()
    operations = right.execute('SELECT operation_content_type,operation_id FROM operation').fetchall()
    assert sorted(ident for kind, ident in operations if kind == b'replica-acceptance-activity') == [1, 3, 4, 4]
    business = {'resource_blobs', 'content_documents', 'contents', 'content_document_states', 'cards', 'ebooks', 'flashcard_decks', 'flashcards', 'plugin_records'}
    created = {}
    identities = {(table, key, birth): local for table, key, birth, local in identity_rows(right) if table in business}
    expected_count = len(set(operations))
    assert right.execute('SELECT count FROM operation_daily_actor_counts WHERE date=? AND actor_id=?', (date, actor)).fetchone() == (expected_count,)
    for ident, payload in right.execute('SELECT id,payload FROM replica_events WHERE actor=?', (actor,)):
        event = json.loads(payload)
        receiver_event_ids.add(ident.decode())
        assert event['actor'] == actor and event['mutations'], 'receiver-event-owner-differs'
        for mutation in event['mutations']:
            row = mutation['row']
            table = row['table']
            if table != 'operation_daily_actor_counts':
                assert table in business and table not in created and mutation['kind'] == 'create', 'receiver-republished-original-facts'
                local = identities[table, row['key'], row['birth']]
                assert right.execute('SELECT r.baseline IS NULL FROM replica_identity i JOIN replica_rows r USING(id) WHERE i.table_name=? AND i.local_key=?', (table, local)).fetchall() == [(1,)], 'receiver-republished-baseline'
                created[table] = local_key(local)
                continue
            assert mutation['row']['birth'] == 'keyed', 'receiver-activity-identity-is-not-natural'
            entries = json.loads(mutation['row']['key'])
            assert len(entries) == len(dict(entries)), 'receiver-activity-key-has-duplicate-columns'
            assert dict(entries) == {name: {'kind': 'values', 'values': [{'kind': 'text', 'value': value}]} for name, value in [('date', date), ('actor_id', actor)]}, 'receiver-wrote-another-actor-bucket'
        if any(m['row']['table'] == 'operation_daily_actor_counts' for m in event['mutations']):
            receiver_activity_events += 1
    assert set(created) == business and created['resource_blobs'] == (('text', resource),)
    details = sorted((kind, ident) for kind, ident in operations if kind != b'replica-acceptance-activity')
    assert details == [(kind, created[table][0][1]) for kind, table in [(b'card', 'cards'), (b'content', 'contents'), (b'ebook', 'ebooks')]], 'receiver-got-foreign-operation-details'
    assert receiver_activity_events > 0 and data_puts == len(receiver_event_ids), 'receiver-data-publishes-differ-from-owned-events'
    assert receiver_outbox <= receiver_event_ids, 'receiver-queued-foreign-events'
else:
    assert not data_puts and not receiver_outbox
assert files > 0 and not summary['received']['coldPuts']
for db in [left, right]:
    db.rollback()
    db.close()
assert before == [sha(source), sha(target)] and before[0] == summary['sourceSha256']
result = {'passed': True, 'readOnlyIndependentAudit': True, 'currentGlobalRowsAndRawVersionsEqual': counts, 'resourceManifestsEqual': len(manifests), 'completeFilesByteEqual': files, 'fileBytes': total, 'fileChunksVerified': parts, 'explicitlyExcludedResourceIds': len(excluded), 'sourceAndReceiverUnchanged': True, 'allPutCalls': 0, 'physicalSqlBoundRows': sum((v['boundRows'] for v in physical['tables'].values())), 'physicalFactSemanticDifferences': 0, 'physicalScalarAndRequiredReferenceFailures': 0, 'preservedLocalReadonlyRows': physical['localReadOnlyOriginals'], 'codecAndWeakReferenceSemanticAuditPending': physical['codecAndWeakReferenceSemanticAuditPending'], 'physicalPhone': False, 'fullBusinessHistoryReplayPending': True, 'seconds': time.monotonic() - started}
result['receiverOwnedActivityEventsVerified'] = receiver_activity_events
import subprocess
subprocess.run(['node', str(Path(__file__).with_name('fields.cjs')), str(source), str(target), str(root / 'independent-field-audit.json'), *(['--require-fields'] if summary.get('largeFieldExpected') else [])], check=True, cwd=Path.cwd())
history_scope = ['--scope-proof', str(root / 'independent-physical-sql-audit.json')]
if constructed:
    # 合成库的大头是插件阅读记录，正文和版本按独立物理清单逐一核对。
    assert fixture_rows > 600000 and fixture_rows == physical['tables']['plugin_kv']['boundRows']
    assert physical['tables']['content_history_versions']['boundRows'] > 0
    history_scope.append('--constructed-library')
    result['constructedPluginRows'] = fixture_rows
else:
    assert not sys.argv[4:], 'unknown-receiver-scope'
    if not summary.get('preparationManifest'):
        history_scope = []
subprocess.run(['node', str(Path(__file__).with_name('history.cjs')), str(source), str(target), str(root), sys.argv[3], *history_scope], check=True, cwd=Path.cwd())
fields = json.loads((root / 'independent-field-audit.json').read_text())
history = json.loads((root / 'independent-full-history-audit.json').read_text())
assert fields['passed'] and history['passed'] and history['inputFilesUnchanged']
result.update(fullBusinessHistoryReplayPending=False, fieldObjectsVerified=True, fullBusinessHistoryReplayed=True, seconds=time.monotonic() - started)
proof = root / 'independent-receiver-audit.json'
proof.write_text(json.dumps(result, indent=2) + '\n')
if constructed:
    assert summary['relayInputUnchanged'] and summary['resources']['rawBytesEqual']
    assert summary['received']['puts'] == [] and summary['received']['coldPuts'] == []
    assert summary['logicalState']['rows'] == counts['globalLogicalRows']
    assert summary['resources']['files'] == files and summary['resources']['bytes'] == total
    assert before == [sha(source), sha(target)]
    receipt = {
        'source': str(source), 'target': str(target),
        'sourceSha256': before[0], 'targetSha256': before[1],
        'independentDataIntegrityPassed': result['passed'],
        'originalRunnerPassed': summary['passed'],
        'proof': str(proof), 'proofSha256': sha(proof)
    }
    (root / 'independent-completed-transfer-receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
print(json.dumps(result))
