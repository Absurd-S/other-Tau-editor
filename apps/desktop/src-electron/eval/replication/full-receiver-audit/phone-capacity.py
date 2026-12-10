import hashlib, itertools, json, sqlite3, subprocess, sys, time
from pathlib import Path
from physical import inspect
from metadata_compare import compare_metadata

root = Path(sys.argv[1]).resolve()
summary = json.loads((root / 'summary.json').read_text())
assert summary['passed'] and summary['sourceAndPristinePhoneUnchanged']
assert summary['physicalPhoneSnapshot'] and summary['providerConsistentCopy']
assert not summary['livePhoneProviderWritten']
if 'receivePeerPuts' in summary:
    assert summary['receiveDataPuts'] == summary['coldPuts'] == 0
else:
    assert summary['receiveAndColdPuts'] == 0
base = Path.cwd() / 'output/replica-business'
settled_sql = (Path.cwd() / 'packages/db-schema/src/replication/replica-event-settled.sql').read_text()

def owned(value):
    path = Path(value).resolve()
    assert path.is_relative_to(base) and path.is_file()
    return path

def sha(file):
    digest = hashlib.sha256()
    with file.open('rb') as stream:
        for part in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(part)
    return digest.hexdigest()

def open_db(file):
    opened = time.monotonic()
    print(json.dumps({'auditPhase': 'integrity', 'file': file.name, 'outcome': 'start'}), flush=True)
    db = sqlite3.connect(file.as_uri() + '?mode=ro', uri=True)
    db.text_factory = bytes
    db.execute('PRAGMA query_only=ON')
    db.execute('PRAGMA cache_size=-32768')
    db.execute('BEGIN')
    assert db.execute('PRAGMA integrity_check').fetchall() == [(b'ok',)]
    assert not db.execute('PRAGMA foreign_key_check').fetchall()
    print(json.dumps({'auditPhase': 'integrity', 'file': file.name, 'outcome': 'complete', 'seconds': time.monotonic() - opened}), flush=True)
    return db

def captured_batches(db):
    batches, parts, size = 0, 0, 0
    for ident, length, count, digest in db.execute('SELECT id,byte_length,part_count,payload_hash FROM replica_capture_batches ORDER BY id'):
        assert length > 0 and 0 < count <= length, 'invalid-offline-capture-size'
        payload = hashlib.sha256()
        actual_size, actual_parts = 0, 0
        for index, raw, part_digest in db.execute('SELECT part,bytes,sha256 FROM replica_capture_parts WHERE batch_id=? ORDER BY part', (ident,)):
            assert index == actual_parts, 'offline-capture-parts-not-contiguous'
            assert hashlib.sha256(raw).hexdigest() == part_digest.decode(), 'offline-capture-part-checksum'
            payload.update(raw)
            actual_size += len(raw)
            actual_parts += 1
        assert actual_parts == count and actual_size == length, 'offline-capture-size-mismatch'
        assert payload.hexdigest() == digest.decode(), 'offline-capture-payload-checksum'
        batches += 1
        parts += actual_parts
        size += actual_size
    assert db.execute('SELECT count(*) FROM replica_capture_parts').fetchone()[0] == parts, 'orphan-offline-capture-part'
    return {'batches': batches, 'parts': parts, 'bytes': size}

def preserved_phone_queue(before, after):
    events, indexes = 0, 0
    for row in before.execute('SELECT id,actor,sequence,lamport,payload,equivocated FROM replica_events'):
        assert after.execute('SELECT id,actor,sequence,lamport,payload,equivocated FROM replica_events WHERE id=?', (row[0].decode(),)).fetchone() == row, 'offline-event-prefix-lost-or-rewritten'
        events += 1
    for row in before.execute('SELECT event_id FROM replica_outbox'):
        assert after.execute('SELECT event_id FROM replica_outbox WHERE event_id=?', (row[0].decode(),)).fetchone() == row, 'existing-phone-outbox-lost'
        indexes += 1
    assert events and indexes, 'existing-phone-queue-scan-empty'
    return {'events': events, 'outboxIndexes': indexes}

source, target, original, pristine = map(owned, [summary['source'], summary['target'], summary['originalSource'], summary['pristinePhone']])
assert target.is_relative_to(root / 'receiver')
capacity = Path(summary['capacityRoot']).resolve()
assert capacity.is_relative_to(base)
fixture = json.loads((capacity / 'fixture.json').read_text())
sequence = json.loads((capacity / 'device-sequence.json').read_text())
assert sequence['stage'] == 'awaiting-independent-phone-and-peer-audit'
assert sequence['coldPuts'] == sequence['postInputColdPuts'] == sequence['unchangedOriginalObjectPuts'] == 0
assert sequence['finalSql']['actualInputPreserved']
assert Path(sequence['finalSql']['database']).resolve() == Path(summary['phone']).resolve()
assert fixture['sourceSha256'] == summary['originalSourceSha256']
started = time.monotonic()
before = list(map(sha, [source, target, original, pristine]))
assert before[0] == summary['sourceSha256'] and before[2] == fixture['sourceSha256']
assert before[3] == summary['pristinePhoneHash']
left, right, old, relay = map(open_db, [source, target, original, owned(root / 'relay.db')])
peer_uploads, preserved_objects = 0, 0
if 'receivePeerPuts' in summary:
    original_provider_file = owned(capacity / 'objects.db')
    provider_hash = sha(original_provider_file)
    assert provider_hash == summary['providerInputHash']
    original_provider = open_db(original_provider_file)
    original_names = set()
    for name, digest, raw in original_provider.execute('SELECT name,hash,bytes FROM objects'):
        assert relay.execute('SELECT hash,bytes FROM objects WHERE name=?', (name.decode(),)).fetchone() == (digest, raw), 'existing-provider-object-rewritten'
        assert hashlib.sha256(raw).hexdigest() == digest.decode()
        original_names.add(name.decode())
    assert original_names, 'original-provider-scan-empty'
    preserved_objects = len(original_names)
    added = {name.decode() for name, in relay.execute('SELECT name FROM objects')} - original_names
    assert len(set(summary['receivePeerPuts'])) == len(summary['receivePeerPuts'])
    assert added == set(summary['receivePeerPuts']), 'unexpected-provider-object-published'
    source_id, epoch, actor, profile, checkpoint = right.execute('SELECT source_id,epoch,actor_id,profile_hash,checkpoint FROM replica_state').fetchone()
    prefix = 'tau-replica-v1/' + hashlib.sha256(json.dumps([source_id.decode(), epoch.decode()], ensure_ascii=False, separators=(',', ':')).encode()).hexdigest() + '/'
    for name in added:
        digest, raw = relay.execute('SELECT hash,bytes FROM objects WHERE name=?', (name,)).fetchone()
        value = json.loads(raw)
        assert value['format'] == 'tau-replica-peer' and value['version'] == 1 and value['kind'] == 'watermark'
        assert value['source'] == source_id.decode() and value['epoch'] == epoch.decode()
        assert value['actor'] == value['issuer'] == actor.decode()
        assert value['profile'] == profile.decode() and value['checkpoint'] == json.loads(checkpoint)['id']
        assert value['protocolEpoch'] == summary.get('protocolEpoch', 2) and value['schemaRevision'] == summary['schemaRevision']
        assert hashlib.sha256(raw).hexdigest() == digest.decode()
        assert name == prefix + 'peers/' + hashlib.sha256(actor).hexdigest() + '/' + digest.decode() + '.json'
        assert right.execute('SELECT payload,status,actor_id,issuer_id,kind,published FROM replica_peer_records WHERE digest=?', (digest.decode(),)).fetchone() == (raw, b'known', actor, actor, b'watermark', 1)
        for device, position in value['applied'].items():
            assert isinstance(position, str) and str(int(position)) == position and int(position) >= 0
            contiguous = right.execute(f"SELECT count(DISTINCT e.sequence) FROM replica_events e JOIN replica_applications a ON a.event_id=e.id WHERE e.actor=? AND e.sequence<=? AND e.equivocated=0 AND ({settled_sql})=1", (device, int(position))).fetchone()[0]
            assert contiguous == int(position), 'watermark-claims-unapplied-event'
        peer_uploads += 1
    original_provider.rollback()
    original_provider.close()
    assert sha(original_provider_file) == provider_hash
offline_file = owned(json.loads((capacity / 'offline-phone-sql.json').read_text())['database'])
assert offline_file.is_relative_to(Path(sequence['offlineSnapshot']).resolve() / 'audit')
assert fixture['name'] in offline_file.parts, 'offline-snapshot-library-mismatch'
offline_hash = sha(offline_file)
offline = open_db(offline_file)
offline_capture = captured_batches(offline)
assert offline_capture['batches'] > 0, 'new-offline-input-lacks-durable-capture'
marker = '容量验收新增正文 ' + fixture['id']
assert offline.execute('SELECT count(*) FROM cards k JOIN contents c ON c.id=k.content_id WHERE instr(c.content,?)>0', (marker,)).fetchone()[0] == 1, 'offline-input-missing-or-duplicated'
offline_queue = preserved_phone_queue(offline, left)
offline.rollback()
offline.close()
assert sha(offline_file) == offline_hash
counts = {}
input_document = None
remote_events = []
for name, digest, raw in relay.execute("SELECT name,hash,bytes FROM objects WHERE name LIKE '%/events/%.bin'"):
    assert hashlib.sha256(raw).hexdigest() == digest.decode()
    assert name.decode().endswith('/' + digest.decode() + '.bin')
    frame = json.loads(raw)
    if frame.get('kind') == 'publication':
        assert frame['protocol'] == 2 and frame['event']['id'] in frame['group']['events']
        text = raw.decode()
        prefix = '{"event":'
        assert text.startswith(prefix), 'noncanonical-publication-frame'
        event, end = json.JSONDecoder().raw_decode(text, len(prefix))
        assert event == frame['event']
        remote_events.append((text[len(prefix):end].encode(), frame['group']))
    else:
        remote_events.append((raw, None))
assert remote_events, 'empty-provider-event-scan'

def compare(sql, name):
    count = 0
    for a, b in itertools.zip_longest(left.execute(sql), right.execute(sql)):
        assert a is not None and a == b, (name, count)
        count += 1
    assert count, (name, 'empty scan')
    counts[name] = count

# 跨设备本机编号独立；升级保全须与同一手机的原冻结状态核对。
previous_phone = owned(sequence.get('stage6PreviousPhoneDatabase', offline_file))
previous_hash = sha(previous_phone)
previous = open_db(previous_phone)
for sql in ["SELECT source_id,epoch,actor_id FROM replica_state", "SELECT value FROM schema_meta WHERE key='local_generation'"]:
    assert previous.execute(sql).fetchall() == left.execute(sql).fetchall(), 'binding-proof-needs-same-phone-scope'
previous.rollback()
previous.close()
binding_flags = ['--bindings-only', '--preserve-bindings']
if 'stage6PreviousPhoneDatabase' not in sequence:
    binding_flags.append('--subset')
preserved_bindings = compare_metadata(previous_phone, source, root / 'independent-phone-binding-metadata.json', *binding_flags)['identities']
assert sha(previous_phone) == previous_hash

metadata = compare_metadata(source, target, root / 'independent-phone-metadata.json')
counts.update(logicalRows=metadata['rows'], identityBindings=metadata['identities'])
for name, sql in [
    ('events', 'SELECT id,actor,sequence,lamport,payload,equivocated FROM replica_events ORDER BY id'),
    ('publicationGroups', 'SELECT id,manifest FROM replica_publications ORDER BY id'),
    ('sessionRecords', 'SELECT id,session_id,material FROM chat_session_records ORDER BY id'),
    ('resourceManifests', 'SELECT id,manifest FROM resource_blobs ORDER BY id'),
]:
    compare(sql, name)
assert counts['logicalRows'] > 600000
for db in [left, right]:
    for table in ['replica_capture_batches', 'replica_publication_pending']:
        assert db.execute('SELECT count(*) FROM ' + table).fetchone()[0] == 0, table
    assert not db.execute("SELECT 1 FROM replica_inbox WHERE status IN ('invalid','incompatible') LIMIT 1").fetchone()
    assert not db.execute("SELECT 1 FROM replica_applications WHERE status IN ('waiting','conflict') LIMIT 1").fetchone()
    documents = db.execute('SELECT d.document_id FROM cards k JOIN contents c ON c.id=k.content_id JOIN content_documents d ON d.content_id=c.id WHERE instr(c.content,?)>0', ('容量验收新增正文 ' + fixture['id'],)).fetchall()
    assert len(documents) == 1, 'actual-offline-input-missing-or-duplicated'
    if input_document is None:
        input_document = documents[0][0].decode()
    assert documents[0][0].decode() == input_document
    for payload, manifest in db.execute('SELECT e.payload,p.manifest FROM replica_outbox o JOIN replica_events e ON e.id=o.event_id LEFT JOIN replica_publication_members m ON m.event_id=e.id LEFT JOIN replica_publications p ON p.id=m.publication_id'):
        expected_frame = (payload, json.loads(manifest) if manifest else None)
        assert expected_frame in remote_events, 'unconfirmed-outbox-payload-or-group'
old_rows = compare_metadata(original, source, root / 'independent-phone-original-metadata.json', '--subset', '--baseline-only')['rows']
assert old_rows > 600000
for row in old.execute('SELECT id,actor,sequence,lamport,payload,equivocated FROM replica_events'):
    assert left.execute('SELECT id,actor,sequence,lamport,payload,equivocated FROM replica_events WHERE id=?', (row[0].decode(),)).fetchone() == row, 'old-event-lost-or-rewritten'
assert old.execute('SELECT event_id FROM replica_outbox ORDER BY event_id').fetchall() == right.execute('SELECT event_id FROM replica_outbox ORDER BY event_id').fetchall(), 'original-outbox-lost'
physical = inspect(source, target, sys.argv[2], target_original=original)
assert not physical['missingPhysicalRows'] and not physical['scalarOrRequiredReferenceFailures']
assert not physical['differences'] and not physical['codecAndWeakReferenceSemanticAuditPending']
(root / 'independent-phone-physical-audit.json').write_text(json.dumps(physical, indent=2) + '\n')
original_physical = inspect(original, source, sys.argv[2], source_subset=True)
assert not original_physical['missingPhysicalRows'] and not original_physical['scalarOrRequiredReferenceFailures']
assert not original_physical['differences'] and not original_physical['codecAndWeakReferenceSemanticAuditPending']
(root / 'independent-original-phone-physical-audit.json').write_text(json.dumps(original_physical, indent=2) + '\n')
manifests = {key: json.loads(raw) for key, raw in old.execute('SELECT id,manifest FROM resource_blobs')}
assert manifests == {key: json.loads(raw) for key, raw in left.execute('SELECT id,manifest FROM resource_blobs')}
excluded = {key for key, in old.execute('SELECT resource_id FROM resource_sync_blacklist WHERE resource_id IS NOT NULL')}
original_files = {key: owned(path.decode()) for key, path in old.execute('SELECT blob_id,file_path FROM resource_local_files')}
expected = {key: file for key, file in original_files.items() if key not in excluded}
missing = manifests.keys() - expected.keys()
unavailable = {key for key in missing if manifests[key].get('format') == 'tau-resource-unavailable' and manifests[key].get('version') == 1 and manifests[key].get('reason') in ['legacy-original-missing', 'legacy-source-unresolved']}
assert missing <= unavailable | excluded, 'unexplained-missing-original'
files, parts, total = 0, 0, 0
for db in [left, right]:
    all_local = {key: owned(path.decode()) for key, path in db.execute('SELECT blob_id,file_path FROM resource_local_files')}
    local_excluded = all_local.keys() & excluded
    assert local_excluded == (set() if db is left else original_files.keys() & excluded), 'excluded-original-crossed-device-or-was-lost'
    for key in local_excluded:
        assert sha(all_local[key]) == sha(original_files[key]), 'excluded-local-original-changed'
    actual = {key: file for key, file in all_local.items() if key not in excluded}
    assert actual.keys() == expected.keys(), 'resource-local-inventory-differs'
    for key, original_file in expected.items():
        file = actual[key]
        manifest = manifests[key]
        assert manifest['rootHash'] == key.decode()
        assert file.stat().st_size == original_file.stat().st_size == manifest['size']
        assert sha(file) == sha(original_file), 'resource-original-bytes-differ'
        with file.open('rb') as stream:
            for chunk in manifest['chunks']:
                data = stream.read(chunk['size'])
                assert len(data) == chunk['size'] and hashlib.sha256(data).hexdigest() == chunk['sha256']
                parts += 1
            assert stream.read(1) == b''
        files += 1
        total += manifest['size']
assert files > 0
for db in [left, right, old, relay]:
    db.rollback()
    db.close()
assert before == list(map(sha, [source, target, original, pristine]))
input_file = root / 'expected-phone-document-inputs.json'
# 此轮真实操作是新建正文；没有伪造一次编辑来制造归档历史。
input_file.write_text(json.dumps([{'document': input_document, 'text': '容量验收新增正文 ' + fixture['id'], 'currentOnly': True}]) + '\n')
subprocess.run(['node', str(Path(__file__).with_name('history.cjs')), str(source), str(target), str(root), sys.argv[3], str(input_file)], check=True, cwd=Path.cwd())
result = {'passed': True, 'physicalPhoneSnapshot': True, 'independentReadOnlyAudit': True, 'counts': counts, 'preservedOriginalBaselines': old_rows, 'preservedSamePhoneBindings': preserved_bindings, 'offlineDurableCapture': offline_capture, 'preservedPhoneQueue': offline_queue, 'rawResourceFiles': files, 'rawResourceChunks': parts, 'rawResourceBytes': total, 'excludedResources': len(excluded), 'retainedUnavailableResources': len(unavailable), 'resourcesWithoutLocalOriginal': len(missing), 'sourceAndPristinePhoneUnchanged': True, 'actualOfflineInputPresentInBothReplicas': True, 'preservedProviderObjects': preserved_objects, 'initialDeviceWatermarkObjects': peer_uploads, 'coldPuts': 0, 'fullObjectiveComplete': False, 'seconds': time.monotonic() - started}
(root / 'independent-phone-capacity-audit.json').write_text(json.dumps(result, indent=2) + '\n')
print(json.dumps(result))
