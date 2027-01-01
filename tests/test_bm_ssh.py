import sys
import threading
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase, TestCase
from unittest.mock import Mock, patch

import bm_ssh
from bm_ssh import ListenerIdentity, ListenerProbe


SYSTEM_SSH = r"C:\Windows\System32\OpenSSH\ssh.exe"


def windows_snapshot(listeners=None, process=None):
    windows = Mock()
    windows.listeners.return_value = [(True, 123)] if listeners is None else listeners
    windows.process.return_value = (SYSTEM_SSH.lower(), 99) if process is None else process
    windows.expected_image.return_value = SYSTEM_SSH
    return windows


class ListenerClassificationTests(TestCase):
    def test_requires_exact_system_image_and_stable_process_creation(self):
        windows = windows_snapshot()
        self.assertEqual(bm_ssh._classify(windows), ListenerProbe("verified", ListenerIdentity(123, 99)))
        windows.process.side_effect = [(SYSTEM_SSH, 99), (SYSTEM_SSH, 100)]
        self.assertEqual(bm_ssh._classify(windows), ListenerProbe("unknown"))
        windows.process.side_effect = None
        windows.process.return_value = (r"D:\tools\ssh.exe", 99)
        self.assertEqual(bm_ssh._classify(windows), ListenerProbe("foreign"))

    def test_rejects_non_ipv4_loopback_or_additional_listeners(self):
        for listeners, state in (([], "missing"), ([(False, 123)], "foreign"),
                                 ([(True, 123), (False, 123)], "foreign"),
                                 ([(True, 123), (True, 456)], "foreign")):
            with self.subTest(listeners=listeners):
                windows = windows_snapshot(listeners)
                self.assertEqual(bm_ssh._classify(windows), ListenerProbe(state))
                windows.process.assert_not_called()

    def test_rechecks_ownership_after_inspecting_the_process(self):
        windows = windows_snapshot()
        windows.listeners.side_effect = [[(True, 123)], [(True, 456)]]
        self.assertEqual(bm_ssh._classify(windows), ListenerProbe("unknown"))
        windows = windows_snapshot()
        windows.process.side_effect = OSError("permission denied")
        with patch.object(bm_ssh, "_windows", return_value=windows):
            self.assertEqual(bm_ssh._probe_windows(), ListenerProbe("unknown"))

    def test_win32_row_parser_checks_both_families_and_ignores_other_ports(self):
        windows = object.__new__(bm_ssh._Windows)
        target_port = int.from_bytes(bm_ssh.RADXA_PORT.to_bytes(2, "big"), sys.byteorder)
        loopback = int.from_bytes(b"\x7f\x00\x00\x01", sys.byteorder)
        ipv4 = [bm_ssh._Tcp4Row(local_port=target_port, local_address=loopback, pid=123),
                bm_ssh._Tcp4Row(local_port=target_port + 1, local_address=loopback, pid=456)]
        ipv6 = [bm_ssh._Tcp6Row(local_port=target_port, pid=789)]
        with patch.object(windows, "_rows", side_effect=[ipv4, ipv6]) as rows:
            self.assertEqual(windows.listeners(), [(True, 123), (False, 789)])
        self.assertEqual([call.args[0] for call in rows.call_args_list], [bm_ssh.AF_INET, bm_ssh.AF_INET6])


class ListenerProbeTests(IsolatedAsyncioTestCase):
    async def test_other_platforms_do_not_load_windows_apis(self):
        with patch.object(bm_ssh, "sys", SimpleNamespace(platform="linux")), patch.object(bm_ssh, "_probe_windows") as call:
            self.assertEqual(await bm_ssh.probe_radxa_listener(), ListenerProbe("unsupported"))
        call.assert_not_called()

    async def test_windows_probe_runs_off_the_event_loop(self):
        caller = threading.get_ident()

        def verify():
            self.assertNotEqual(threading.get_ident(), caller)
            return ListenerProbe("verified", ListenerIdentity(123, 99))

        with patch.object(bm_ssh, "sys", SimpleNamespace(platform="win32")), patch.object(bm_ssh, "_probe_windows", verify):
            self.assertEqual(await bm_ssh.probe_radxa_listener(), ListenerProbe("verified", ListenerIdentity(123, 99)))

    async def test_timeout_remains_unknown_and_does_not_block_the_loop(self):
        release = threading.Event()
        try:
            with (
                patch.object(bm_ssh, "sys", SimpleNamespace(platform="win32")),
                patch.object(bm_ssh, "_probe_windows", lambda: release.wait()),
                patch.object(bm_ssh, "PROBE_TIMEOUT", 0.02),
            ):
                self.assertEqual(await bm_ssh.probe_radxa_listener(), ListenerProbe("unknown"))
        finally:
            release.set()
