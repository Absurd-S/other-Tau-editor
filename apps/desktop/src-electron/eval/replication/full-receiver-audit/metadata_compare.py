import json
import subprocess
from pathlib import Path


def compare_metadata(source, target, output, *flags):
    script = Path(__file__).with_name('metadata-audit.cjs')
    subprocess.run(['node', str(script), str(source), str(target), str(output), *flags], check=True)
    result = json.loads(Path(output).read_text())
    assert result['passed'] and result['independentReadOnlyMetadata'] and result['inputFilesUnchanged']
    assert result['rows'] and result['identities'] and result['payloads'], 'empty-metadata-audit'
    return result
