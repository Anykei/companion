"""Verify, apply, or roll back complete CL-041.1 art batches."""

import argparse
from contextlib import redirect_stdout
import csv
from functools import lru_cache
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from uuid import uuid4
import zipfile

if __package__:
    from . import atelier_archive, integrate_atelier as atelier
    from .atelier_contract.life041 import check_041, resources
    from .index_atelier_packs import build_index, tree_files
else:
    import atelier_archive
    import integrate_atelier as atelier
    from atelier_contract.life041 import check_041, resources
    from index_atelier_packs import build_index, tree_files


ROOT = atelier.ROOT
PACKS = ROOT / atelier.PACK_ROOT
RESOURCE = atelier.PACK_ROOT + resources.RESOURCE
QA_FILES = {'qa/base.sha', 'qa/changes.md', 'qa/worklist.csv', 'qa/cues.json', 'SHA256SUMS'}


def baseline(work):
    """Read the frozen R3 baseline from the local ZIP or its immutable Git LFS revision."""
    packs = work / 'base'
    registry = resources.REGISTRY
    archive = atelier_archive.ARCHIVE
    if archive.is_file() and atelier_archive.sha256(archive) == registry['archiveSHA256']:
        atelier_archive.restore(packs, archive)
    else:
        expected = check_041.read(check_041.DEFS / 'base-files.json')
        with atelier.base_reader(registry['base']) as read:
            for name in expected:
                data = read(atelier.PACK_ROOT + name)
                if data is None or resources.digest(data) != expected[name]:
                    raise ValueError(f'Invalid baseline asset {name}')
                atelier.write_file(packs, name, data)
    return check_041.base(packs, registry)


def verified_delivery(source, work, base, batches):
    files = tree_files(source)
    if not QA_FILES <= files.keys() or {name for name in files if name.startswith('qa/')} != QA_FILES - {'SHA256SUMS'}:
        raise ValueError('Delivery must contain exactly the four declared files in qa/ and SHA256SUMS')
    snapshot = work / 'delivery'
    for name in files:
        path = atelier.local_file(snapshot, name)
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(atelier.local_file(source, name), path)
    check_041.delivery(snapshot, resources.REGISTRY, base, batches)
    chosen, cues = check_041.inventory(tree_files(snapshot), resources.REGISTRY, batches)
    with (snapshot / 'qa' / 'worklist.csv').open(encoding='utf-8-sig', newline='') as stream:
        for row in csv.DictReader(stream, delimiter=';'):
            if not all((row[field] or '').strip() for field in ('Статус', 'Комментарий')):
                raise ValueError(f"Missing worklist status or comment: {row['key']}")
    offered = {}
    for row in chosen.values():
        look, key = row['lookId'], row['key']
        path = atelier.manifest_path(look)
        if look not in offered:
            offered[look] = atelier.manifest_clips(look, check_041.read(snapshot / 'runtime' / path))
        prefix = (f"{row['view']}/life041/w/{row['direction']}/{row['phase']}/"
                  if row['batch'] == 'W' else f"{row['view']}/life041/{row['batch'].lower()}/{row['variant']}/")
        for name in resources.frame_paths(offered[look][key]):
            if f'storm/looks/{look}/{name}' not in base and not re.fullmatch(re.escape(prefix) + r'[0-9]{3,}\.png', name):
                raise ValueError(f'PNG is outside the declared variant {key}: {name}')
    return snapshot, chosen, cues, offered


def png_prefix(look):
    return f'{atelier.PACK}looks/{look}/'


def entry_for(clip, load, cue):
    entry = {'clipSha256': resources.clip_digest(clip), 'images': {
        name: atelier.sha(load(name)) for name in resources.frame_paths(clip)
    }}
    if cue is not None:
        entry['cue'] = cue
    return entry


def plan_apply(base, delivery, live, batches, report):
    snapshot, chosen, cues, offered = delivery
    documents = {look: atelier.decode(live(atelier.manifest_path(look))) for look in resources.LOOKS}
    old_meta = resources.read_document(live(RESOURCE))
    metadata = resources.read_document(live(RESOURCE))
    accepted = {batch: {} for batch in batches}
    patches, images, clip_edits = {}, {}, {}
    current_clips = {look: atelier.manifest_clips(look, documents[look]) for look in documents}
    old_clips = {
        look: atelier.manifest_clips(look, check_041.read(base[(
            png_prefix(look) + 'manifest.json').removeprefix(atelier.PACK_ROOT)]))
        for look in offered
    }

    for key, row in chosen.items():
        look, batch = row['lookId'], row['batch']
        prefix = png_prefix(look)
        current = current_clips[look].get(key)
        original = old_clips[look].get(key)
        incoming = offered[look][key]

        def baseline_image(name):
            path = base.get((prefix + name).removeprefix(atelier.PACK_ROOT))
            return path.read_bytes() if path else None

        def delivery_image(name):
            image = atelier.read_file(snapshot, 'runtime/' + prefix + name)
            return image if image is not None else baseline_image(name)

        cue = cues.get(key)
        proposed = entry_for(incoming, delivery_image, cue)
        previous = old_meta['batches'].get(batch, {}).get(key)
        local = entry_for(current, lambda name: live(prefix + name),
                          previous.get('cue') if previous else None) if current else None
        reference = entry_for(original, baseline_image, None) if original else None
        if previous is not None and local != previous:
            raise ValueError(f'Locally modified accepted key {key}')
        if local == proposed:
            report['matched'].append(key)
        elif local != reference:
            raise ValueError(f'Competing changes to {key}')
        else:
            atelier.set_clip(documents[look], key, incoming)
            if current != incoming:
                clip_edits[key] = [current, incoming]
            report['accepted'].append(key)

        for name in proposed['images']:
            path = prefix + name
            data = delivery_image(name)
            present = live(path)
            if data is None or (present is not None and present != data):
                raise ValueError(f'Incompatible PNG for {key}: {name}')
            if present is None:
                if baseline_image(name) is not None:
                    raise ValueError(f'Missing local baseline PNG for {key}: {name}')
                images[path] = data
        accepted[batch][key] = proposed

    batch_edits = {}
    for batch, entries in accepted.items():
        previous = metadata['batches'].get(batch)
        if previous != entries:
            batch_edits[batch] = [previous, entries]
            metadata['batches'][batch] = entries
    walk_edit = None
    if 'W' in batch_edits and any(key in clip_edits for key in resources.BATCHES['W']):
        status = atelier.decode(live(atelier.NATIVE_WALKS) or b'{"version":1,"looks":{}}')
        previous = status['looks'].pop('yoruichi_cat', None)
        if previous is not None:
            walk_edit = [previous, None]
            patches[atelier.NATIVE_WALKS] = atelier.encode(status)
    for look in {key.split('/')[0] for key in clip_edits}:
        patches[atelier.manifest_path(look)] = atelier.manifest_bytes(documents[look])
    patches.update(images)
    if batch_edits:
        patches[RESOURCE] = atelier.encode(metadata)
    originals = {
        path: {'text': live(path).decode('utf-8') if live(path) is not None else None,
               'installedSha256': atelier.sha(data)}
        for path, data in patches.items() if not path.endswith('.png')
    }
    return patches, {'clips': clip_edits, 'batches': batch_edits, 'nativeWalk': walk_edit,
                     'images': {path: atelier.sha(data) for path, data in images.items()},
                     'originals': originals}


def plan_rollback(receipt, live):
    if receipt['version'] != 1 or receipt['contract'] != resources.REGISTRY['contract'] or receipt['base'] != resources.REGISTRY['base']:
        raise ValueError('Unsupported CL-041.1 rollback receipt')
    metadata = resources.read_document(live(RESOURCE))
    documents = {look: atelier.decode(live(atelier.manifest_path(look))) for look in resources.LOOKS}
    edits, allowed = {}, set()
    for batch, (before, after) in receipt['batches'].items():
        allowed.update(resources.BATCHES[batch])
        if metadata['batches'].get(batch) != after:
            raise ValueError(f'Accepted batch has changed: {batch}')
        if before is None:
            del metadata['batches'][batch]
        else:
            metadata['batches'][batch] = before
    for key, (before, after) in receipt['clips'].items():
        if key not in allowed:
            raise ValueError(f'Undeclared rollback key {key}')
        look = key.split('/')[0]
        if atelier.manifest_clips(look, documents[look]).get(key) != after:
            raise ValueError(f'Clip changed after import: {key}')
        atelier.set_clip(documents[look], key, before)
        edits[atelier.manifest_path(look)] = atelier.manifest_bytes(documents[look])
    references = {
        path for look, document in documents.items() for path, _ in atelier.bindings(look, document)
    }
    permitted_images = {
        png_prefix(key.split('/')[0]) + name
        for _, after in receipt['batches'].values() for key, entry in after.items() for name in entry['images']
        if '/life041/' in name
    }
    for name, installed_hash in receipt['images'].items():
        if name not in permitted_images or atelier.sha(live(name)) != installed_hash:
            raise ValueError(f'PNG changed after import: {name}')
        if name not in references:
            edits[name] = None
    if receipt['nativeWalk'] is not None:
        if 'W' not in receipt['batches']:
            raise ValueError('Only a W rollback can restore a Cat walk record')
        before, after = receipt['nativeWalk']
        status = atelier.decode(live(atelier.NATIVE_WALKS))
        if status['looks'].get('yoruichi_cat') != after:
            raise ValueError('Native Cat admission changed after import')
        status['looks']['yoruichi_cat'] = before
        edits[atelier.NATIVE_WALKS] = atelier.encode(status)
    edits[RESOURCE] = atelier.encode(metadata) if metadata['batches'] else None
    for path, snapshot in receipt['originals'].items():
        if path not in edits or path.endswith('.png'):
            raise ValueError(f'Undeclared rollback backup {path}')
        if atelier.sha(live(path)) != snapshot['installedSha256']:
            continue
        previous = snapshot['text'].encode('utf-8') if snapshot['text'] is not None else None
        if atelier.decode(previous or b'null') != atelier.decode(edits[path] or b'null'):
            raise ValueError(f'Rollback backup metadata does not match the previous state: {path}')
        edits[path] = previous
    return edits


def verify_candidate(work, changes, starting_stamp):
    candidate = work / 'candidate'
    pack = candidate / atelier.PACK_ROOT
    shutil.copytree(PACKS, pack)
    if atelier.pack_stamp(candidate) != starting_stamp:
        raise ValueError('The local pack changed while preparing the candidate')
    for name, data in changes.items():
        atelier.write_file(candidate, name, data)
    index = build_index(pack)
    count = atelier.expected_keys(candidate)
    atelier.validate_handoffs(candidate)
    index_bytes = atelier.encode(index)
    return index_bytes, count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    for name in ('check', 'apply'):
        action = commands.add_parser(name)
        action.add_argument('--source', required=True, type=Path, help='extracted, separate art delivery')
        action.add_argument('--batches', choices=tuple(resources.BATCHES), required=True, nargs='+')
    commands.add_parser('rollback').add_argument('--receipt', required=True, type=Path)
    args = parser.parse_args()
    directory = ROOT / 'artifacts' / 'atelier-import'
    report = {'command': args.command, 'accepted': [], 'matched': [], 'ok': False}

    @lru_cache(maxsize=None)
    def live(name):
        return atelier.read_file(ROOT, name)

    try:
        with atelier.import_lock(directory), tempfile.TemporaryDirectory(prefix='life041-', dir=directory) as tmp:
            work = Path(tmp)
            start = atelier.pack_stamp(ROOT)
            receipt = None
            if args.command == 'rollback':
                changes = plan_rollback(atelier.decode(args.receipt.read_bytes()), live)
            else:
                if args.source.resolve().is_relative_to(PACKS.resolve()):
                    raise ValueError('Use a delivery tree outside the runtime pack')
                with redirect_stdout(sys.stderr):
                    base = baseline(work)
                    batches = set(args.batches)
                    delivery = verified_delivery(args.source.resolve(), work, base, batches)
                    changes, receipt = plan_apply(base, delivery, live, batches, report)
            index, report['clipCount'] = verify_candidate(work, changes, start)
            if atelier.decode(live(atelier.INDEX)) != atelier.decode(index):
                changes[atelier.INDEX] = index
            if args.command != 'check' and changes:
                if atelier.pack_stamp(ROOT) != start:
                    raise ValueError('The local pack changed during candidate verification')
                snapshot = {name: live(name) for name in changes}
                if receipt is not None:
                    receipt.update(version=1, contract=resources.REGISTRY['contract'], base=resources.REGISTRY['base'])
                    name = f"life041-{uuid4().hex}/receipt.json"
                    atelier.write_file(directory, name + '.pending', atelier.encode(receipt))
                    try:
                        atelier.write_transaction(changes, snapshot)
                        (directory / (name + '.pending')).replace(directory / name)
                    except (OSError, ValueError, KeyboardInterrupt):
                        if all(atelier.read_file(ROOT, path) == data for path, data in changes.items()):
                            atelier.write_transaction(snapshot, changes)
                        if all(atelier.read_file(ROOT, path) == data for path, data in snapshot.items()):
                            (directory / (name + '.pending')).unlink(missing_ok=True)
                        raise
                    report['receipt'] = str(directory / name)
                else:
                    atelier.write_transaction(changes, snapshot)
            report['ok'] = True
    except KeyboardInterrupt:
        report['error'] = 'CL-041.1 import interrupted'
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError, zipfile.BadZipFile) as error:
        report['error'] = str(error)
    print(atelier.encode(report).decode('utf-8'), end='')
    return 0 if report['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
