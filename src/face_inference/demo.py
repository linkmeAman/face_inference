"""Run an isolated, persistent local demo."""
import json
import os
import secrets
import shlex
import shutil
import signal
import socket
import sys
import threading
import webbrowser
from html import escape
from pathlib import Path

from .assets import models_dir, verify
from .config import contract, load_config
from .rotation import write_config
from .server import FaceHTTPServer
from .service import FaceService
from .storage import SQLiteRepository

TEXT_BROWSERS = {'w3m', 'lynx', 'links', 'links2', 'elinks'}


def open_browser(url):
    """Open the default graphical browser without ever blocking the server."""
    first = (os.environ.get('BROWSER') or '').split(':')[0].split()
    if first and Path(first[0]).name in TEXT_BROWSERS:
        # a text-mode browser would take over this terminal and block until it exits
        os.environ.pop('BROWSER')
    result = []

    def run():
        try:
            result.append(bool(webbrowser.open(url)))
        except Exception:
            result.append(False)

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    thread.join(3)
    return bool(result and result[0])


def write_handoff(path, port, token):
    if path.is_symlink():
        raise RuntimeError(f'Demo {path.name} must not be a symlink')
    target = escape(f'http://127.0.0.1:{port}/#demo_token={token}')
    with os.fdopen(os.open(path, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600),
                   'w', encoding='utf-8') as stream:
        if sys.platform != 'win32':
            os.fchmod(stream.fileno(), 0o600)
        stream.write(f'<meta http-equiv="refresh" content="0;url={target}">'
                     f'<a href="{target}">Open demo</a>')


def main(*, port=None, reset=False, yes=False, reopen=False):
    home = Path.home() / '.face-inference-demo'
    marker = home / '.face-inference-demo'
    handoff = home / 'open.html'
    run_file = home / 'run.json'
    try:
        if reopen:
            if (home.is_symlink() or not marker.is_file() or marker.is_symlink()
                    or run_file.is_symlink() or not run_file.is_file()):
                print('No demo is running. Start it with: face-inference demo')
                return 1
            record = json.loads(run_file.read_text())
            if (not isinstance(record, dict) or type(record.get('port')) is not int
                    or not 1 <= record['port'] <= 65535):
                raise RuntimeError('Invalid demo run.json port')
            running_port = record['port']
            try:
                with socket.create_connection(('127.0.0.1', running_port), timeout=1):
                    pass
            except OSError:
                print('No demo is running. Start it with: face-inference demo')
                return 1
            config_path = home / 'config.json'
            if config_path.is_symlink():
                raise RuntimeError('Demo config must be inside the demo directory')
            token = json.loads(config_path.read_text())['api_token']
            if not isinstance(token, str) or not token:
                raise RuntimeError('Invalid demo token')
            write_handoff(handoff, running_port, token)
            open_browser(handoff.as_uri())
            print(f'Opened the running demo at http://127.0.0.1:{running_port}/ '
                  '(already connected).')
            return 0
        if reset:
            if home.is_symlink() or not marker.is_file() or marker.is_symlink():
                print(f'Refusing to delete unmarked demo directory: {home}', file=sys.stderr)
                return 1
            if run_file.is_symlink():
                raise RuntimeError('Demo run.json must not be a symlink')
            if run_file.exists():
                record = json.loads(run_file.read_text())
                if (not isinstance(record, dict) or type(record.get('port')) is not int
                        or not 1 <= record['port'] <= 65535):
                    raise RuntimeError('Invalid demo run.json port')
                running_port = record['port']
                try:
                    with socket.create_connection(('127.0.0.1', running_port), timeout=1):
                        pass
                except (ConnectionRefusedError, TimeoutError):
                    pass
                else:
                    print(f'A demo is still running on http://127.0.0.1:{running_port}/. '
                          'Stop it (Ctrl+C) before resetting.', file=sys.stderr)
                    return 1
            if not yes and input(f'Delete demo data at {home}? [y/N] ').strip().lower() not in (
                'y', 'yes'
            ):
                return 1
            shutil.rmtree(home)
            print(f'Deleted demo data at {home}')
            return 0
        if home.is_symlink() or (home.exists() and (not marker.is_file() or marker.is_symlink())):
            raise RuntimeError(f'Refusing unmarked demo directory: {home}')
        home.mkdir(mode=0o700, parents=True, exist_ok=True)
        marker.touch(exist_ok=True)
        if (home / 'config.json').is_symlink():
            raise RuntimeError('Demo config must be inside the demo directory')
        keys = ('FACE_INFERENCE_HOST', 'FACE_INFERENCE_PORT', 'FACE_INFERENCE_ALLOWED_ORIGINS',
                'FACE_INFERENCE_RATE_LIMIT', 'FACE_INFERENCE_TRUSTED_PROXIES')
        saved = {key: os.environ.pop(key) for key in keys if key in os.environ}
        try:
            config = load_config(home / 'config.json', host='127.0.0.1', port=port)
        finally:
            os.environ.update(saved)
        config_path = home / 'config.json'
        raw_config = json.loads(config_path.read_text())
        config['api_token'] = raw_config['api_token'] = secrets.token_urlsafe(32)
        write_config(config_path, raw_config)
        database = home / 'faces.sqlite3'
        if database.is_symlink() or Path(config['database']).resolve() != database.resolve():
            raise RuntimeError('Demo database must be inside the demo directory')
        recovery = f"face-inference models fetch --config {shlex.quote(str(home / 'config.json'))}"
        try:
            result = verify(models_dir(config))
        except (OSError, RuntimeError, ValueError) as error:
            print(f'Model verification failed: {error}', file=sys.stderr)
            print(f'Run: {recovery}', file=sys.stderr)
            return 1
        if result['status'] != 'PASS':
            print(f"Model verification failed: {result['failures']}", file=sys.stderr)
            print(f'Run: {recovery}', file=sys.stderr)
            return 1
        for path in (handoff, run_file):
            if path.is_symlink():
                raise RuntimeError(f'Demo {path.name} must not be a symlink')
        print('Models: PASS')
        repository = SQLiteRepository(config['database'], config['encryption_key'])
        service = FaceService(repository, config, contract())
        if not any(row['id'] == 'demo' for row in service.list_collections()):
            service.mutate('demo', 'collection', {
                'id': 'demo', 'name': 'Demo', 'idempotency_key': 'demo-collection'})
        server = FaceHTTPServer(('127.0.0.1', config['port'] if port is not None else 0), service)
        server.daemon_threads = False
        server.launcher = 'demo'
        stopped = threading.Event()
        handoff_lock = threading.Lock()
        previous = signal.getsignal(signal.SIGTERM)
        def stop(signum, frame):
            raise KeyboardInterrupt

        try:
            signal.signal(signal.SIGTERM, stop)
            url = f'http://127.0.0.1:{server.server_port}/'
            write_handoff(handoff, server.server_port, config['api_token'])
            for path, content in ((run_file, json.dumps({'port': server.server_port})),):
                if path.is_symlink():
                    raise RuntimeError(f'Demo {path.name} must not be a symlink')
                with os.fdopen(os.open(path, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600),
                               'w', encoding='utf-8') as stream:
                    if sys.platform != 'win32':
                        os.fchmod(stream.fileno(), 0o600)
                    stream.write(content)
            print(f'Demo: {url}\nData directory: {home}\nDemo collection ready', flush=True)
            print('Add yourself by name, tick consent, then click Enroll.', flush=True)
            print('Press Ctrl+C to stop. Your demo data is kept; run face-inference demo --reset '
                  'to delete it.', flush=True)
            try:
                opened = open_browser(handoff.as_uri())
                if not opened:
                    token_command = 'face-inference token --config ' + shlex.quote(
                        str(home / 'config.json'))
                    print(f'Open {url} and run {token_command}', flush=True)
                if sys.stdin.isatty():
                    print('Lost the page? Press Enter here to open it again, already connected.',
                          flush=True)
                    def reopen_on_enter():
                        for _ in sys.stdin:
                            try:
                                with handoff_lock:
                                    if stopped.is_set():
                                        break
                                    write_handoff(handoff, server.server_port, config['api_token'])
                                open_browser(handoff.as_uri())
                                print('Opened the demo page again.', flush=True)
                            except (OSError, RuntimeError) as error:
                                print(f'Demo failed: {error}', file=sys.stderr)
                    threading.Thread(target=reopen_on_enter, daemon=True).start()
                server.serve_forever()
            except KeyboardInterrupt:
                pass
        finally:
            stopped.set()
            try:
                signal.signal(signal.SIGTERM, previous)
                server.server_close()
            finally:
                with handoff_lock:
                    handoff.unlink(missing_ok=True)
                run_file.unlink(missing_ok=True)
        return 0
    except (OSError, RuntimeError, ValueError, KeyError, TypeError) as error:
        print(f'Demo failed: {error}', file=sys.stderr)
        return 1
