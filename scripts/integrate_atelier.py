"""Validate, merge and roll back individual Atelier art deliveries."""

import argparse
import csv
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from contextlib import ExitStack, contextmanager
from functools import lru_cache
from uuid import uuid4

if __package__:
    from .atelier_archive import ARCHIVE, LFS_POINTER_PREFIX, archive_members, asset_parts
    from .index_atelier_packs import relative_path, source_images, tree_files, unique_fields, invalid_number
    from .atelier_contract.checks import units as contract
    from .atelier_contract.life041 import resources as life041
else:
    from atelier_archive import ARCHIVE, LFS_POINTER_PREFIX, archive_members, asset_parts
    from index_atelier_packs import relative_path, source_images, tree_files, unique_fields, invalid_number
    from atelier_contract.checks import units as contract
    from atelier_contract.life041 import resources as life041


ROOT = Path(__file__).resolve().parents[1]
PACK_ROOT = 'web/atelier/packs/'
PACK = PACK_ROOT + 'storm/'
INDEX = PACK_ROOT + 'catalogs.json'
ARCHIVE_PATH = ARCHIVE.relative_to(ROOT).as_posix()
LOOKS = sorted({key.split('/')[0] for key in contract.CONTRACT['baseKeys']})
DELIVERIES = PACK + 'deliveries.json'
HANDOFFS = PACK + 'handoffs.json'
NATIVE_WALKS = PACK + 'native-walks.json'
WORKLIST = 'qa/worklist.csv'
HASH = re.compile(r'[0-9a-f]{64}')
REVISION = re.compile(r'[0-9a-f]{40}')
LFS_POINTER = re.compile(
    re.escape(LFS_POINTER_PREFIX) + rb'\r?\noid sha256:([0-9a-f]{64})\r?\nsize ([0-9]+)\r?\n?'
)


def sha(data):
    return hashlib.sha256(data).hexdigest() if data is not None else None


def sha_file(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def pack_stamp(root):
    files = tree_files(root / 'web/atelier/packs')
    return sha(encode({name: sha_file(file) for name, file in files.items()}, canonical=True))


def decode(raw):
    return json.loads(raw, object_pairs_hook=unique_fields, parse_constant=invalid_number)


def encode(value, *, canonical=False):
    return (json.dumps(value, ensure_ascii=False, sort_keys=canonical,
                       indent=None if canonical else 2, separators=(',', ':') if canonical else None)
            + ('' if canonical else '\n')).encode('utf-8')


def manifest_bytes(document):
    return (json.dumps(document, ensure_ascii=False, separators=(',', ':')) + '\n').encode('utf-8')


def manifest_path(look):
    return f'{PACK}looks/{look}/manifest.json'


def split_key(key):
    look, view, action, variant, phase = key.split('/')
    if look not in LOOKS or f'{look}/{view}' not in contract.CONTRACT['baseKeys']:
        raise ValueError(f'Unknown look or view in {key}')
    return look, view, action, variant, phase


def manifest_clips(look, manifest):
    result = {}
    if manifest.get('characterId') != 'yoruichi' or manifest.get('lookId') != look:
        raise ValueError(f'Manifest owner mismatch for {look}')
    if set(manifest['views']) != {key.split('/')[1] for key in contract.CONTRACT['baseKeys'] if key.startswith(look + '/')}:
        raise ValueError(f'Unexpected set of views for {look}')
    for view, data in manifest['views'].items():
        for clip in data['clips']:
            key = '/'.join((look, view, *(clip[field] for field in ('action', 'variant', 'phase'))))
            split_key(key)
            if key in result:
                raise ValueError(f'Duplicate clip {key}')
            result[key] = clip
    return result


def set_clip(document, key, value):
    _, view, *address = split_key(key)
    clips = document['views'][view]['clips']
    index = next((i for i, clip in enumerate(clips)
                  if [clip[field] for field in ('action', 'variant', 'phase')] == address), None)
    if index is None:
        if value is not None:
            clips.append(value)
    elif value is None:
        clips.pop(index)
    else:
        clips[index] = value


def unit_names(requested):
    selected = set()
    for name in requested:
        matches = {unit for unit in contract.UNITS if name in (unit, unit.split('/')[0], 'all')}
        if not matches:
            raise ValueError(f'Unknown unit or lot {name}')
        selected.update(matches)
    return sorted(selected)


def windows_safe_git(*args):
    return ['git', '-c', f'safe.directory={ROOT.as_posix()}', *args]


def git(*args):
    return subprocess.run(windows_safe_git(*args), cwd=ROOT, capture_output=True, check=True).stdout


def base_file(base, path):
    result = subprocess.run(windows_safe_git('show', f'{base}:{path}'), cwd=ROOT, capture_output=True)
    return None if result.returncode else result.stdout


def hydrate_base_zip(base, pointer, output):
    match = LFS_POINTER.fullmatch(pointer)
    if match is None:
        raise ValueError(f'Invalid Git LFS pointer for the Atelier ZIP at {base}')
    message = f'Unable to hydrate the Atelier ZIP at {base}. Run git lfs fetch origin {base}.'
    try:
        subprocess.run(windows_safe_git('lfs', 'smudge', ARCHIVE_PATH), cwd=ROOT,
                       input=pointer, stdout=output, stderr=subprocess.PIPE, check=True)
    except subprocess.CalledProcessError as error:
        raise ValueError(message) from error
    if output.seek(0, os.SEEK_END) != int(match[2]):
        raise ValueError(message)
    output.seek(0)
    if hashlib.file_digest(output, 'sha256').hexdigest() != match[1].decode('ascii'):
        raise ValueError(f'Atelier ZIP SHA-256 does not match the Git LFS pointer at {base}')
    output.seek(0)


@contextmanager
def base_reader(base):
    entry = git('ls-tree', '-z', base, '--', ARCHIVE_PATH)
    with ExitStack() as stack:
        source, members = None, {}
        if entry:
            if not entry.startswith((b'100644 blob ', b'100755 blob ')):
                raise ValueError(f'Expected a regular Atelier ZIP at {base}')
            payload = stack.enter_context(tempfile.TemporaryFile())
            subprocess.run(windows_safe_git('cat-file', 'blob', f'{base}:{ARCHIVE_PATH}'), cwd=ROOT,
                           stdout=payload, stderr=subprocess.PIPE, check=True)
            payload.seek(0)
            prefix = payload.read(len(LFS_POINTER_PREFIX))
            payload.seek(0)
            if prefix == LFS_POINTER_PREFIX:
                hydrated = stack.enter_context(tempfile.TemporaryFile())
                hydrate_base_zip(base, payload.read(1025), hydrated)
                payload = hydrated
            source = stack.enter_context(zipfile.ZipFile(payload))
            members = archive_members(source)

        @lru_cache(maxsize=512)
        def read(path):
            if source is None or not path.startswith(PACK_ROOT):
                return base_file(base, path)
            name = path.removeprefix(PACK_ROOT)
            asset_parts(name)
            member = members.get(name)
            return source.read(member) if member is not None else None

        yield read


def local_file(root, name):
    current = root
    for part in relative_path(name).parts:
        current /= part
        if current.is_symlink() or current.is_junction():
            raise ValueError(f'Links are forbidden: {current}')
        if current.exists() and not any(child.name == part for child in current.parent.iterdir()):
            raise ValueError(f'Path case mismatch: {current}')
    return current


def read_file(root, name):
    path = local_file(root, name)
    return path.read_bytes() if path.exists() else None


def read_delivery(source):
    files = tree_files(source)
    sums = files.get('SHA256SUMS')
    if sums is None:
        raise ValueError('Missing SHA256SUMS')
    signed = {}
    for line in sums.read_text(encoding='utf-8-sig').splitlines():
        digest, separator, name = line[:64].lower(), line[64:66], line[66:].removeprefix('./')
        relative_path(name)
        if separator not in ('  ', ' *') or not HASH.fullmatch(digest) or name in signed or name not in files:
            raise ValueError(f'Invalid checksum row: {line}')
        if sha_file(files[name]) != digest:
            raise ValueError(f'Checksum mismatch: {name}')
        signed[name] = digest

    @lru_cache(maxsize=None)
    def verified(name):
        path = files.get(name)
        if path is None or name not in signed:
            return None
        data = read_file(source, name)
        if sha(data) != signed[name]:
            raise ValueError(f'Delivery changed after checksum verification: {name}')
        return data

    revision_name = next((name for name in ('qa/base.sha', 'qa/base-sha.txt', 'BASE_SHA', 'BASE_SHA.txt')
                          if name in signed), None)
    changes = next((name for name in ('qa/changes.md', 'qa/changes.txt', 'CHANGES.md', 'CHANGELOG.md')
                    if name in signed), None)
    if not revision_name or not changes or not verified(changes).strip() or WORKLIST not in signed:
        raise ValueError('Expected signed base SHA, change list and qa/worklist.csv')
    base = verified(revision_name).decode('utf-8-sig').strip().lower()
    if not REVISION.fullmatch(base) or git('cat-file', '-t', base).strip() != b'commit':
        raise ValueError('The artist base must be an available full Git commit SHA')
    with io.StringIO(verified(WORKLIST).decode('utf-8-sig'), newline='') as stream:
        rows = {}
        for row in csv.DictReader(stream, delimiter=';'):
            key = '/'.join(row[field] for field in ('lookId', 'view', 'action', 'variant', 'phase'))
            if key in rows:
                raise ValueError(f'Duplicate worklist key {key}')
            rows[key] = row
    return base, verified, rows


def clip_images(key, clip):
    if clip is None:
        return []
    if clip['source']['type'] != 'frames':
        raise ValueError(f'Art delivery clip must contain PNG frames: {key}')
    images = sorted({relative_path(name).as_posix() for name in source_images(clip['source'])})
    if not images or any(not name.endswith('.png') for name in images):
        raise ValueError(f'Art delivery clip must contain PNG frames: {key}')
    return images


def bindings(look, document):
    prefix = f'{PACK}looks/{look}/'
    for key, clip in manifest_clips(look, document).items():
        for path in source_images(clip['source']):
            yield prefix + relative_path(path).as_posix(), key
    for view, data in document['views'].items():
        yield prefix + relative_path(data['still']).as_posix(), f'{look}/{view}/still'
    for effect in document.get('effects', []):
        for path in source_images(effect['source']):
            yield prefix + relative_path(path).as_posix(), f'{look}/effect'


def merge_value(key, base, current, incoming, report):
    if incoming == current:
        report['matched'].append(key)
    elif current == base:
        report['accepted'].append(key)
        return incoming
    elif incoming == base:
        report['retained'].append(key)
    else:
        report['conflicts'].append(key)
    return current


def tables(live):
    return {path: decode(live(path) or encode({'version': 1, field: {}}))[field]
            for path, field in ((DELIVERIES, 'units'), (HANDOFFS, 'clips'), (NATIVE_WALKS, 'looks'))}


def table_changes(records, updates):
    field_names = {DELIVERIES: 'units', HANDOFFS: 'clips', NATIVE_WALKS: 'looks'}
    changes = {}
    for path, entries in records.items():
        for key, value in entries.items():
            if value is None:
                updates[path].pop(key, None)
            else:
                updates[path][key] = value
        if entries:
            changes[path] = encode({'version': 1, field_names[path]: updates[path]})
    return changes


def plan_delivery(source, selected, report, live):
    base, verified, rows = read_delivery(source)
    report['artistBase'] = base
    with base_reader(base) as original_file:
        return plan_units(base, verified, rows, selected, report, live, original_file)


def plan_units(base, verified, rows, selected, report, live, original_file):
    original_handoffs = decode(original_file(HANDOFFS) or b'{"clips":{}}')['clips']
    records = tables(live)
    table_edits = {path: {} for path in records}
    documents = {look: decode(live(manifest_path(look))) for look in LOOKS}
    current = {key: clip for look, doc in documents.items() for key, clip in manifest_clips(look, doc).items()}
    changes, desired, accepted, before, active = {}, {}, set(), {}, {}

    for unit in selected:
        lot, look, *_ = unit.split('/')
        path = manifest_path(look)
        original = original_file(path)
        delivery = verified('runtime/' + path)
        if not original or not delivery:
            report['missing'].append(unit)
            continue
        old = manifest_clips(look, decode(original))
        incoming = manifest_clips(look, decode(delivery))
        prefix = f'{PACK}looks/{look}/'
        for spec in contract.UNITS[unit]:
            key = spec['key']
            row = rows.get(key)
            fresh = incoming.get(key)
            if row is None or row['Партия'] != lot or fresh is None:
                report['missing'].append(key)
                continue

            def artist(path):
                image = verified('runtime/' + path)
                return image if image is not None else original_file(path)

            def footprint(clip, loader):
                return clip, {name: sha(loader(prefix + name)) for name in clip_images(key, clip)}

            was = footprint(old.get(key), original_file)
            is_now = footprint(current.get(key), live)
            offered = footprint(fresh, artist)
            if None in offered[1].values():
                report['missing'].append(f'{key}: PNG absent from signed delivery and artist base')
                continue
            picked, images = merge_value(key, was, is_now, offered, report)
            if picked is None:
                report['missing'].append(key)
                continue
            active[key] = (picked, images)
            if (picked, images) != is_now:
                accepted.add(key)
                before[key] = [current.get(key), picked]
                set_clip(documents[look], key, picked)
                for image in images:
                    name = prefix + image
                    data = artist(name)
                    if name in desired and desired[name] != data:
                        report['conflicts'].append(f'{key}: incompatible shared image {name}')
                    desired[name] = data
            if lot == 'C1':
                time = row['Смена опоры, мс'].strip()
                full_key = f'yoruichi/{key}'
                existing = records[HANDOFFS].get(full_key)
                digest = sha(encode(picked, canonical=True))
                if key in report['retained']:
                    time = str(existing['handoffMs']) if existing else ''
                if not contract.valid_handoff(time, picked['source']['frames']):
                    report['missing'].append(f'{key}: handoffMs must be inside the clip at an exposure boundary')
                else:
                    value = {'handoffMs': int(time), 'clipSha256': digest, 'images': images}
                    choice = merge_value(f'{key} handoffMs', original_handoffs.get(full_key), existing, value, report)
                    if choice != existing:
                        table_edits[HANDOFFS][full_key] = choice
        keys = [spec['key'] for spec in contract.UNITS[unit]]
        if all(key in active for key in keys) and (unit not in records[DELIVERIES] or any(key in accepted for key in keys)):
            table_edits[DELIVERIES][unit] = {'keys': keys, 'base': base, 'nativeApproved': False}
            if lot == 'A' and look in records[NATIVE_WALKS]:
                table_edits[NATIVE_WALKS][look] = None

    for path, owner in (entry for look, doc in documents.items() for entry in bindings(look, doc)):
        if path not in desired or desired[path] == live(path):
            continue
        if owner not in accepted:
            report['conflicts'].append(f'{owner}: shared image would change {path}')
    changes.update({path: data for path, data in desired.items() if data != live(path)})
    table_pairs = {path: {key: [records[path].get(key), value] for key, value in edits.items()}
                   for path, edits in table_edits.items()}
    changes.update(table_changes(table_edits, records))
    for look in {split_key(key)[0] for key in accepted}:
        changes[manifest_path(look)] = manifest_bytes(documents[look])
    return changes, before, table_pairs


def checked_run(command, cwd):
    result = subprocess.run(command, cwd=cwd, capture_output=True, encoding='utf-8', errors='replace')
    if result.returncode:
        raise ValueError(f'{Path(command[0]).name} failed:\n{result.stdout[-3500:]}\n{result.stderr[-3500:]}')


def expected_keys(repo):
    accepted = decode(read_file(repo, DELIVERIES) or b'{"units":{}}')['units']
    expected = {f'{name}/{clip}' for name, keys in contract.CONTRACT['baseKeys'].items() for clip in keys}
    for unit, values in accepted.items():
        known = [row['key'] for row in contract.UNITS.get(unit, [])]
        if not known or values['keys'] != known:
            raise ValueError(f'Invalid accepted unit {unit}')
        expected.update(known)
    expected.update(life041.life_keys(read_file(repo, PACK_ROOT + life041.RESOURCE)))
    actual = {key for look in LOOKS for key in manifest_clips(look, decode(read_file(repo, manifest_path(look))))}
    if expected != actual:
        raise ValueError(f'Clip contract mismatch: missing {sorted(expected - actual)}, extra {sorted(actual - expected)}')
    return len(actual)


def validate_handoffs(repo):
    handoffs = decode(read_file(repo, HANDOFFS) or b'{"clips":{}}')['clips']
    for full_key, meta in handoffs.items():
        owner, key = full_key.split('/', 1)
        look, *_ = split_key(key)
        document = decode(read_file(repo, manifest_path(look)))
        clip = manifest_clips(look, document).get(key)
        if owner != 'yoruichi' or not clip or sha(encode(clip, canonical=True)) != meta['clipSha256']:
            raise ValueError(f'Stale handoff clip: {full_key}')
        prefix = f'{PACK}looks/{look}/'
        images = {name: sha(read_file(repo, prefix + name)) for name in clip_images(key, clip)}
        if images != meta['images'] or None in images.values():
            raise ValueError(f'Stale handoff images: {full_key}')
    return handoffs


def validate_candidate(repo, selected, report):
    python = sys.executable
    npm = shutil.which('npm.cmd' if os.name == 'nt' else 'npm')
    if npm is None:
        raise ValueError('npm is needed to verify the candidate build')
    index = [python, '-B', 'scripts/index_atelier_packs.py']
    checked_run([*index, '--write'], repo)
    checked_run(index, repo)
    report['clipCount'] = expected_keys(repo)

    handoffs = validate_handoffs(repo)
    worklist = repo / 'scripts/atelier_contract/contract/worklist.csv'
    with worklist.open(encoding='utf-8-sig', newline='') as stream:
        reader = csv.DictReader(stream, delimiter=';')
        rows, fields = list(reader), reader.fieldnames
    with worklist.open('w', encoding='utf-8', newline='') as stream:
        writer = csv.DictWriter(stream, delimiter=';', fieldnames=fields)
        writer.writeheader()
        for row in rows:
            if row['Партия'] == 'C1':
                key = '/'.join(row[field] for field in ('lookId', 'view', 'action', 'variant', 'phase'))
                row['Смена опоры, мс'] = handoffs.get(f'yoruichi/{key}', {}).get('handoffMs', '')
            writer.writerow(row)
    results = contract.check(repo, worklist, selected, checks_directory=repo / 'scripts/atelier_contract/checks')
    report['units'] = {unit: results['units'][unit] for unit in selected}
    if not results['selectedPassed']:
        raise ValueError(f"Candidate art failed the contract: {results['baseIssues']} {report['units']}")
    checked_run([python, '-B', '-m', 'unittest', '-q'], repo)
    checked_run([npm, '--prefix', 'desktop', 'test'], repo)
    checked_run([npm, '--prefix', 'desktop', 'run', 'build'], repo)
    report['checks'] = ['image inventory', 'exact clip keys', 'artist contract', 'Python', 'Node', 'Vue/Vite']


def new_candidate(work):
    repo = work / 'checkout'
    ignored = shutil.ignore_patterns('.git', 'node_modules', '.venv', 'target', 'dist', '__pycache__',
                                     '.cache', '.pytest_cache', '.uv-cache', '.npm-cache', '.env*', '*.sqlite3*',
                                     'artifacts', '.agents', '.codex', '.aws', ARCHIVE.name)
    shutil.copytree(ROOT, repo, ignore=ignored)
    modules = ROOT / 'desktop/node_modules'
    if not modules.is_dir():
        raise ValueError('Install the desktop dependencies with npm ci before importing assets')
    shutil.copytree(modules, repo / 'desktop/node_modules')
    return repo


def write_file(root, name, data):
    path = local_file(root, name)
    if data is None:
        path.unlink(missing_ok=True)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.at-', delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(data)
        temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def write_transaction(changes, snapshot):
    for name in changes:
        if read_file(ROOT, name) != snapshot[name]:
            raise ValueError(f'File changed during verification: {name}')
    started = []
    try:
        for name, data in changes.items():
            started.append(name)
            write_file(ROOT, name, data)
    except (OSError, ValueError, KeyboardInterrupt):
        for name in reversed(started):
            if read_file(ROOT, name) == changes[name]:
                write_file(ROOT, name, snapshot[name])
        raise


@contextmanager
def import_lock(directory):
    directory.mkdir(parents=True, exist_ok=True)
    lock = directory / '.lock'
    try:
        with lock.open('x', encoding='utf-8') as stream:
            stream.write(str(os.getpid()))
    except FileExistsError as error:
        raise ValueError('An Atelier import or rollback already owns the transaction lock') from error
    try:
        yield
    finally:
        lock.unlink(missing_ok=True)


def plan_rollback(receipt, report, live):
    data = decode(receipt.read_bytes())
    if data['version'] != 1:
        raise ValueError('Unsupported Atelier receipt')
    records = tables(live)
    table_edits = {path: {} for path in records}
    for path, entries in data['tables'].items():
        for key, (before, after) in entries.items():
            if records[path].get(key) != after:
                report['conflicts'].append(f'{path}: {key}')
            table_edits[path][key] = before

    documents = {look: decode(live(manifest_path(look))) for look in LOOKS}
    affected = set()
    for key, (before, after) in data['clips'].items():
        look, *_ = split_key(key)
        if manifest_clips(look, documents[look]).get(key) != after:
            report['conflicts'].append(key)
        affected.add(look)
        set_clip(documents[look], key, before)
    changes = {manifest_path(look): manifest_bytes(documents[look]) for look in affected}
    changes.update(table_changes(table_edits, records))
    referenced = {path for look, document in documents.items() for path, _ in bindings(look, document)}

    def restore(digest, name):
        if digest is None:
            return None
        if not isinstance(digest, str) or not HASH.fullmatch(digest):
            raise ValueError(f'Invalid backup digest for {name}')
        old = read_file(receipt.parent, 'backup/' + digest)
        if sha(old) != digest:
            raise ValueError(f'Backup checksum mismatch for {name}')
        return old

    for name in changes:
        before, after = data['beforeAfter'][name]
        if sha(live(name)) == after:
            changes[name] = restore(before, name)

    for name, (before, after) in data['images'].items():
        if not name.endswith('.png') or not any(name.startswith(f'{PACK}looks/{look}/') for look in LOOKS):
            raise ValueError(f'Invalid image path in receipt: {name}')
        if sha(live(name)) != after or before is None and name in referenced:
            report['conflicts'].append(name)
        for look, document in documents.items():
            if any(path == name and owner not in data['clips'] for path, owner in bindings(look, document)):
                report['conflicts'].append(f'{name}: another clip depends on the imported image')
        changes[name] = restore(before, name)
    report['reverted'] = list(data['clips'])
    return changes


def retained_units(repo):
    return sorted(decode(read_file(repo, DELIVERIES) or b'{"units":{}}')['units'])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    for name in ('check', 'apply'):
        command = commands.add_parser(name)
        command.add_argument('--source', required=True, type=Path)
        command.add_argument('--units', required=True, nargs='+')
    commands.add_parser('rollback').add_argument('--receipt', required=True, type=Path)
    args = parser.parse_args()
    directory = ROOT / 'artifacts/atelier-import'
    report = dict(command=args.command, accepted=[], matched=[], retained=[], missing=[], conflicts=[])

    @lru_cache(maxsize=None)
    def live(name):
        return read_file(ROOT, name)

    try:
        with import_lock(directory):
            original_index = live(INDEX)
            original_pack = pack_stamp(ROOT)
            if args.command == 'rollback':
                changes = plan_rollback(args.receipt.resolve(), report, live)
                selected = None
            else:
                selected = unit_names(args.units)
                changes, clips, table_pairs = plan_delivery(args.source.absolute(), selected, report, live)
            if report['missing'] or report['conflicts']:
                raise ValueError('Resolve missing assets or merge conflicts before proceeding')
            snapshot = {name: live(name) for name in changes}
            snapshot[INDEX] = original_index
            with tempfile.TemporaryDirectory(prefix='candidate-', dir=directory) as work:
                repo = new_candidate(Path(work))
                if pack_stamp(repo) != original_pack:
                    raise ValueError('The local asset pack changed while the candidate was being copied')
                for name, data in changes.items():
                    write_file(repo, name, data)
                validate_candidate(repo, selected if selected is not None else retained_units(repo), report)
                client = directory / uuid4().hex[:12]
                shutil.copytree(repo / 'desktop/dist', client / 'client')
                report['client'] = str(client / 'client')
                eligibility = {'A': 'requires matching native walk admission',
                               'B': 'debug edge fixture with matching runtime pose',
                               'C1': 'debug edge fixture with a compatible transfer pair',
                               'C2': 'eligible with matching runtime pose'}
                report['playback'] = {unit: eligibility[unit.split('/')[0]] for unit in retained_units(repo)}
                if args.command != 'check':
                    if pack_stamp(ROOT) != original_pack:
                        raise ValueError('The local asset pack changed during candidate verification')
                    index = read_file(repo, INDEX)
                    if index != snapshot[INDEX]:
                        changes[INDEX] = index
                    receipt = None
                    if args.command == 'apply' and changes:
                        receipt = client / 'receipt.json'
                        images = {name: [sha(snapshot[name]), sha(value)] for name, value in changes.items()
                                  if name.endswith('.png')}
                        for name in changes:
                            if snapshot[name] is not None:
                                write_file(client, 'backup/' + sha(snapshot[name]), snapshot[name])
                        payload = dict(version=1, revision=git('rev-parse', 'HEAD').decode().strip(),
                                       artistBase=report['artistBase'], clips=clips, tables=table_pairs, images=images,
                                       beforeAfter={name: [sha(snapshot[name]), sha(value)] for name, value in changes.items()})
                        write_file(client, receipt.name, encode(payload))
                    write_transaction(changes, snapshot)
                    if receipt is not None:
                        report['receipt'] = str(receipt)
            report['ok'] = True
    except KeyboardInterrupt:
        report['ok'] = False
        report['error'] = 'Verification or publishing interrupted'
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError, zipfile.BadZipFile) as error:
        report['ok'] = False
        report['error'] = str(error)
    print(json.dumps(report, ensure_ascii=True, indent=2))
    return 0 if report['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
