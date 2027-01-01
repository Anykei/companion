"""Поддерживает локальный SSH-проброс к API Radxa."""

import argparse
import errno
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import time


LOOPBACK = "127.0.0.1"
MAX_ATTEMPTS = 6
STABLE_SECONDS = 60


def port(value):
    try:
        number = int(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("Укажи целый номер порта.") from exc
    if not 1 <= number <= 65535:
        raise argparse.ArgumentTypeError("Номер порта должен быть от 1 до 65535.")
    return number


def ssh_target(value):
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*", value):
        raise argparse.ArgumentTypeError("Укажи SSH-цель в формате пользователь@адрес.")
    return value


def ssh_executable():
    if os.name == "nt":
        ssh = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "OpenSSH" / "ssh.exe"
        if ssh.is_file():
            return str(ssh)
    else:
        ssh = shutil.which("ssh")
        if ssh:
            return ssh
    raise FileNotFoundError("Не найден системный клиент OpenSSH.")


def ssh_command(args, executable):
    command = [
        executable, "-F", "none", "-N", "-T", "-a", "-x",
        "-o", "BatchMode=no" if args.interactive else "BatchMode=yes",
        "-o", "StrictHostKeyChecking=yes",
        "-o", "ExitOnForwardFailure=yes",
        "-o", "ConnectTimeout=8",
        "-o", "ServerAliveInterval=20",
        "-o", "ServerAliveCountMax=3",
        "-p", str(args.ssh_port),
        "-L", f"{LOOPBACK}:{args.port}:{LOOPBACK}:{args.remote_port}",
    ]
    if args.identity_file:
        command.extend(["-i", str(Path(args.identity_file).expanduser().absolute()), "-o", "IdentitiesOnly=yes"])
    command.append(args.ssh)
    return command


def probe_bind(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        if os.name == "nt":
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind((LOOPBACK, port))


def stop_child(child):
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=4)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait(timeout=4)


def wait_child(child):
    # A finite wait lets Python handle Ctrl+C while the hidden Windows child runs.
    while True:
        try:
            return child.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            continue


def supervise(args, executable):
    command = ssh_command(args, executable)
    flags = 0
    if os.name == "nt":
        flags = subprocess.CREATE_NEW_PROCESS_GROUP if args.interactive else subprocess.CREATE_NO_WINDOW
    stdin = None if args.interactive else subprocess.DEVNULL
    stdout = None if args.interactive else subprocess.DEVNULL
    attempts = 0
    try:
        while attempts < MAX_ATTEMPTS:
            try:
                # OpenSSH also checks its bind to handle a collision after this probe.
                probe_bind(args.port)
            except OSError as exc:
                if exc.errno == errno.EADDRINUSE or getattr(exc, "winerror", None) in (10013, 10048):
                    print(f"Порт {LOOPBACK}:{args.port} занят.", file=sys.stderr)
                    return 2
                raise

            print(f"Запускаю проброс {LOOPBACK}:{args.port} на порт {args.remote_port} узла {args.ssh}.",
                  flush=True)
            started = time.monotonic()
            child = subprocess.Popen(command, stdin=stdin, stdout=stdout, creationflags=flags)
            try:
                status = wait_child(child)
            finally:
                stop_child(child)

            if time.monotonic() - started >= STABLE_SECONDS:
                attempts = 0
            attempts += 1
            if attempts < MAX_ATTEMPTS:
                delay = 2 ** (attempts - 1)
                print(f"SSH завершился с кодом {status}. Повтор через {delay} с.", file=sys.stderr)
                time.sleep(delay)
        print(f"SSH завершился с кодом {status}. Лимит попыток исчерпан.", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ssh", required=True, type=ssh_target, help="Пользователь и адрес Radxa в формате user@host")
    parser.add_argument("--port", type=port, default=1235, help="Локальный порт (по умолчанию 1235)")
    parser.add_argument("--remote-port", type=port, default=8012, help="Порт API на Radxa (по умолчанию 8012)")
    parser.add_argument("--ssh-port", type=port, default=22, help="Порт SSH на Radxa (по умолчанию 22)")
    parser.add_argument("--identity-file", help="Путь к SSH-ключу")
    parser.add_argument("--interactive", action="store_true", help="Разрешить SSH запрашивать пароль в текущем терминале")
    args = parser.parse_args(argv)
    try:
        return supervise(args, ssh_executable())
    except (OSError, subprocess.TimeoutExpired) as exc:
        print(f"SSH-проброс завершён из-за ошибки. {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
