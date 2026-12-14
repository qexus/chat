"""Loopback test console for QEXUS Messenger. Not a production supervisor."""
import argparse
from http.client import HTTPConnection, HTTPException
import os
from pathlib import Path
import re
import hashlib
import sqlite3
import signal
import subprocess
import sys
import time
import webbrowser

ROOT = Path(__file__).resolve().parents[1]
DATA = Path.home() / ( "Library/Application Support" if sys.platform == "darwin"
                       else ".local/share" ) / "QEXUS Messenger"


def ready(server, port):
    for _ in range(100):
        time.sleep(.08)
        if server.poll() is not None:
            break
        connection = HTTPConnection("127.0.0.1", port, timeout=.4)
        try:
            connection.request("GET", "/")
            if connection.getresponse().status == 200:
                time.sleep(.1)
                return server.poll() is None
        except (OSError, HTTPException):
            pass
        finally:
            connection.close()
    return False


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["start", "invite"], nargs="?", default="start")
    parser.add_argument("--port", default=8765, type=int)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    if not 1024 <= args.port <= 65535:
        parser.error("Порт должен быть от 1024 до 65535.")
    if not hasattr(hashlib, "scrypt") or sqlite3.sqlite_version_info < (3,35):
        raise SystemExit("Требуется Python со встроенными scrypt и SQLite 3.35+. См. README.md.")
    os.umask(0o077)
    DATA.mkdir(parents=True, mode=0o700, exist_ok=True)
    base = "http://127.0.0.1:%s/" % args.port
    command = [sys.executable, str(ROOT / "server.py"), "--db", str(DATA / "chat.sqlite3")]

    def invite():
        token = subprocess.check_output(command + ["invite"], text=True).strip()
        if not re.fullmatch(r"[A-Za-z0-9_-]+", token):
            raise SystemExit("Не удалось прочитать приглашение.")
        url = base + "#invite=" + token
        print(url, flush=True)
        return url

    if args.action == "invite":
        invite()
        return
    def stop(*_):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGHUP, stop)
    server = subprocess.Popen(command + ["serve", "--port", str(args.port)],
                              stdout=subprocess.DEVNULL)
    try:
        if not ready(server, args.port):
            raise SystemExit("Сервер не запустился. Проверь, не открыт ли он в другом окне.")
        print("QEXUS Messenger • только на этом компьютере:", base)
        print("Одноразовая ссылка. Для входа по старому номеру приглашение не требуется.")
        url = invite()
        if not args.no_browser:
            webbrowser.open(url)
        print("Enter: ещё одна ссылка для приватного окна. Ctrl+C: остановить сервер.", flush=True)
        if sys.stdin.isatty():
            while server.poll() is None:
                input()
                invite()
        else:
            server.wait()
    except (EOFError, KeyboardInterrupt):
        pass
    finally:
        if server.poll() is None:
            server.terminate()
            server.wait()


if __name__ == "__main__":
    main()
