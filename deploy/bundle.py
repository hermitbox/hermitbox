# SPDX-License-Identifier: AGPL-3.0-only
"""Pack the release image's programs and runtime closure for ordinary Linux users.

This runs only in the pinned image build; it does not provision the destination host,
sign artifacts, install packages, or replace sandbox confinement with a root filesystem.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile


# Each machine the release is built for, as `uname -m` names it: the release's name for it, its
# Debian multiarch triplet and its glibc dynamic loader.
MACHINES = {
    'x86_64': ('x64', 'x86_64-linux-gnu', 'ld-linux-x86-64.so.2'),
    'aarch64': ('arm64', 'aarch64-linux-gnu', 'ld-linux-aarch64.so.1'),
}
MACHINE = platform.machine()
RELEASE, TRIPLET, LOADER = MACHINES[MACHINE]


def command(*args, **options):
    return subprocess.check_output(args, text=True, **options).strip()


class Bundle:
    def __init__(self, root):
        self.root = root
        self.libraries = root / 'lib'
        self.libraries.mkdir(parents=True, exist_ok=True)
        self.packages = set()
        self.copied_libs = set()
        self.checked_owners = set()

    def library(self, path):
        source = Path(path)
        key = str(source)
        if key in self.copied_libs:
            return
        self.copied_libs.add(key)
        shutil.copy2(source, self.libraries / source.name, follow_symlinks=True)
        self.owner(source)

    def owner(self, source):
        key = str(source)
        if key in self.checked_owners:
            return
        self.checked_owners.add(key)
        for candidate in [source, source.resolve()]:
            found = subprocess.run(['dpkg-query', '-S', str(candidate)], text=True,
                                   capture_output=True, check=False)
            owners = set()
            for line in found.stdout.splitlines():
                # Debian Policy 5.6.1 package names, optionally qualified by architecture.
                # dpkg-query also emits diversion diagnostics; those are not owner records.
                for owner in line.rsplit(': ', 1)[0].split(', '):
                    if re.fullmatch(r'[a-z0-9][a-z0-9+.-]*(?::[a-z0-9-]+)?', owner):
                        owners.add(owner)
            self.packages.update(owners)
            if owners:
                break

    def closure(self, binary):
        shipped = (self.root / 'postgres/lib').resolve()
        result = subprocess.run(['ldd', str(binary)], text=True, capture_output=True,
                                env={**os.environ, 'LD_LIBRARY_PATH': str(shipped)},
                                check=False)
        if 'not found' in result.stdout:
            raise RuntimeError(f'Incomplete runtime closure for {binary}: {result.stdout}')
        for path in re.findall(r'(?:=>\s*|^\s*)(/[^\s]+)', result.stdout, re.M):
            # The PostgreSQL archive's own libraries stay in postgres/lib, first on the wrappers'
            # library path, beside their notices (postgres/dependency-notices); a copy in lib/
            # would reach the bootstrap archive without them.
            if not Path(path).resolve().is_relative_to(shipped):
                self.library(path)

    def executable(self, source, target, postgres=False):
        self.owner(Path(source))
        target = self.root / target
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        with Path(source).open('rb') as stream:
            executable_format = stream.read(4)
        if executable_format != b'\x7fELF':
            return
        # ELF gABI PT_INTERP is the interpreter header. A static PIE can still have
        # DYNAMIC and make ldd exit successfully; it must retain direct kernel exec.
        headers = command('readelf', '--program-headers', '--wide', str(target))
        if not re.search(r'^\s*INTERP\s', headers, re.M):
            return
        self.closure(target)
        target.rename(str(target) + '.real')
        parent = '../..' if postgres else '..'
        preload = '''if [ -n "${NSS_WRAPPER_PASSWD:-}" ]; then
  exec "$bundle/lib/''' + LOADER + '''" --library-path "$bundle/postgres/lib:$bundle/lib" --preload "$bundle/lib/libnss_wrapper.so" --argv0 "$0" "$0.real" "$@"
fi
''' if postgres else ''
        target.write_text('''#!/bin/sh
set -eu
bundle=$(CDPATH= cd -- "$(dirname -- "$0")/''' + parent + '''" && pwd)
export HERMITBOX_BUNDLE_DIR="$bundle"
export HERMITBOX_ASSET_DIR="${HERMITBOX_ASSET_DIR:-$bundle/control}"
''' + preload + '''exec "$bundle/lib/''' + LOADER + '''" --library-path "$bundle/postgres/lib:$bundle/lib" --argv0 "$0" "$0.real" "$@"
''')
        target.chmod(0o755)

    def notices(self):
        directory = self.root / 'licenses/runtime'
        directory.mkdir(parents=True, exist_ok=True)
        packages = sorted(self.packages)
        for package in packages:
            name = package.split(':')[0]
            copyright_file = Path('/usr/share/doc') / name / 'copyright'
            if not copyright_file.exists():
                raise RuntimeError(f'Missing runtime copyright: {package}')
            shutil.copy2(copyright_file, directory / (name + '.txt'))
        inventory = []
        if packages:
            output = command(
                'dpkg-query',
                '-W',
                '-f=${binary:Package} ${Version} ${source:Package} ${source:Version}\n',
                *packages,
            )
            inventory = sorted(line for line in output.splitlines() if line)
        (directory / 'packages.txt').write_text('\n'.join(inventory) + ('\n' if inventory else ''))
        (directory / 'SOURCES.txt').write_text('Unmodified Debian runtime programs/libraries.\n'
            'Exact source package names and versions are in packages.txt.\n'
            'Corresponding source: https://sources.debian.org/ and https://snapshot.debian.org/\n')


def postgres_for(pins):
    """The PostgreSQL pin for this machine: the file's own fields for x86_64, its entry otherwise."""
    machine = pins.get('machines', {}).get(MACHINE, {})
    if MACHINE != 'x86_64' and not machine:
        raise RuntimeError(f'deploy/postgresql.json pins no PostgreSQL for {MACHINE}')
    # An entry replaces the archive's fields; the x86_64 asset's API address isn't its own.
    dropped = {'machines'} | ({'apiUrl'} - machine.keys() if machine else set())
    return {key: value for key, value in {**pins, **machine}.items() if key not in dropped}


def postgres(bundle, specification):
    with tempfile.TemporaryDirectory() as temporary:
        archive = Path(temporary) / 'postgres.tar.gz'
        subprocess.run(['curl', '--proto', '=https', '--proto-redir', '=https', '--fail',
                        '--location', '--retry', '12', '--retry-delay', '2',
                        '--retry-max-time', '180', '--connect-timeout', '15',
                        '--max-time', '60', specification['url'], '-o', str(archive)], check=True)
        if hashlib.sha256(archive.read_bytes()).hexdigest() != specification['sha256']:
            raise RuntimeError('PostgreSQL archive digest mismatch')
        extracted = Path(temporary) / 'extracted'
        with tarfile.open(archive) as package:
            package.extractall(extracted, filter='data')
        directories = list(extracted.iterdir())
        if len(directories) != 1 or not directories[0].is_dir():
            raise RuntimeError('Unexpected PostgreSQL archive layout')
        shutil.copytree(directories[0], bundle.root / 'postgres')
    for binary in list((bundle.root / 'postgres/bin').iterdir()):
        original = binary.with_suffix('.original')
        binary.rename(original)
        bundle.executable(original, binary.relative_to(bundle.root), postgres=True)
        original.unlink()


def pack(root, output, compress_level=None):
    if compress_level is None:
        compress_level = 1 if os.environ.get('HERMITBOX_BUNDLE_FAST_GZIP') == '1' else 6
    entries = []
    for path in sorted(root.rglob('*')):
        # The installer admits only files and directories (cli/src/bundle-install.ts).
        if path.is_symlink() or not (path.is_file() or path.is_dir()):
            raise RuntimeError(f'A host bundle holds only files and directories: {path}')
        entries.append(path)

    def _write(archive):
        for path in entries:
            info = archive.gettarinfo(str(path), str(path.relative_to(root)))
            info.uid = info.gid = info.mtime = 0
            info.uname = info.gname = ''
            if info.isfile():
                with path.open('rb') as stream:
                    archive.addfile(info, stream)
            else:
                archive.addfile(info)

    output = Path(output)
    tmp_output = output.with_name(f'.{output.name}.tmp.{os.getpid()}')
    pigz = shutil.which('pigz')
    try:
        if pigz:
            with tmp_output.open('wb') as raw_out:
                with subprocess.Popen(
                    [pigz, f'-{compress_level}', '-n', '-c'],
                    stdin=subprocess.PIPE,
                    stdout=raw_out,
                ) as proc:
                    assert proc.stdin is not None
                    try:
                        with tarfile.open(fileobj=proc.stdin, mode='w|') as archive:
                            _write(archive)
                    finally:
                        proc.stdin.close()
                    code = proc.wait()
                    if code != 0:
                        raise subprocess.CalledProcessError(code, proc.args)
        else:
            with tmp_output.open('wb') as raw_out:
                with gzip.GzipFile(
                    filename='',
                    fileobj=raw_out,
                    mode='wb',
                    mtime=0,
                    compresslevel=compress_level,
                ) as gz_out:
                    with tarfile.open(fileobj=gz_out, mode='w|') as archive:
                        _write(archive)
        os.replace(tmp_output, output)
    except Exception:
        tmp_output.unlink(missing_ok=True)
        raise


def stage_bundle(bundle_dir: Path):
    bundle = Bundle(bundle_dir)
    specification = postgres_for(json.loads(Path('/source/deploy/postgresql.json').read_text()))
    postgres(bundle, specification)
    for source, target in [('/hermitboxd', 'hermitboxd'),
            ('/usr/local/lib/hermitbox/hermitbox-agent', 'hermitbox-agent'),
            ('/usr/local/bin/hermitbox', 'hermitbox'),
            ('/opt/hermitbox/hermitbox-control', 'hermitbox-control'),
            ('/opt/hermitbox/hermitbox-edge', 'hermitbox-edge'),
            ('/opt/hermitbox/hermitbox-image', 'hermitbox-image'),
            ('/usr/local/bin/rustfs', 'rustfs'),
            ('/usr/bin/setpriv', 'setpriv'),
            ('/usr/sbin/nft', 'nft'),
            ('/usr/bin/docker', 'docker'),
            ('/usr/bin/flock', 'flock'),
            ('/usr/bin/tini', 'tini')]:
        bundle.executable(source, 'bin/' + target)
    bundle.library(f'/usr/lib/{TRIPLET}/libnss_wrapper.so')
    tools = Path('/usr/local/lib/hermitbox/process-tools.json')
    if tools.exists():
        shutil.copy2(tools, bundle.root / 'bin/process-tools.json')
    vm = Path('/usr/local/lib/hermitbox/vm-bundle.json')
    if vm.exists():
        shutil.copy2(vm, bundle.root / 'bin/vm-bundle.json')
        (bundle.root / 'bin/vm-bundle.json').chmod(0o444)
    # The namespaced process mode's helper stays beside the agent, as hermitboxd looks for it. Its
    # stager makes only files and directories; a link would be kept here and refused by pack.
    namespaces = Path('/usr/local/lib/hermitbox/namespaces')
    if namespaces.exists():
        shutil.copytree(namespaces, bundle.root / 'bin/namespaces', symlinks=True)
    for name in ['hermitboxd.sig', 'hermitboxd.bootstrap.sig']:
        if Path('/' + name).exists():
            shutil.copy2('/' + name, bundle.root / 'bin' / name)
    bundle.closure(f'/usr/lib/{TRIPLET}/libnss_wrapper.so')
    shutil.copytree('/usr/local/lib/hermitbox/agentos', bundle.root / 'agentos')
    shutil.copytree('/opt/hermitbox/control', bundle.root / 'control')
    shutil.copytree('/licenses', bundle.root / 'licenses', dirs_exist_ok=True)
    shutil.copy2('/LICENSE.md', bundle.root / 'licenses/hermitbox.txt')
    postgres_user = next(line.split(':') for line in Path('/etc/passwd').read_text().splitlines()
                         if line.startswith('postgres:'))
    metadata = {'version': command('/usr/local/bin/hermitbox', '--version').split()[1],
                'architecture': MACHINE, 'postgres': specification,
                'serviceUid': int(postgres_user[2]), 'serviceGid': int(postgres_user[3])}
    (bundle.root / 'bundle.json').write_text(json.dumps(metadata, indent=2) + '\n')
    bundle.notices()


def build_bootstrap(bundle_root: Path, bootstrap_root: Path):
    (bootstrap_root / 'bin').mkdir(parents=True)
    for name in ['hermitbox', 'hermitboxd', 'hermitbox-agent', 'nft']:
        shutil.copy2(bundle_root / 'bin' / name, bootstrap_root / 'bin' / name)
        payload = bundle_root / 'bin' / (name + '.real')
        if payload.exists():
            shutil.copy2(payload, bootstrap_root / 'bin' / payload.name)
    shutil.copytree(bundle_root / 'lib', bootstrap_root / 'lib')
    tools = bundle_root / 'bin/process-tools.json'
    if tools.is_file():
        shutil.copy2(tools, bootstrap_root / 'bin/process-tools.json')
    vm = bundle_root / 'bin/vm-bundle.json'
    if vm.is_file():
        shutil.copy2(vm, bootstrap_root / 'bin/vm-bundle.json')
    namespaces = bundle_root / 'bin/namespaces'
    if namespaces.exists():
        shutil.copytree(namespaces, bootstrap_root / 'bin/namespaces', symlinks=True)
    shutil.copytree(bundle_root / 'licenses', bootstrap_root / 'licenses')


def pack_bundle_and_bootstrap(bundle_root: Path, bootstrap_root: Path, destination: Path, release_name: str):
    destination.mkdir(parents=True, exist_ok=True)
    bundle_archive = destination / f'hermitbox-bundle-linux-{release_name}.tar.gz'
    bootstrap_archive = destination / f'hermitbox-bootstrap-linux-{release_name}.tar.gz'
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(pack, bundle_root, bundle_archive)
        second = pool.submit(pack, bootstrap_root, bootstrap_archive)
        first.result()
        second.result()


def verify_cli_closure(bundle_root: Path, cli_target: Path, expected_version: str, loader: str):
    with cli_target.open('rb') as stream:
        executable_format = stream.read(4)
    if executable_format == b'\x7fELF':
        headers = command('readelf', '--program-headers', '--wide', str(cli_target))
        if re.search(r'^\s*INTERP\s', headers, re.M):
            shipped = (bundle_root / 'postgres/lib').resolve()
            bundled_libs = (bundle_root / 'lib').resolve()
            loader_path = bundled_libs / loader
            if loader_path.is_file():
                result = subprocess.run(
                    [str(loader_path), '--list', '--library-path', f'{shipped}:{bundled_libs}', str(cli_target)],
                    text=True,
                    capture_output=True,
                    check=False,
                )
                if 'not found' in result.stdout or result.returncode != 0:
                    raise RuntimeError(f'Incomplete runtime closure for {cli_target}: {result.stdout}{result.stderr}')
                for path in re.findall(r'(?:=>\s*|^\s*)(/[^\s]+)', result.stdout, re.M):
                    resolved = Path(path).resolve()
                    if not (resolved.is_relative_to(shipped) or resolved.is_relative_to(bundled_libs)):
                        if Path(path).name != loader:
                            raise RuntimeError(f'CLI binary requires library absent from bundle closure: {path}')
    actual = command(str(bundle_root / 'bin/hermitbox'), '--version')
    expected = f'hermitbox {expected_version}'
    if actual != expected:
        raise RuntimeError(f'Packaged CLI version mismatch: expected {expected!r}, got {actual!r}')


def pack_from_stage(
    stage_dir: Path,
    destination: Path,
    cli_bin: Path | None = None,
    process_tools: Path | None = None,
    vm_bundle: Path | None = None,
):
    if not stage_dir.is_dir():
        raise RuntimeError(f'Staged bundle directory does not exist: {stage_dir}')
    metadata = json.loads((stage_dir / 'bundle.json').read_text(encoding='utf-8'))
    arch = metadata.get('architecture', MACHINE)
    if arch not in MACHINES:
        raise RuntimeError(f'Unsupported bundle architecture in bundle.json: {arch!r}')
    release_name, _, loader = MACHINES[arch]
    with tempfile.TemporaryDirectory() as temporary:
        work = Path(temporary) / 'bundle'
        shutil.copytree(stage_dir, work, symlinks=True)
        if cli_bin is not None:
            wrapper = work / 'bin/hermitbox'
            target = work / 'bin/hermitbox.real'
            if not wrapper.is_file() or not target.is_file():
                raise RuntimeError('Staged bundle missing wrapper or bin/hermitbox.real')
            shutil.copy2(cli_bin, target)
            target.chmod(0o755)
            verify_cli_closure(work, target, metadata['version'], loader)
        if process_tools is not None:
            dest = work / 'bin/process-tools.json'
            shutil.copy2(process_tools, dest)
            dest.chmod(0o644)
        if vm_bundle is not None:
            dest = work / 'bin/vm-bundle.json'
            shutil.copy2(vm_bundle, dest)
            dest.chmod(0o444)
        bootstrap = Path(temporary) / 'bootstrap'
        build_bootstrap(work, bootstrap)
        pack_bundle_and_bootstrap(work, bootstrap, destination, release_name)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('destination', nargs='?', help='Destination directory for packed archives')
    parser.add_argument('--stage-only', type=Path, default=None, help='Populate an unpacked bundle directory without tarring')
    parser.add_argument('--pack-from', type=Path, default=None, help='Pack archives from an existing staged bundle directory')
    parser.add_argument('--cli-bin', type=Path, default=None, help='Override bin/hermitbox.real when packing from a stage')
    parser.add_argument('--process-tools', type=Path, default=None, help='Install bin/process-tools.json when packing from a stage')
    parser.add_argument('--vm-bundle', type=Path, default=None, help='Install bin/vm-bundle.json (0444) when packing from a stage')
    args = parser.parse_args(argv)

    if args.stage_only is not None and args.pack_from is not None:
        parser.error('--stage-only and --pack-from are mutually exclusive')

    if args.stage_only is not None:
        stage_bundle(args.stage_only)
        return 0

    if not args.destination:
        parser.error('destination is required unless --stage-only is used')
    destination = Path(args.destination)

    if args.pack_from is not None:
        pack_from_stage(
            args.pack_from,
            destination,
            cli_bin=args.cli_bin,
            process_tools=args.process_tools,
            vm_bundle=args.vm_bundle,
        )
        return 0

    with tempfile.TemporaryDirectory() as temporary:
        bundle_root = Path(temporary) / 'bundle'
        stage_bundle(bundle_root)
        bootstrap = Path(temporary) / 'bootstrap'
        build_bootstrap(bundle_root, bootstrap)
        pack_bundle_and_bootstrap(bundle_root, bootstrap, destination, RELEASE)
    return 0


if __name__ == '__main__':
    sys.exit(main())
