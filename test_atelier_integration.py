"""Tests for the boundaries of the Atelier delivery transaction."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from scripts import integrate_atelier as atelier


def report():
    return {name: [] for name in ('accepted', 'matched', 'retained', 'missing', 'conflicts')}


class AtelierIntegrationTests(TestCase):
    def test_selects_units_by_full_key_and_groups_are_additive(self):
        names = atelier.unit_names(['C1', 'B/storm/down', 'B/storm/down'])
        self.assertEqual(names, ['B/storm/down', 'C1/storm', 'C1/yoruichi', 'C1/yoruichi_cat'])
        with self.assertRaisesRegex(ValueError, 'Unknown unit'):
            atelier.unit_names(['B/storm/sideways'])

    def test_three_way_merge_counts_frame_bytes_as_changes(self):
        base = ({'action': 'look'}, {'full/pose.png': 'old'})
        current = (base[0], {'full/pose.png': 'local'})
        offered = (base[0], {'full/pose.png': 'artist'})
        result = report()
        self.assertEqual(atelier.merge_value('match', base, current, current, result), current)
        self.assertEqual(atelier.merge_value('local', base, current, base, result), current)
        self.assertEqual(atelier.merge_value('artist', base, base, offered, result), offered)
        self.assertEqual(atelier.merge_value('both', base, current, offered, result), current)
        self.assertEqual(result, {'accepted': ['artist'], 'matched': ['match'], 'retained': ['local'],
                                  'missing': [], 'conflicts': ['both']})

    def test_rejects_hash_mismatch_before_a_delivery_can_modify_the_tree(self):
        with TemporaryDirectory() as temporary:
            delivery = Path(temporary)
            (delivery / 'artist-file.png').write_bytes(b'changed content')
            (delivery / 'SHA256SUMS').write_text(f"{'0' * 64}  artist-file.png\n", encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'Checksum mismatch'):
                atelier.read_delivery(delivery)

    def test_rejects_paths_that_cannot_be_checked_out_on_windows(self):
        for path in ('full/Con.png', 'full/COM².png', 'full/still.png ', 'full/name|view.png', 'head\n/still.png'):
            with self.subTest(path=path), self.assertRaises(ValueError):
                atelier.relative_path(path)

    def test_transaction_refuses_a_later_edit_and_restores_an_interrupted_write(self):
        with TemporaryDirectory() as temporary, patch.object(atelier, 'ROOT', Path(temporary)):
            root = Path(temporary)
            (root / 'first').write_bytes(b'original')
            (root / 'second').write_bytes(b'original')
            before = {'first': b'original', 'second': b'original'}
            changes = {'first': b'imported', 'second': b'imported'}
            (root / 'second').write_bytes(b'newer')
            with self.assertRaisesRegex(ValueError, 'changed during verification'):
                atelier.write_transaction(changes, before)
            self.assertEqual((root / 'first').read_bytes(), b'original')
            (root / 'second').write_bytes(b'original')
            save = atelier.write_file

            def interrupted(folder, name, data):
                if name == 'second' and data == b'imported':
                    raise OSError('simulated IO failure')
                save(folder, name, data)

            with patch.object(atelier, 'write_file', side_effect=interrupted):
                with self.assertRaisesRegex(OSError, 'simulated IO failure'):
                    atelier.write_transaction(changes, before)
            self.assertTrue(all((root / name).read_bytes() == value for name, value in before.items()))

            def interrupted_after_write(folder, name, data):
                save(folder, name, data)
                if name == 'second' and data == b'imported':
                    raise KeyboardInterrupt()

            with patch.object(atelier, 'write_file', side_effect=interrupted_after_write):
                with self.assertRaises(KeyboardInterrupt):
                    atelier.write_transaction(changes, before)
            self.assertTrue(all((root / name).read_bytes() == value for name, value in before.items()))

    def test_rollback_preserves_later_independent_units_and_blocks_conflicts(self):
        with TemporaryDirectory() as temporary, patch.object(atelier, 'ROOT', Path(temporary)):
            root = Path(temporary)
            imported, later = 'B/storm/down', 'B/storm/up'
            key = atelier.contract.UNITS[imported][0]['key']
            later_key = atelier.contract.UNITS[later][0]['key']
            clip = {'action': 'look', 'variant': 'down', 'phase': 'micro', 'source': {'type': 'frames', 'frames': []}}
            later_clip = {**clip, 'variant': 'up'}
            for look in atelier.LOOKS:
                views = {name: {'still': f'{name}/still.png', 'clips': []} for name in ('head', 'torso', 'full')}
                document = {'characterId': 'yoruichi', 'lookId': look, 'views': views}
                if look == 'storm':
                    atelier.set_clip(document, key, clip)
                    atelier.set_clip(document, later_key, later_clip)
                atelier.write_file(root, atelier.manifest_path(look), atelier.manifest_bytes(document))
            old_entry, later_entry = {'keys': [key]}, {'keys': [later_key]}
            atelier.write_file(root, atelier.DELIVERIES, atelier.encode({'version': 1, 'units': {imported: old_entry, later: later_entry}}))
            receipt = root / 'receipt.json'
            manifest = atelier.manifest_path('storm')
            receipt.write_bytes(atelier.encode({'version': 1, 'images': {}, 'clips': {key: [None, clip]},
                'tables': {atelier.DELIVERIES: {imported: [None, old_entry]}},
                'beforeAfter': {manifest: [None, 'older'], atelier.DELIVERIES: [None, 'older']}}))
            def live(name):
                return atelier.read_file(root, name)

            result = report()
            changed = atelier.plan_rollback(receipt, result, live)
            self.assertEqual(result['conflicts'], [])
            self.assertEqual(json.loads(changed[atelier.DELIVERIES])['units'], {later: later_entry})
            self.assertEqual(atelier.manifest_clips('storm', json.loads(changed[manifest])), {later_key: later_clip})
            atelier.write_file(root, atelier.DELIVERIES, atelier.encode({'version': 1, 'units': {imported: {'keys': []}}}))
            result = report()
            atelier.plan_rollback(receipt, result, live)
            self.assertEqual(result['conflicts'], [f'{atelier.DELIVERIES}: {imported}'])
