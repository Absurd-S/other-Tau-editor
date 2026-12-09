import hashlib
import json
import subprocess
import zlib
from pathlib import Path


def identity_rows(db):
    text = lambda value: value.decode('utf8') if isinstance(value, bytes) else value
    columns = {text(row[1]) for row in db.execute('PRAGMA table_info(replica_identity)')}
    if 'row_key' not in columns:
        for table, key, birth, local in db.execute('SELECT table_name,global_key,birth,local_key FROM replica_identity'):
            yield text(table), text(key), text(birth), local
        return

    # 使用独立审计的标量解码；不能由引擎读取器替独立对账解开身份。
    from legacy_metadata import Reader
    raw = db.execute("SELECT material FROM replica_reference_basis WHERE id='main'").fetchone()[0]
    material = json.loads(raw)
    basis = material['basis']
    encoded = json.dumps(basis, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
    assert material['version'] == 2 and hashlib.sha256(encoded).hexdigest() == material['sha256'], 'reference-basis-mismatch'
    seed = zlib.crc32(encoded)
    bridge = None

    def sql_key(raw):
        nonlocal bridge
        reader = Reader(raw)
        assert reader.take(2) == b'\xa1\x01', 'unknown-identity-sql-key'
        values = [reader.sql() for _ in range(reader.uint())]
        assert reader.position == len(raw), 'trailing-identity-sql-key'
        if bridge is None:
            module = str(Path(__file__).with_name('metadata.cjs').resolve())
            bridge = subprocess.Popen(
                ['node', '-e', "const {canonical}=require(process.argv[1]);require('readline').createInterface({input:process.stdin}).on('line',line=>process.stdout.write(canonical(JSON.parse(line))+'\\n'));", module],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            )
        bridge.stdin.write(json.dumps(values) + '\n')
        bridge.stdin.flush()
        result = bridge.stdout.readline()
        assert result.endswith('\n'), 'identity-json-canonicalizer-exited'
        return result[:-1]

    try:
        for raw, expected, local in db.execute('SELECT row_key,table_name,local_key FROM replica_identity'):
            assert raw[:2] == b'\xb1\x02' and len(raw) >= 6, 'unknown-reference-format'
            body = raw[:-4]
            assert zlib.crc32(body, seed) == int.from_bytes(raw[-4:], 'big'), 'reference-crc-mismatch'
            reader = Reader(body[2:])

            def value():
                kind = reader.byte()
                if kind == 0:
                    return reader.string()
                if kind == 1:
                    hex_value = reader.take(16).hex()
                    return '-'.join([hex_value[:8], hex_value[8:12], hex_value[12:16], hex_value[16:20], hex_value[20:]])
                if kind == 2:
                    return reader.take(reader.uint()).hex()
                if kind == 3:
                    return sql_key(reader.take(reader.uint()))
                if kind == 4:
                    result = json.loads(reader.string())
                    assert isinstance(result, str), 'invalid-reference-string'
                    return result
                assert kind == 5, 'invalid-reference-text-tag'
                index = reader.uint()
                assert index < len(basis['tables']), 'invalid-reference-table-slot'
                return basis['tables'][index]

            table, key = value(), value()
            birth_kind = reader.byte()
            assert birth_kind in (0, 1), 'invalid-reference-birth-tag'
            birth = value() if birth_kind else basis['sharedBirth']
            assert reader.position == len(reader.data), 'trailing-reference'
            assert table == text(expected), 'reference-table-mismatch'
            if local is not None:
                yield table, key, birth, local
    finally:
        if bridge is not None:
            bridge.stdin.close()
            assert bridge.wait() == 0, 'identity-json-canonicalizer-failed'
