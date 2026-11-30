"""Run an isolated, persistent local demo."""
import os
import shlex
import shutil
import signal
import sys
import threading
import webbrowser
from pathlib import Path

from .assets import models_dir, verify
from .config import contract, load_config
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


def main(*, port=None, reset=False, yes=False):
    home = Path.home() / '.face-inference-demo'
    marker = home / '.face-inference-demo'
    try:
        if reset:
            if home.is_symlink() or not marker.is_file() or marker.is_symlink():
                print(f'Refusing to delete unmarked demo directory: {home}', file=sys.stderr)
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
        print('Models: PASS')
        repository = SQLiteRepository(config['database'], config['encryption_key'])
        service = FaceService(repository, config, contract())
        if not any(row['id'] == 'demo' for row in service.list_collections()):
            service.mutate('demo', 'collection', {
                'id': 'demo', 'name': 'Demo', 'idempotency_key': 'demo-collection'})
        server = FaceHTTPServer(('127.0.0.1', config['port'] if port is not None else 0), service)
        server.daemon_threads = False
        previous = signal.getsignal(signal.SIGTERM)
        def stop(signum, frame):
            raise KeyboardInterrupt

        try:
            signal.signal(signal.SIGTERM, stop)
            url = f'http://127.0.0.1:{server.server_port}/'
            print(f'Demo: {url}\nData directory: {home}\nDemo collection ready', flush=True)
            print('Add yourself by name, tick consent, then click Enroll.', flush=True)
            print('Press Ctrl+C to stop. Your demo data is kept; run face-inference demo --reset '
                  'to delete it.', flush=True)
            try:
                opened = open_browser(url + '#demo_token=' + config['api_token'])
                if not opened:
                    token_command = 'face-inference token --config ' + shlex.quote(
                        str(home / 'config.json'))
                    print(f'Open {url} and run {token_command}', flush=True)
                server.serve_forever()
            except KeyboardInterrupt:
                pass
        finally:
            signal.signal(signal.SIGTERM, previous)
            server.server_close()
        return 0
    except (OSError, RuntimeError, ValueError) as error:
        print(f'Demo failed: {error}', file=sys.stderr)
        return 1
