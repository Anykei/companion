"""Stage the known ART-J delivery for the development viewer, without running it."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
EXPECTED = 'a8c62fb97a5977c015548ca13197f5c32ae76abb533f5e9d696e9bc364cd3843'
LOOKS = {'storm', 'yoruichi', 'yoruichi_cat'}
PREFIX = 'web/atelier/packs/storm/looks/'
BASE_PREVIEW = {
    'storm/full/still.png': 'preview/base/storm/still.png',
    'storm/full/life/edge_2.png': 'preview/base/storm/edge_2.png',
    'yoruichi/full/still.png': 'preview/base/yoruichi/still.png',
    'yoruichi/full/edge1.png': 'preview/base/yoruichi/edge1.png',
    'yoruichi_cat/full/still.png': 'preview/base/yoruichi_cat/still.png',
    'yoruichi_cat/full/edge2.png': 'preview/base/yoruichi_cat/edge2.png',
}


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def stage(archive: Path, destination: Path) -> None:
    if digest(archive.read_bytes()) != EXPECTED:
        raise ValueError('SHA-256 архива не совпадает с проверенной поставкой ART-J')
    with zipfile.ZipFile(archive) as source:
        names = source.namelist()
        if len(names) != 621 or len(set(names)) != len(names):
            raise ValueError('Неожиданный состав или дубликаты в архиве')
        if any('\\' in n or PurePosixPath(n).is_absolute() or '..' in PurePosixPath(n).parts for n in names):
            raise ValueError('Недопустимый путь в архиве')
        lines = source.read('SHA256SUMS.txt').decode('utf-8').splitlines()
        checks = {}
        for line in lines:
            if len(line) < 67 or line[64:66] != '  ' or line[66:] in checks:
                raise ValueError('Некорректная ведомость SHA-256')
            checks[line[66:]] = line[:64]
        if set(checks) != set(names) - {'SHA256SUMS.txt'}:
            raise ValueError('Ведомость не соответствует составу архива')
        for name, expected in checks.items():
            if digest(source.read(name)) != expected:
                raise ValueError(f'Ошибка SHA-256: {name}')

        selected: dict[str, bytes] = {}
        deltas = [n for n in names if n.startswith('jumps/') and n.endswith('.json')]
        images = [n for n in names if n.startswith(PREFIX) and n.endswith('.png')]
        if len(deltas) != 30 or len(images) != 365:
            raise ValueError('Неожиданное количество дельт или рисунков')
        for name in deltas:
            parts = PurePosixPath(name).parts
            if len(parts) != 3 or parts[1] not in LOOKS:
                raise ValueError(f'Недопустимая дельта: {name}')
            selected[name] = source.read(name)
        for name in images:
            relative = name.removeprefix(PREFIX)
            if PurePosixPath(relative).parts[0] not in LOOKS:
                raise ValueError(f'Недопустимый облик: {name}')
            selected['looks/' + relative] = source.read(name)

        bases = {}
        for relative, preview in BASE_PREVIEW.items():
            base = (ROOT / PREFIX / relative).read_bytes()
            if digest(base) != digest(source.read(preview)):
                raise ValueError(f'Базовый стык отличается от поставки: {relative}')
            selected['looks/' + relative] = base
            bases[relative] = digest(base)
        for name in deltas:
            data = json.loads(selected[name])
            look = data['lookId']
            if look != PurePosixPath(name).parts[1] or data['view'] != 'full':
                raise ValueError(f'Несогласованная дельта: {name}')
            for frame, duration in data['clip']['source']['frames']:
                if 'looks/' + look + '/' + frame not in selected or not isinstance(duration, (int, float)) or duration <= 0:
                    raise ValueError(f'Недоступный кадр: {name}: {frame}')

        receipt = {'archive_sha256': EXPECTED, 'archive_members': len(names),
                   'verified_sha256_entries': len(checks), 'base_files': bases,
                   'files': {name: digest(data) for name, data in sorted(selected.items())},
                   'native_jump_enabled': False}
        selected['receipt.json'] = (json.dumps(receipt, ensure_ascii=False, indent=2) + '\n').encode('utf-8')

    if destination.exists():
        existing = {p.relative_to(destination).as_posix() for p in destination.rglob('*') if p.is_file()}
        if existing == set(selected) and all((destination / name).is_file() and digest((destination / name).read_bytes()) == digest(data)
                                             for name, data in selected.items() if name != 'receipt.json'):
            (destination / 'receipt.json').write_bytes(selected['receipt.json'])
            print(f'Поставка уже проверена: {destination}')
            return
        raise ValueError(f'Каталог уже существует и отличается: {destination}')
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.art-j-', dir=destination.parent) as tmp:
        candidate = Path(tmp) / 'candidate'
        for name, data in selected.items():
            path = candidate / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        candidate.rename(destination)
    print(f'Проверено и подготовлено: {destination} ({len(selected) - 1} файлов)')


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path)
    parser.add_argument('--output', type=Path, default=ROOT / 'artifacts/art-j-preview')
    args = parser.parse_args()
    try:
        stage(args.archive, args.output)
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        parser.exit(1, f'ART-J: {error}\n')


if __name__ == '__main__':
    main()
