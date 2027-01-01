import copy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts import integrate_atelier as atelier
from scripts import integrate_life041 as life
from scripts.atelier_contract.life041 import resources


class LifeImportTest(unittest.TestCase):
    def setUp(self):
        area = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(area)
        self.live = {}
        self.frozen = {}
        self.revision = dict(version=1, contract=resources.REGISTRY['contract'], base=resources.REGISTRY['base'])
        self.batches = {batch: {} for batch in resources.BATCHES}
        self.look = 'storm'
        self.manifest = atelier.manifest_path(self.look)
        self.old = {'schemaVersion': 1, 'characterId': 'yoruichi', 'lookId': self.look,
                    'views': {view: {'still': view + '/still.png', 'clips': []}
                              for view in ('full', 'head', 'torso')}}
        self.old['views']['full']['clips'].append(self.clip('full/still.png', 'idle', 'base', 'hold'))
        self.documents = {}
        self.delivery = self.root / 'incoming'
        self.enterContext(patch.object(resources, 'BATCHES', self.batches))
        self.enterContext(patch.object(resources, 'LOOKS', [self.look]))
        for batch, view in [('L1', 'full'), ('L2', 'torso'), ('L3', 'head')]:
            key = f'{self.look}/{view}/life/solo/micro'
            name = f'{view}/life041/{batch.lower()}/solo/001.png'
            atelier.write_file(self.delivery, 'runtime/' + life.png_prefix(self.look) + name, batch.encode())
            self.batches[batch][key] = {'lookId': self.look, 'batch': batch, 'view': view}
            self.documents[key] = self.clip(name, 'life', 'solo', 'micro')
        self.write_frozen()

    @staticmethod
    def clip(image, action, variant, phase):
        return {'source': {'type': 'frames', 'frames': [[image, 200]]}, 'action': action,
                'variant': variant, 'phase': phase}

    def write_frozen(self):
        path = self.manifest.removeprefix(atelier.PACK_ROOT)
        atelier.write_file(self.root, 'base/' + path, atelier.manifest_bytes(self.old))
        self.frozen[path] = self.root / 'base' / path
        self.live[self.manifest] = atelier.manifest_bytes(self.old)

    def plan(self, batches):
        chosen = {key: row for batch in batches for key, row in self.batches[batch].items()}
        cues = {key: {'firstMs': 25, 'apexMs': 30, 'releaseMs': 40} for key in chosen if '/life/' in key}
        delivery = self.delivery, chosen, cues, {self.look: self.documents}
        report = {'accepted': [], 'matched': []}
        edits, receipt = life.plan_apply(self.frozen, delivery, self.live.get, set(batches), report)
        return edits, dict(receipt, **self.revision)

    def publish(self, changes):
        for name, value in changes.items():
            if value is None:
                self.live.pop(name, None)
            else:
                self.live[name] = value

    def test_complete_batches_are_idempotent_and_rollback_preserves_other_changes(self):
        for batch in ('L1', 'L2', 'L3'):
            changes, receipt = self.plan([batch])
            self.publish(changes)
            if batch == 'L2':
                middle = receipt
            self.assertEqual(self.plan([batch])[0], {})
        current = atelier.decode(self.live[self.manifest])
        current['views']['full']['clips'][0]['exampleLocalEdit'] = True
        self.live[self.manifest] = atelier.manifest_bytes(current)
        self.publish(life.plan_rollback(middle, self.live.get))
        metadata = resources.read_document(self.live[life.RESOURCE])
        self.assertEqual(set(metadata['batches']), {'L1', 'L3'})
        current = atelier.decode(self.live[self.manifest])
        self.assertTrue(current['views']['full']['clips'][0]['exampleLocalEdit'])
        self.assertEqual(current['views']['torso']['clips'], [])
        self.assertNotIn(life.png_prefix(self.look) + 'torso/life041/l2/solo/001.png', self.live)

    def test_refuses_a_competing_clip_change_or_an_image_collision(self):
        key = next(iter(self.batches['L1']))
        path = life.png_prefix(self.look) + self.documents[key]['source']['frames'][0][0]
        self.live[path] = b'local PNG bytes'
        with self.assertRaisesRegex(ValueError, 'Incompatible PNG'):
            self.plan(['L1'])
        del self.live[path]
        changes, _ = self.plan(['L1'])
        self.publish(changes)
        local = atelier.decode(self.live[self.manifest])
        atelier.manifest_clips(self.look, local)[key]['direction'] = 'up'
        self.live[self.manifest] = atelier.manifest_bytes(local)
        with self.assertRaisesRegex(ValueError, 'Locally modified'):
            self.plan(['L1'])

    def test_refuses_invalid_or_incomplete_delivery_checksums(self):
        member = self.root / 'clip.png'
        member.write_bytes(b'current bytes')
        sums = self.root / 'SHA256SUMS'
        tree = {'SHA256SUMS': sums, 'clip.png': member}
        sums.write_text(f"{'0' * 64}  clip.png\n", encoding='utf8')
        with self.assertRaisesRegex(ValueError, 'bad checksum'):
            resources.check_041.verify_list(tree)
        sums.write_text('', encoding='utf8')
        with self.assertRaisesRegex(ValueError, 'checksum coverage'):
            resources.check_041.verify_list(tree)

    def test_rolls_back_after_interrupted_write(self):
        first = self.root / 'first.json'
        first.write_bytes(b'old')
        snapshot = {'first.json': b'old', 'second.json': None}
        writes = {'first.json': b'new', 'second.json': b'new'}
        real_write = atelier.write_file

        def fail_second(root, name, data):
            if name == 'second.json':
                raise OSError('simulated interrupted write')
            real_write(root, name, data)

        with patch.object(atelier, 'ROOT', self.root), patch.object(atelier, 'write_file', fail_second):
            with self.assertRaisesRegex(OSError, 'interrupted'):
                atelier.write_transaction(writes, snapshot)
        self.assertEqual(first.read_bytes(), b'old')
        self.assertFalse((self.root / 'second.json').exists())

    def test_changes_to_cat_walk_revoke_only_the_cat_admission(self):
        self.look = 'yoruichi_cat'
        self.manifest = atelier.manifest_path(self.look)
        self.old = copy.deepcopy(self.old)
        self.old['lookId'] = self.look
        old_image = 'full/old.png'
        old_clip = self.clip(old_image, 'walk', 'right', 'in')
        self.old['views']['full']['clips'].append(old_clip)
        self.write_frozen()
        base_name = life.png_prefix(self.look) + old_image
        relative = base_name.removeprefix(atelier.PACK_ROOT)
        atelier.write_file(self.root, 'base/' + relative, b'old walk image')
        self.frozen[relative] = self.root / 'base' / relative
        self.live[base_name] = b'old walk image'
        new_image = 'full/life041/w/right/in/001.png'
        atelier.write_file(self.delivery, 'runtime/' + life.png_prefix(self.look) + new_image, b'new walk image')
        key = f'{self.look}/full/walk/right/in'
        self.batches['W'][key] = {'lookId': self.look, 'batch': 'W', 'view': 'full'}
        self.documents[key] = self.clip(new_image, 'walk', 'right', 'in')
        old_admission = {'version': 1, 'looks': {'storm': {'revision': 1}, self.look: {'revision': 2}}}
        self.live[atelier.NATIVE_WALKS] = atelier.encode(old_admission)
        with patch.object(resources, 'LOOKS', [self.look]):
            edits, receipt = self.plan(['W'])
            self.publish(edits)
            self.assertEqual(atelier.decode(self.live[atelier.NATIVE_WALKS])['looks'], {'storm': {'revision': 1}})
            self.publish(life.plan_rollback(receipt, self.live.get))
        self.assertEqual(atelier.decode(self.live[atelier.NATIVE_WALKS]), old_admission)
