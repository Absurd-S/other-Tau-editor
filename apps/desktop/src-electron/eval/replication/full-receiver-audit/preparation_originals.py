import collections
import hashlib
import json
import sqlite3
import struct
from pathlib import Path


def digest(path):
    result = hashlib.sha256()
    with path.open('rb') as stream:
        for part in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(part)
    return result.hexdigest()


def quote(name):
    return '"' + name.replace('"', '""') + '"'


class PreparationOriginals:
    def __init__(self, manifest, current):
        self.manifest = Path(manifest).resolve()
        material = json.loads(self.manifest.read_text())
        assert set(material) == {'version', 'original', 'prepared'} and material['version'] == 1
        self.hashes = {self.manifest: digest(self.manifest)}
        self.databases = []
        self.generated = collections.Counter()
        self.packets = None
        for kind in ('original', 'prepared'):
            item = material[kind]
            assert set(item) == {'database', 'sha256'}
            path = Path(item['database']).resolve()
            assert path not in self.hashes, 'preparation-witness-inputs-not-distinct'
            assert digest(path) == item['sha256'], 'preparation-witness-file-changed'
            wal = Path(str(path) + '-wal')
            assert not wal.exists() or wal.stat().st_size == 0, 'preparation-witness-has-wal'
            self.hashes[path] = item['sha256']
            db = sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)
            db.execute('PRAGMA query_only=ON')
            db.execute('BEGIN')
            assert db.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
            if self.has_table(db, 'replica_state'):
                assert db.execute('SELECT count(*) FROM replica_state').fetchone()[0] == 0, 'preparation-witness-already-replicated'
            self.databases.append(db)
        self.original, self.prepared = self.databases
        generation = "SELECT value FROM schema_meta WHERE key='local_generation'"
        before = self.prepared.execute(generation).fetchall()
        assert before and before == current.execute(generation).fetchall(), 'preparation-witness-generation-differs'
        assert self.prepared.execute('PRAGMA encoding').fetchall() == current.execute('PRAGMA encoding').fetchall()

    @staticmethod
    def has_table(db, name):
        return db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", (name,)).fetchone() is not None

    def verify_packet(self, table, key, ident, typed):
        if self.packets is None:
            from local_rows import read_local_packets
            self.packets = {}
            for original, name, reason, address, _ in read_local_packets(self.prepared, typed):
                if reason == 'plugin-storage-version':
                    continue
                assert (name, address) not in self.packets
                self.packets[name, address] = original
        assert self.packets.get((table, key)) == ident, (table, 'preserved-packet-differs-from-frozen-preparation')

    def cells(self, table, key, definition, columns, native, require_new=True):
        primary = definition['primaryKey']
        where = ' AND '.join(quote(name) + ' IS ?' for name in primary)
        arguments = tuple(native(value) for value in key)
        if require_new and self.has_table(self.original, table):
            old_columns = {row[1] for row in self.original.execute('PRAGMA table_xinfo(' + quote(table) + ')')}
            assert set(primary) <= old_columns, (table, 'cannot-prove-preparation-row-was-new')
            assert self.original.execute('SELECT 1 FROM ' + quote(table) + ' WHERE ' + where, arguments).fetchone() is None, (table, 'preexisting-unbound-row-lacks-preserved-original')
        prepared_columns = [row[1] for row in self.prepared.execute('PRAGMA table_xinfo(' + quote(table) + ')')]
        assert set(columns) == set(prepared_columns), (table, 'preparation-witness-columns-differ')
        projection = ','.join('typeof(' + quote(name) + '),CASE WHEN typeof(' + quote(name) + ") IN('text','blob')THEN CAST(" + quote(name) + ' AS BLOB)ELSE ' + quote(name) + ' END' for name in columns)
        values = self.prepared.execute('SELECT ' + projection + ' FROM ' + quote(table) + ' WHERE ' + where, arguments).fetchone()
        assert values is not None, (table, 'unbound-row-missing-from-frozen-preparation')
        cells = {}
        for index, name in enumerate(columns):
            kind, value = values[index * 2:index * 2 + 2]
            encoded = b'' if kind == 'null' else struct.pack('>q', value) if kind == 'integer' else struct.pack('>d', value) if kind == 'real' else value
            cells[name] = (kind, encoded)
        if require_new:
            self.generated[table] += 1
        return cells

    def finish(self):
        for db in self.databases:
            db.rollback()
            db.close()
        assert all(digest(path) == expected for path, expected in self.hashes.items()), 'preparation-witness-input-changed'
        return {'inputHashesUnchanged': True, 'generatedRowsByTable': dict(self.generated), 'inputs': [{'file': str(path), 'sha256': value} for path, value in self.hashes.items()]}
