from pathlib import Path
import argparse, hashlib, json, os, plistlib, re, subprocess, time

parser = argparse.ArgumentParser()
parser.add_argument('--case', required=True)
parser.add_argument('--label', required=True)
parser.add_argument('--target', choices=['aarch64', 'aarch64-sim'], default='aarch64-sim')
parser.add_argument('--frontend-only', action='store_true')
parser.add_argument('--frontend-built', action='store_true')
options = parser.parse_args()
repo = Path.cwd().resolve()
case = Path(options.case).resolve()
assert (repo / 'apps/mobile/src-tauri/Cargo.toml').is_file()
assert case.is_relative_to(repo / 'output/replica-business') and case.is_dir()
assert re.fullmatch('[a-z0-9-]+', options.label)
input = json.loads((case / 'app-input.json').read_text())
assert input['kind'] in ['capacity', 'sdk']
sources = Path(input['sources']).resolve()
assert sources.is_file() and sources.is_relative_to(repo / 'output/replica-business')
started = time.monotonic()
input_files = [repo / 'apps/mobile/vite.config.ts', *sorted((repo / 'apps/mobile/validation/host').glob('*.ts'))]
input_hashes = {str(path.relative_to(repo)): hashlib.sha256(path.read_bytes()).hexdigest() for path in input_files}
env = dict(os.environ)
env.update(TAURI_ENV_PLATFORM='ios', TAU_MOBILE_ENABLE_AI='0',
           TAU_PLUGIN_VALIDATION_SUITE='replication-application',
           TAU_REPLICA_APPLICATION_CAPACITY='1' if input['kind'] == 'capacity' else '0',
           TAU_REPLICA_APPLICATION_PLUGIN_SDK='1' if input['kind'] == 'sdk' else '0',
           TAU_REPLICA_APPLICATION_MEDIA='0', TAU_REPLICA_APPLICATION_URL=input['origin'],
           TAU_PLUGIN_VALIDATION_SOURCES=str(sources))
site = case / 'site'
config = case / 'tauri.acceptance.conf.json'
config.write_text(json.dumps({'identifier': 'com.txiong.tau-replica-acceptance', 'build': {
    'beforeBuildCommand': '', 'frontendDist': str(site)}}) + '\n')

def run(arguments, label, timeout=900):
    with (case / (options.label + '-' + label + '.log')).open('w') as output:
        subprocess.run(arguments, cwd=repo, env=env, stdout=output,
                       stderr=subprocess.STDOUT, timeout=timeout, check=True)

if not options.frontend_built:
    run(['pnpm', '--filter', 'mobile', 'exec', 'tsc', '--noEmit'], 'types')
    run(['pnpm', '--filter', 'mobile', 'exec', 'vite', 'build', '--mode', 'plugin-validation',
         '--outDir', str(site)], 'frontend')
if options.frontend_only:
    print('Dedicated acceptance frontend built; device unchanged', flush=True)
    raise SystemExit(0)

project = repo / 'apps/mobile/src-tauri/gen/apple/Tau.xcodeproj/project.pbxproj'
info = repo / 'apps/mobile/src-tauri/gen/apple/Tau_iOS/Info.plist'
project_bytes, info_bytes = project.read_bytes(), info.read_bytes()
try:
    text = project_bytes.decode()
    assert text.count('PRODUCT_BUNDLE_IDENTIFIER = "com.txiong.tau-mobile";') + text.count('PRODUCT_BUNDLE_IDENTIFIER = com.txiong.tau-mobile;') == 2
    text = text.replace('com.txiong.tau-mobile;', 'com.txiong.tau-replica-acceptance;').replace('"com.txiong.tau-mobile";', '"com.txiong.tau-replica-acceptance";')
    lines = []
    for line in text.splitlines():
        if any(key in line for key in ['CODE_SIGN_STYLE =', 'PROVISIONING_PROFILE_SPECIFIER', 'SDK_STAT_CACHE_ENABLE', 'CODE_SIGN_IDENTITY']):
            continue
        lines.append(line)
        if 'DEVELOPMENT_TEAM =' in line:
            identity = '-' if options.target == 'aarch64-sim' else 'Apple Development'
            lines.extend(['\t\t\t\tCODE_SIGN_STYLE = Automatic;', f'\t\t\t\tCODE_SIGN_IDENTITY = "{identity}";', '\t\t\t\tSDK_STAT_CACHE_ENABLE = NO;'])
    project.write_text('\n'.join(lines) + '\n')
    value = plistlib.loads(info_bytes)
    value['CFBundleDisplayName'] = 'Tau Sync Test'
    value['NSLocalNetworkUsageDescription'] = '隔离同步验收使用本地网络'
    value['NSAppTransportSecurity'] = {'NSAllowsLocalNetworking': True, 'NSAllowsArbitraryLoads': True, 'NSAllowsArbitraryLoadsInWebContent': True}
    info.write_bytes(plistlib.dumps(value))
    arguments = ['pnpm', '--filter', 'mobile', 'exec', 'tauri', 'ios', 'build', '--config', str(config),
                 '--target', options.target, '--debug', '--features', 'reqwest/system-proxy', '--archive-only', '--ci']
    run(arguments, 'native')
finally:
    project.write_bytes(project_bytes)
    info.write_bytes(info_bytes)

(case / (options.label + '-build.json')).write_text(json.dumps({
    'passed': True, 'target': options.target, 'kind': input['kind'],
    'seconds': time.monotonic() - started,
    'head': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=repo, text=True).strip(),
    'worktreeChanges': subprocess.check_output(['git', 'diff', '--name-only'], cwd=repo, text=True).splitlines(),
    'productionProjectRestored': True, 'productionInfoRestored': True,
    'validationInputDigests': input_hashes,
    'frontendDigests': {str(path.relative_to(site)): hashlib.sha256(path.read_bytes()).hexdigest() for path in site.rglob('*') if path.is_file()},
    'signing': 'Xcode Sign to Run Locally' if options.target == 'aarch64-sim' else 'Apple Development'}, indent=2) + '\n')
print('Dedicated acceptance app built; production project restored', flush=True)
