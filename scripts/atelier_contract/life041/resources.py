"""Published metadata for independently accepted CL-041.1 art batches."""

import hashlib
import json
from pathlib import Path
import re

from . import check_041


RESOURCE = 'storm/life041.json'
REGISTRY = check_041.read(check_041.DEFS / 'registry.json')
BATCHES = {
    batch: {row['key']: row for row in REGISTRY['rows'] if row['batch'] == batch}
    for batch in ('L1', 'L2', 'L3', 'W')
}
LOOKS = sorted(REGISTRY['baseline'])
HASH = re.compile(r'[0-9a-f]{64}')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def clip_digest(clip):
    data = json.dumps(clip, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')
    return digest(data)


def default_document():
    return {'version': 1, 'contract': REGISTRY['contract'], 'base': REGISTRY['base'], 'batches': {}}


def read_document(raw):
    if raw is None:
        return default_document()
    value = json.loads(raw, object_pairs_hook=check_041.unique)
    if (not isinstance(value, dict) or set(value) != set(default_document())
            or any(value[field] != default_document()[field] for field in ('version', 'contract', 'base'))
            or not isinstance(value['batches'], dict)):
        raise ValueError(f'Unsupported resource {RESOURCE}')
    for batch, entries in value['batches'].items():
        if batch not in BATCHES or not isinstance(entries, dict) or set(entries) != BATCHES[batch].keys():
            raise ValueError(f'Invalid published batch {batch}')
        fields = {'clipSha256', 'images'} if batch == 'W' else {'clipSha256', 'images', 'cue'}
        for key, entry in entries.items():
            if not isinstance(entry, dict) or set(entry) != fields or not isinstance(entry['images'], dict):
                raise ValueError(f'Invalid metadata for {key}')
    return value


def life_keys(raw):
    return {
        key for batch in read_document(raw)['batches'] if batch != 'W' for key in BATCHES[batch]
    }


def frame_paths(clip):
    return sorted({frame[0] for frame in clip['source']['frames']})


def join_signature(view, ref):
    if ref == 'view.still':
        return view['still'], view['anchors'], view['zones']
    clip = check_041.mapclips(view)[ref.removesuffix('@0')]
    geometry = clip.get('geometry', [{}])[0]
    return (
        clip['source']['frames'][0][0],
        {**view['anchors'], **geometry.get('anchors', {})},
        geometry.get('zones', view['zones']),
    )


def inspect_resource(packs, documents):
    resource = packs / RESOURCE
    metadata = read_document(resource.read_bytes() if resource.is_file() else None)
    for batch, clips in metadata['batches'].items():
        for key, entry in clips.items():
            row = BATCHES[batch][key]
            look, view = row['lookId'], row['view']
            view_data = documents[f'storm/looks/{look}/manifest.json']['views'][view]
            address = '/'.join(row[field] for field in check_041.FIELDS)
            clip = check_041.mapclips(view_data).get(address)
            if not clip or clip_digest(clip) != entry['clipSha256']:
                raise ValueError(f'Stale published CL-041.1 clip {key}')
            root = packs / 'storm' / 'looks' / look
            paths = frame_paths(clip)
            if paths != sorted(entry['images']) or any(
                not HASH.fullmatch(entry['images'][name])
                or check_041.digest(root / Path(name)) != entry['images'][name] for name in paths
            ):
                raise ValueError(f'Stale published CL-041.1 images {key}')
            if batch != 'W':
                join = REGISTRY['joins'][row['join']]
                if join_signature(view_data, join['ref']) != (join['path'], join['anchors'], join['zones']):
                    raise ValueError(f'Stale published CL-041.1 pose {key}')
            check_041.validate_clip(clip, row, REGISTRY, lambda _, name: root / name, entry.get('cue'))
