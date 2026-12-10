import json
import subprocess
import time
from pathlib import Path


def compare_metadata(source, target, output, *flags):
    script = Path(__file__).with_name('metadata-audit.cjs')
    started = time.monotonic()
    print(json.dumps({'auditPhase': 'metadata', 'flags': flags, 'outcome': 'start'}), flush=True)
    subprocess.run(['node', str(script), str(source), str(target), str(output), *flags], check=True)
    result = json.loads(Path(output).read_text())
    assert result['passed'] and result['independentReadOnlyMetadata'] and result['inputFilesUnchanged']
    assert result['identities'], 'empty-identity-audit'
    if '--bindings-only' in flags:
        assert result['bindingsOnly'] and result['rows'] == result['payloads'] == 0
    else:
        assert result['rows'] and result['payloads'] and not result.get('bindingsOnly'), 'empty-metadata-audit'
    print(json.dumps({'auditPhase': 'metadata', 'flags': flags, 'outcome': 'complete', 'identities': result['identities'], 'rows': result['rows'], 'seconds': time.monotonic() - started}), flush=True)
    return result
