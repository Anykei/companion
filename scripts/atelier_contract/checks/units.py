"""Read-only preflight on an already merged, trusted checkout. Python 3.12 and Node 24.
Does not import assets, approve walks, check artwork or test the running application.
"""
import argparse
import csv
import json
from pathlib import Path
import subprocess
import sys

KIT = Path(__file__).resolve().parents[1]
CONTRACT = json.loads((KIT / 'contract/units.json').read_text(encoding='utf8'))
UNITS = CONTRACT['units']


def read_handoffs(source):
    values = {}
    with source.open(encoding='utf-8-sig', newline='') as stream:
        for row in csv.DictReader(stream, delimiter=';'):
            if row['Партия'] != 'C1':
                continue
            key = '/'.join(row[name] for name in ['lookId', 'view', 'action', 'variant', 'phase'])
            if key in values:
                raise ValueError(f'Duplicate handoff key {key}')
            values[key] = (row['Смена опоры, мс'] or '').strip()
    return values


def valid_handoff(raw, frames):
    if not raw or not raw.isascii() or not raw.isdecimal():
        return False
    t = 0
    for _, ms in frames[:-1]:
        t += ms
        if int(raw) == t and t > 0:
            return True
    return False


def check(repo, worklist, requested, checks_directory=KIT / 'checks'):
    selected = set()
    for name in requested:
        group = [k for k in UNITS if k == name or k.split('/')[0] == name or name == 'all']
        if not group:
            raise ValueError('Unknown unit or lot ' + name)
        selected.update(group)
    run = subprocess.run(['node', str(checks_directory / 'artist.mjs')], cwd=repo,
                         capture_output=True, encoding='utf8')
    if run.returncode and not run.stdout:
        raise RuntimeError(run.stderr.strip())
    diag = json.loads(run.stdout)
    problems = diag['problems']
    global_issues = list(problems['base'])
    by_key = {}
    path = repo / 'web/atelier/packs/storm/looks'
    for name, old in CONTRACT['baseKeys'].items():
        look, view = name.split('/')
        manifest = json.loads((path / look / 'manifest.json').read_text(encoding='utf8'))
        for c in manifest['views'][view]['clips']:
            key = name + '/' + '/'.join(c[k] for k in ('action', 'variant', 'phase'))
            if key in by_key:
                global_issues.append('Duplicate ' + key)
            by_key[key] = c
        global_issues.extend('Lost ' + name + '/' + k for k in old if name + '/' + k not in by_key)
    handoffs = read_handoffs(worklist)
    states = {}
    for unit, rows in UNITS.items():
        lot, look, *_ = unit.split('/')
        issues = []
        if lot == 'A':
            issues.extend(x for x in problems['walk'] if x.startswith((look + '/', look + ':')))
            if not all(any(r['id'] == look + '/' + d for r in diag['walk']) for d in ('left','right')):
                issues.append('Missing directional walk metrics')
        times = {}
        for spec in rows:
            key = spec['key']
            c = by_key.get(key)
            if c is None:
                issues.append('Missing ' + key)
                continue
            issues.extend(x for x in problems['eyes'] + problems['extra'] if x.startswith(key + ':'))
            if any(c.get(k) != spec[k] for k in ('from', 'to')):
                issues.append('Wrong pose ' + key)
            if lot == 'A':
                if c.get('direction') != c.get('variant'):
                    issues.append('Wrong walk direction ' + key)
                continue
            frames = c['source'].get('frames', [])
            if not frames or frames[0][0] != spec['first'] or frames[-1][0] != spec['last']:
                issues.append('Contract join ' + key)
            if lot == 'C1':
                raw = handoffs.get(key)
                if valid_handoff(raw, frames):
                    times[key] = int(raw)
                else:
                    issues.append('Missing or invalid handoffMs ' + key)
        states[unit] = {'structuralPass': not issues, 'issues': issues}
        if times:
            states[unit]['handoffMs'] = times
    ok = not global_issues and all(states[k]['structuralPass'] for k in selected)
    return dict(baseIssues=global_issues, clipCount=len(by_key), required=sorted(selected),
                selectedPassed=ok, units=states)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('repo', type=Path)
    parser.add_argument('--worklist', type=Path, default=KIT / 'contract/worklist.csv')
    parser.add_argument('--require', nargs='+', default=[],
                        help='A, B, C1, C2, all or exact unit IDs separated by spaces')
    args = parser.parse_args()
    result = check(args.repo.resolve(), args.worklist, args.require)
    print(json.dumps(result, indent=2, ensure_ascii=True))
    return 0 if result['selectedPassed'] else 1


if __name__ == '__main__':
    sys.exit(main())
