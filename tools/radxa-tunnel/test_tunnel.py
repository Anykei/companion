import argparse
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import socket
import subprocess
import unittest
from unittest.mock import Mock, call, patch

import tunnel


def arguments(**overrides):
    settings = dict(ssh="fixture@radxa.test", port=1235, remote_port=8012, ssh_port=22, identity_file=None,
                    interactive=False)
    return argparse.Namespace(**(settings | overrides))


class TunnelTests(unittest.TestCase):
    def setUp(self):
        self.output = StringIO()
        self.enterContext(redirect_stdout(self.output))
        self.enterContext(redirect_stderr(self.output))

    def test_chat_api_is_forwarded_only_on_loopback(self):
        command = tunnel.ssh_command(arguments(), "system-ssh")
        self.assertEqual(command[command.index("-L") + 1], "127.0.0.1:1235:127.0.0.1:8012")
        self.assertEqual(command[command.index("-F") + 1], "none")
        self.assertEqual(command[-1], "fixture@radxa.test")
        self.assertTrue({"-N", "-T", "-a", "-x", "StrictHostKeyChecking=yes", "BatchMode=yes",
                         "ExitOnForwardFailure=yes", "ServerAliveInterval=20", "ServerAliveCountMax=3"} <= set(command))

    def test_invalid_cli_values_cannot_be_used_as_ssh_arguments(self):
        for value in ("0", "65536", "bad"):
            with self.subTest(port=value), self.assertRaises(argparse.ArgumentTypeError):
                tunnel.port(value)
        for value in ("-oProxyCommand=anything", "fixture@radxa.test -D 1234", "fixture"):
            with self.subTest(target=value), self.assertRaises(argparse.ArgumentTypeError):
                tunnel.ssh_target(value)

    def test_interactive_mode_uses_the_terminal_and_keeps_host_key_checks(self):
        child = Mock()
        child.poll.return_value = None
        child.wait.side_effect = [KeyboardInterrupt(), 0]
        with patch.object(tunnel, "probe_bind"), patch.object(tunnel.subprocess, "Popen", return_value=child) as spawn:
            self.assertEqual(tunnel.supervise(arguments(interactive=True), "system-ssh"), 0)
        command = spawn.call_args.args[0]
        self.assertIn("BatchMode=no", command)
        self.assertIn("StrictHostKeyChecking=yes", command)
        self.assertIsNone(spawn.call_args.kwargs["stdin"])
        self.assertIsNone(spawn.call_args.kwargs["stdout"])
        child.terminate.assert_called_once_with()

    def test_busy_port_never_spawns_ssh(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            with patch.object(tunnel.subprocess, "Popen") as spawn:
                status = tunnel.supervise(arguments(port=listener.getsockname()[1]), "system-ssh")
            self.assertEqual(status, 2)
            spawn.assert_not_called()
            self.assertNotEqual(listener.getsockname()[1], 0)

    def test_persistent_startup_failures_stop_after_the_backoff_series(self):
        failed = Mock()
        failed.wait.return_value = failed.poll.return_value = 255
        with (
            patch.object(tunnel, "probe_bind") as probe,
            patch.object(tunnel.subprocess, "Popen", return_value=failed) as spawn,
            patch.object(tunnel.time, "sleep") as pause,
        ):
            self.assertEqual(tunnel.supervise(arguments(), "system-ssh"), 1)
        self.assertEqual(spawn.call_count, 6)
        self.assertEqual(probe.call_args_list, [call(1235)] * 6)
        self.assertEqual(pause.call_args_list, [call(seconds) for seconds in (1, 2, 4, 8, 16)])
        failed.terminate.assert_not_called()

    def test_stable_connection_resets_backoff_and_ctrl_c_stops_its_replacement(self):
        dropped = Mock()
        dropped.wait.return_value = dropped.poll.return_value = 255
        running = Mock()
        running.poll.return_value = None
        running.wait.side_effect = [KeyboardInterrupt(), 0]
        with (
            patch.object(tunnel, "probe_bind"),
            patch.object(tunnel.subprocess, "Popen", side_effect=[dropped, dropped, running]),
            patch.object(tunnel.time, "monotonic", side_effect=[0, 1, 1, 61, 62]),
            patch.object(tunnel.time, "sleep") as pause,
        ):
            self.assertEqual(tunnel.supervise(arguments(), "system-ssh"), 0)
        self.assertEqual(pause.call_args_list, [call(1), call(1)])
        dropped.terminate.assert_not_called()
        running.terminate.assert_called_once_with()
        self.assertEqual(running.wait.call_args_list, [call(timeout=0.5), call(timeout=4)])

    def test_cleanup_kills_only_the_child_that_will_not_terminate(self):
        child = Mock()
        child.poll.return_value = None
        child.wait.side_effect = [subprocess.TimeoutExpired("system-ssh", 4), 0]
        tunnel.stop_child(child)
        child.terminate.assert_called_once_with()
        child.kill.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
