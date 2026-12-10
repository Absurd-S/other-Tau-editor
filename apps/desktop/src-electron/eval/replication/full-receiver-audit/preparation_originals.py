import collections
import hashlib
import json
import re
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
        baseline = material.get('version') == 2
        assert set(material) == ({'version', 'original', 'prepared', 'baselineProof'} if baseline else {'version', 'original', 'prepared'})
        assert material['version'] in (1, 2)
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
                if not baseline or kind == 'original':
                    assert db.execute('SELECT count(*) FROM replica_state').fetchone()[0] == 0, 'preparation-witness-already-replicated'
            self.databases.append(db)
        self.original, self.prepared = self.databases
        if baseline:
            witness = material['baselineProof']
            assert set(witness) == {'report', 'sha256'}
            proof_file = Path(witness['report']).resolve()
            assert proof_file not in self.hashes and digest(proof_file) == witness['sha256']
            self.hashes[proof_file] = witness['sha256']
            proof = json.loads(proof_file.read_text())
            assert proof['passed'] and proof['ordinaryPreparationComplete'] and proof['sourceBaselineValidated'] and proof['sourceUnchanged']
            assert proof['preparedDatabaseSha256'] == material['prepared']['sha256']
            assert proof['frozenSourceSha256'] == material['original']['sha256']
            assert Path(proof['preparedRoot']).resolve() / 'full-source.db' == Path(material['prepared']['database']).resolve()
            formal = proof['formalHost']
            assert formal['registrationActivated'] and formal['actorAndEpochPreserved'] and formal['coldReopenNewEvents'] == 0
            state = 'SELECT source_id,epoch,profile_hash,actor_id FROM replica_state ORDER BY id'
            before = self.prepared.execute(state).fetchall()
            assert len(before) == 1 and before == current.execute(state).fetchall(), 'frozen-baseline-anchor-differs'
            assert before[0][2] == proof['sourceProfile']
            headers = [json.loads(db.execute('SELECT checkpoint FROM replica_state').fetchone()[0]) for db in (self.prepared, current)]
            receipts = [header.pop('publicationReceipt', None) for header in headers]
            assert headers[0] == headers[1], 'frozen-baseline-checkpoint-differs'
            if receipts[0] is not None:
                assert receipts[0] == receipts[1], 'frozen-baseline-publication-receipt-differs'
            if receipts[1] is not None:
                receipt = receipts[1]
                assert set(receipt) == {'version', 'headerHash', 'manifestHash', 'prefixHash', 'rowCount'} and receipt['version'] == 1
                assert all(re.fullmatch('[a-f0-9]{64}', receipt[key]) for key in ('headerHash', 'manifestHash', 'prefixHash'))
                raw = json.dumps(headers[0], ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
                assert hashlib.sha256(raw).hexdigest() == receipt['headerHash'] and receipt['rowCount'] == proof['baselineRows']
            events = 0
            for ident, payload in self.prepared.execute('SELECT id,payload FROM replica_events ORDER BY id'):
                assert current.execute('SELECT payload FROM replica_events WHERE id=?', (ident,)).fetchall() == [(payload,)], 'frozen-baseline-event-changed'
                events += 1
            assert events > 0 and events == formal['transferredEvents'], 'frozen-baseline-event-inventory-differs'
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
