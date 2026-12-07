from pathlib import Path
import hashlib
import json
import sqlite3
import subprocess
import sys
import uuid

repo = Path.cwd()
source, target, root, declarations = [Path(value).resolve() for value in sys.argv[1:5]]
manifest = json.loads((root / 'summary.json').read_text()) if (root / 'summary.json').exists() else {}
originals = manifest.get('originals', [])
target_original = manifest.get('originalSource') or (originals[1] if len(originals) > 1 else None)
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
    report = directory / (name + '.json')
    with (directory / (name + '.log')).open('w') as stream:
        result = subprocess.run(
            ['python3', str(Path(__file__).with_name('physical.py')), str(source), str(copy), str(report), str(declarations)] + ([str(target_original)] if target_original else []),
            cwd=repo, stdout=stream, stderr=subprocess.STDOUT, timeout=180,
        )
    assert result.returncode != 0, name + ' corruption escaped the independent physical audit'
    if expected:
        value = json.loads(report.read_text())
        assert value['scalarOrRequiredReferenceFailures'].get(expected, 0) > 0
    if marker:
        assert marker in (directory / (name + '.log')).read_text()
    cases.append({'case': name, 'rejected': True, 'specificContract': expected or marker})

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
