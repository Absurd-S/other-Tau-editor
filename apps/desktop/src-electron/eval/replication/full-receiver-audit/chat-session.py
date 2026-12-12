import collections
import hashlib
import json
import sqlite3
import sys
from pathlib import Path
from physical import inspect
from metadata_compare import compare_metadata


root, declarations = map(lambda value: Path(value).resolve(), sys.argv[1:3])
summary = json.loads((root / 'summary.json').read_text())
assert summary['passed'] and summary['actualChatController'] and summary['actualRustStore']
inputs = json.loads((root / 'inputs.json').read_text())
assert inputs and summary['coldPutRequests'] == 0
files = [Path(summary[name]).resolve() for name in ('native', 'desktop', 'oracle')]


def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def open_db(file):
    assert file.is_relative_to(root) and file.is_file() and not file.is_symlink()
    db = sqlite3.connect(file.as_uri() + '?mode=ro', uri=True)
    db.execute('PRAGMA query_only=ON')
    db.execute('BEGIN')
    assert db.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
    assert db.execute('PRAGMA foreign_key_check').fetchall() == []
    return db


before = list(map(sha, files))
dbs = list(map(open_db, files))
metadata = [compare_metadata(files[0], file, root / ('independent-chat-metadata-' + str(index) + '.json')) for index, file in enumerate(files[1:], 1)]
assert metadata[0]['rows'] == metadata[1]['rows']
counts = {'logicalRows': metadata[0]['rows']}
for name, sql in (
    ('events', 'SELECT id,payload FROM replica_events ORDER BY id'),
    ('sessionRecords', 'SELECT id,session_id,material FROM chat_session_records ORDER BY id'),
):
    expected = dbs[0].execute(sql).fetchall()
    assert expected, name
    for db in dbs[1:]:
        assert db.execute(sql).fetchall() == expected, name
    counts[name] = len(expected)
records = {key: json.loads(raw) for key, raw in dbs[0].execute('SELECT id,material FROM chat_session_records')}
replayed = {}
for payload, in dbs[0].execute('SELECT payload FROM replica_events'):
    for mutation in json.loads(payload)['mutations']:
        if mutation['row']['table'] == 'chat_session_records':
            assert mutation['kind'] == 'create'
            fields = mutation['fields']
            key = fields['id']['values'][0]['value']
            assert key not in replayed
            replayed[key] = json.loads(fields['material']['values'][0]['value'])
assert replayed == records, 'immutable record event replay differs'
manifests = {key: json.loads(raw) for key, raw in dbs[0].execute('SELECT id,manifest FROM resource_blobs')}
held = set()
for record in records.values():
    line = record['line']
    if isinstance(line, dict):
        held.add(line['blob'].removeprefix('tau-resource:'))
    else:
        assert len(line.encode()) <= 64 * 1024
    held.update(value.removeprefix('tau-resource:') for value in record['assets'].values())
assert held == manifests.keys(), 'missing or unheld session originals'
resources = {}
resource_files, resource_bytes = 0, 0
for db in dbs:
    assert {key: json.loads(raw) for key, raw in db.execute('SELECT id,manifest FROM resource_blobs')} == manifests
    local = dict(db.execute('SELECT blob_id,file_path FROM resource_local_files'))
    assert local.keys() == manifests.keys()
    for key, manifest in manifests.items():
        path = Path(local[key]).resolve()
        assert path.is_relative_to(root) and not path.is_symlink()
        raw = path.read_bytes()
        assert len(raw) == manifest['size']
        encoded = f"{manifest['format']}:{manifest['version']}\n{manifest['name']}\n{manifest['size']}\n" + ''.join(f"{part['size']}:{part['sha256']}\n" for part in manifest['chunks'])
        assert hashlib.sha256(encoded.encode()).hexdigest() == key == manifest['rootHash']
        offset = 0
        for part in manifest['chunks']:
            value = raw[offset:offset + part['size']]
            assert len(value) == part['size'] and hashlib.sha256(value).hexdigest() == part['sha256'], 'resource chunk checksum differs'
            offset += len(value)
        assert offset == len(raw)
        if key in resources:
            assert resources[key] == raw
        resources[key] = raw
        resource_files += 1
        resource_bytes += len(raw)


def original(record):
    line = record['line']
    return json.loads(line if isinstance(line, str) else resources[line['blob'].removeprefix('tau-resource:')])


def user_inputs(entries):
    texts, images = [], []
    for entry in entries:
        if entry['type'] == 'message' and entry['message']['role'] == 'user':
            content = entry['message']['content']
            texts.append(content if isinstance(content, str) else ''.join(part['text'] for part in content if part['type'] == 'text'))
            if isinstance(content, list):
                images.extend(part['data'] for part in content if part['type'] == 'image')
    return collections.Counter(texts), collections.Counter(images)


entries = {key: record for key, record in records.items() if record['kind'] == 'entry'}
assert len({record['nativeId'] for record in entries.values()}) == len(entries)
for key, record in entries.items():
    raw = original(record)
    assert raw['id'] == record['nativeId']
    assert all(target in entries for target in record['links'].values())
    seen = {key}
    parent = record['parent']
    while parent is not None:
        assert parent in entries and parent not in seen, 'missing or cyclic session parent'
        seen.add(parent)
        parent = entries[parent]['parent']
expected = (
    collections.Counter(['共同输入', *[item['text'] for item in inputs], '冷重开后的移动实际输入']),
    collections.Counter(item['image'].split(',', 1)[1] for item in inputs if item.get('image')),
)
assert user_inputs(map(original, entries.values())) == expected, 'actual input replay differs'
projection_entries = 0
for file in map(Path, summary['sessionFiles']):
    assert file.resolve().is_relative_to(root) and not file.is_symlink()
    lines = [json.loads(line) for line in file.read_text().splitlines() if line.strip()]
    assert lines[0]['type'] == 'session' and lines[0]['id'] == 'conversation'
    physical = {entry['id']: entry for entry in lines[1:]}
    assert len(physical) == len(lines) - 1
    assert user_inputs(physical.values()) == expected
    aliases = {}
    for key, record in entries.items():
        matches = {key, record['nativeId']} & physical.keys()
        assert len(matches) == 1, 'missing or duplicated projected entry'
        aliases[matches.pop()] = key
    for alias, key in aliases.items():
        parent = physical[alias]['parentId']
        visited = set()
        while parent is not None and parent not in aliases:
            assert parent in physical and parent not in visited
            visited.add(parent)
            cursor = physical[parent]
            assert cursor['type'] == 'custom' and cursor['customType'] == 'desktop-leaf' and cursor['data']['reason'] == 'replica'
            parent = cursor['parentId']
        assert aliases.get(parent) == entries[key]['parent'], 'projected branch changed'
        projection_entries += 1
physical = [inspect(files[0], target, declarations) for target in files[1:]]
for result in physical:
    assert not any(result[name] for name in ('differences', 'missingPhysicalRows', 'scalarOrRequiredReferenceFailures', 'codecAndWeakReferenceSemanticAuditPending'))
for db in dbs:
    assert db.execute('SELECT count(*) FROM replica_capture_batches').fetchone()[0] == 0
    assert db.execute('SELECT count(*) FROM replica_publication_pending').fetchone()[0] == 0
    db.close()
assert list(map(sha, files)) == before, 'independent audit wrote a database'
report = {'passed': True, **counts, 'replayedRecords': len(replayed), 'actualUserInputs': sum(expected[0].values()), 'images': sum(expected[1].values()), 'projectionEntries': projection_entries, 'resourceFiles': resource_files, 'resourceBytes': resource_bytes, 'physical': physical, 'databaseSha256Unchanged': before}
(root / 'independent-chat-session-audit.json').write_text(json.dumps(report, indent=2) + '\n')
print(json.dumps({key: value for key, value in report.items() if key != 'physical'}))
