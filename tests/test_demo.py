import json
import sys
from pathlib import Path

import pytest

from face_inference import cli


def run(monkeypatch, *args):
    monkeypatch.setattr(sys, 'argv', ['face-inference', 'demo', *args])
    return cli.main()


def test_reset_requires_marker_and_removes_only_demo(monkeypatch, tmp_path):
    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    home = tmp_path / '.face-inference-demo'
    home.mkdir()
    (home / 'data').write_text('keep')
    assert run(monkeypatch, '--reset', '--yes') == 1
    assert (home / 'data').read_text() == 'keep'
    (home / '.face-inference-demo').touch()
    sentinel = tmp_path / 'sentinel'
    sentinel.touch()
    assert run(monkeypatch, '--reset', '--yes') == 0
    assert not home.exists()
    assert sentinel.exists()


def test_demo_isolated_idempotent_and_secret_handoff(monkeypatch, tmp_path, capsys):
    from face_inference import demo

    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    sentinel = tmp_path / 'sentinel'
    sentinel.mkdir()
    (sentinel / 'config.json').write_text('untouched')
    for key in ('FACE_INFERENCE_HOME', 'FACE_STANDALONE_CONFIG'):
        monkeypatch.setenv(key, str(sentinel / 'config.json'))
    monkeypatch.setenv('FACE_INFERENCE_HOST', 'invalid host')
    monkeypatch.setenv('FACE_INFERENCE_PORT', 'invalid')
    monkeypatch.setenv('FACE_INFERENCE_ALLOWED_ORIGINS', 'invalid')
    monkeypatch.setenv('FACE_INFERENCE_RATE_LIMIT', 'invalid')
    monkeypatch.setenv('FACE_INFERENCE_TRUSTED_PROXIES', 'invalid')
    monkeypatch.setattr(demo, 'verify', lambda path: {'status': 'PASS'})
    opened = []
    handoffs = []
    configs = []
    records = []
    home = tmp_path / '.face-inference-demo'

    def open_browser(url):
        opened.append(url)
        handoffs.append((home / 'open.html').read_text())
        configs.append(json.loads((home / 'config.json').read_text()))
        records.append(json.loads((home / 'run.json').read_text()))
        return True

    monkeypatch.setattr(demo.webbrowser, 'open', open_browser)

    class Server:
        server_port = 12345
        def __init__(self, address, service):
            assert address == ('127.0.0.1', 0)
            self.service = service
        def serve_forever(self):
            raise KeyboardInterrupt
        def server_close(self):
            pass

    monkeypatch.setattr(demo, 'FaceHTTPServer', Server)
    assert run(monkeypatch) == 0
    assert not (home / 'open.html').exists()
    assert not (home / 'run.json').exists()
    assert run(monkeypatch) == 0
    assert not (home / 'open.html').exists()
    assert not (home / 'run.json').exists()
    config = json.loads((tmp_path / '.face-inference-demo' / 'config.json').read_text())
    assert opened == [(home / 'open.html').as_uri()] * 2
    assert records == [{'port': 12345}] * 2
    assert configs[0]['api_token'] != configs[1]['api_token']
    for current, content in zip(configs, handoffs, strict=True):
        token = current['api_token']
        assert all(token not in uri for uri in opened)
        target = f'http://127.0.0.1:12345/#demo_token={token}'
        assert f'<meta http-equiv="refresh" content="0;url={target}">' in content
        assert f'href="{target}"' in content
    output = capsys.readouterr()
    assert config['api_token'] not in output.out + output.err
    assert (sentinel / 'config.json').read_text() == 'untouched'
    import sqlite3
    with sqlite3.connect(config['database']) as db:
        assert db.execute('select id, name from collections').fetchall() == [('demo', 'Demo')]
        assert db.execute('select count(*) from people').fetchone()[0] == 0


def test_failed_verification_and_browser_fallback(monkeypatch, tmp_path, capsys):
    from face_inference import demo
    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    monkeypatch.setattr(demo, 'verify', lambda path: {
        'status': 'FAIL', 'failures': [{'path': 'sface.onnx', 'reason': 'MISSING'}]})
    assert run(monkeypatch) == 1
    output = capsys.readouterr().err
    assert 'sface.onnx' in output
    assert 'face-inference models fetch --config' in output

    monkeypatch.setattr(demo, 'verify', lambda path: {'status': 'PASS'})
    monkeypatch.setattr(demo.webbrowser, 'open', lambda url: False)

    class Server:
        server_port = 12345
        daemon_threads = True
        def __init__(self, address, service):
            pass
        def serve_forever(self):
            import signal
            signal.raise_signal(signal.SIGTERM)
        def server_close(self):
            assert not self.daemon_threads

    monkeypatch.setattr(demo, 'FaceHTTPServer', Server)
    assert run(monkeypatch) == 0
    assert 'face-inference token --config' in capsys.readouterr().out


def test_reset_confirmation_and_invalid_port(monkeypatch, tmp_path):
    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    home = tmp_path / '.face-inference-demo'
    home.mkdir()
    (home / '.face-inference-demo').touch()
    monkeypatch.setattr('builtins.input', lambda prompt: 'no')
    assert run(monkeypatch, '--reset') == 1
    assert home.exists()
    assert run(monkeypatch, '--port', '0') == 1


def test_demo_rejects_external_database(monkeypatch, tmp_path, capsys):
    import json

    from face_inference import demo
    from face_inference.config import load_config

    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    home = tmp_path / '.face-inference-demo'
    home.mkdir()
    (home / '.face-inference-demo').touch()
    config_path = home / 'config.json'
    load_config(config_path)
    config = json.loads(config_path.read_text())
    sentinel = tmp_path / 'sentinel'
    sentinel.write_text('untouched')
    config['database'] = str(sentinel)
    config_path.write_text(json.dumps(config))
    monkeypatch.setattr(demo, 'verify', lambda path: {'status': 'PASS'})

    assert run(monkeypatch) == 1
    assert sentinel.read_text() == 'untouched'
    assert 'database' in capsys.readouterr().err.lower()


@pytest.mark.skipif(sys.platform == 'win32', reason='Symlink fixture requires POSIX privileges')
def test_demo_rejects_symlink_config(monkeypatch, tmp_path):
    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    home = tmp_path / '.face-inference-demo'
    home.mkdir()
    (home / '.face-inference-demo').touch()
    sentinel = tmp_path / 'sentinel'
    sentinel.write_text('{}')
    (home / 'config.json').symlink_to(sentinel)
    assert run(monkeypatch) == 1
    assert sentinel.read_text() == '{}'


def test_open_browser_never_blocks_and_ignores_text_browsers(monkeypatch):
    import threading

    from face_inference import demo
    release = threading.Event()
    monkeypatch.setenv('BROWSER', 'w3m')
    monkeypatch.setattr(demo.webbrowser, 'open', lambda url: release.wait(30))
    assert demo.open_browser('http://127.0.0.1:1/') is False  # slow opener: return, do not hang
    assert 'BROWSER' not in demo.os.environ
    release.set()


def test_restart_rotates_only_token_and_rejects_old_token(monkeypatch, tmp_path):
    from email.message import Message

    from face_inference import demo
    from face_inference.config import load_config
    from face_inference.ratelimit import RateLimiter
    from face_inference.server import Handler
    from face_inference.service import FaceError

    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    home = tmp_path / '.face-inference-demo'
    home.mkdir()
    (home / '.face-inference-demo').touch()
    path = home / 'config.json'
    load_config(path)
    original = json.loads(path.read_text())
    original.update(host='localhost', extra={'preserve': True})
    path.write_text(json.dumps(original))
    configs = [original]
    monkeypatch.setattr(demo, 'verify', lambda path: {'status': 'PASS'})
    monkeypatch.setattr(demo.webbrowser, 'open', lambda url: True)

    class Server:
        server_port = 12345
        def __init__(self, address, service):
            self.service = service
            self.rate_limiter = RateLimiter(limit=120, window=60)
        def serve_forever(self):
            current = json.loads(path.read_text())
            handler = Handler.__new__(Handler)
            handler.server = self
            handler.client_address = ('127.0.0.1', 1)
            handler.command = 'GET'
            handler.headers = Message()
            handler.headers['Authorization'] = 'Bearer ' + current['api_token']
            handler.authorize(['api', 'v1', 'collections'])
            assert self.service.list_collections()[0]['id'] == 'demo'
            handler.headers.replace_header('Authorization', 'Bearer ' + configs[-1]['api_token'])
            with pytest.raises(FaceError) as error:
                handler.authorize(['api', 'v1', 'collections'])
            assert error.value.code == 'AUTH_REQUIRED'
            assert error.value.status == 401
            configs.append(current)
            raise KeyboardInterrupt
        def server_close(self):
            pass

    monkeypatch.setattr(demo, 'FaceHTTPServer', Server)
    assert run(monkeypatch) == 0
    assert run(monkeypatch) == 0
    assert len({config['api_token'] for config in configs}) == 3
    for config in configs[1:]:
        assert {key: value for key, value in config.items() if key != 'api_token'} == {
            key: value for key, value in original.items() if key != 'api_token'}


@pytest.mark.skipif(sys.platform == 'win32', reason='POSIX file permission bits')
@pytest.mark.parametrize('preexisting', [False, True])
def test_launcher_files_are_private(monkeypatch, tmp_path, preexisting):
    from face_inference import demo

    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    home = tmp_path / '.face-inference-demo'
    home.mkdir()
    (home / '.face-inference-demo').touch()
    if preexisting:
        for name in ('open.html', 'run.json'):
            path = home / name
            path.write_text('stale')
            path.chmod(0o644)
    monkeypatch.setattr(demo, 'verify', lambda path: {'status': 'PASS'})
    monkeypatch.setattr(demo.webbrowser, 'open', lambda url: True)
    checked = []

    class Server:
        server_port = 12345
        def __init__(self, address, service):
            pass
        def serve_forever(self):
            for name in ('open.html', 'run.json', 'config.json'):
                assert (home / name).stat().st_mode & 0o777 == 0o600
                checked.append(name)
            raise OSError('serve failed')
        def server_close(self):
            pass

    monkeypatch.setattr(demo, 'FaceHTTPServer', Server)
    assert run(monkeypatch) == 1
    assert checked == ['open.html', 'run.json', 'config.json']
    assert not (home / 'open.html').exists()
    assert not (home / 'run.json').exists()


@pytest.mark.parametrize('live', [True, False])
def test_reset_checks_recorded_listener(monkeypatch, tmp_path, capsys, live):
    import socket
    from contextlib import nullcontext

    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    home = tmp_path / '.face-inference-demo'
    home.mkdir()
    (home / '.face-inference-demo').touch()
    sentinel = home / 'data'
    sentinel.write_text('keep')
    port = 12345
    (home / 'run.json').write_text(json.dumps({'port': port}))
    calls = []

    def connect(address, timeout):
        calls.append((address, timeout))
        if not live:
            raise ConnectionRefusedError
        return nullcontext()

    monkeypatch.setattr(socket, 'create_connection', connect)
    assert run(monkeypatch, '--reset', '--yes') == (1 if live else 0)
    assert calls == [(('127.0.0.1', port), 1)]
    if live:
        assert sentinel.read_text() == 'keep'
        message = (f'A demo is still running on http://127.0.0.1:{port}/. '
                   'Stop it (Ctrl+C) before resetting.')
        assert message in capsys.readouterr().err
    else:
        assert not home.exists()


@pytest.mark.skipif(sys.platform == 'win32', reason='Symlink fixture requires POSIX privileges')
@pytest.mark.parametrize('name', ['open.html', 'run.json'])
def test_demo_rejects_symlink_handoff_files(monkeypatch, tmp_path, name):
    from face_inference import demo

    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    home = tmp_path / '.face-inference-demo'
    home.mkdir()
    (home / '.face-inference-demo').touch()
    sentinel = tmp_path / 'sentinel'
    sentinel.write_text('untouched')
    (home / name).symlink_to(sentinel)
    monkeypatch.setattr(demo, 'verify', lambda path: {'status': 'PASS'})
    monkeypatch.setattr(demo.webbrowser, 'open', lambda url: pytest.fail('Browser must not open'))
    monkeypatch.setattr(demo, 'FaceHTTPServer', lambda *args: pytest.fail('Server must not bind'))
    assert run(monkeypatch) == 1
    assert sentinel.read_text() == 'untouched'


@pytest.mark.parametrize('record', ['[]', '{}', '{"port":true}', '{"port":65536}', 'invalid'])
def test_reset_rejects_invalid_run_record(monkeypatch, tmp_path, record):
    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    home = tmp_path / '.face-inference-demo'
    home.mkdir()
    (home / '.face-inference-demo').touch()
    (home / 'run.json').write_text(record)
    sentinel = home / 'data'
    sentinel.write_text('keep')
    assert run(monkeypatch, '--reset', '--yes') == 1
    assert sentinel.read_text() == 'keep'


def test_enter_reopens_demo(monkeypatch, tmp_path, capsys):
    import io
    import threading

    from face_inference import demo

    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    monkeypatch.setattr(demo, 'verify', lambda path: {'status': 'PASS'})
    reopened = threading.Event()
    class Input(io.StringIO):
        def __iter__(self):
            yield '\n'
            reopened.set()

    stdin = Input()
    monkeypatch.setattr(stdin, 'isatty', lambda: True)
    monkeypatch.setattr(sys, 'stdin', stdin)
    home = tmp_path / '.face-inference-demo'
    opened = []

    def browser(uri):
        opened.append((uri, (home / 'open.html').read_text()))
        if len(opened) == 1:
            (home / 'open.html').write_text('stale')
        return True

    monkeypatch.setattr(demo.webbrowser, 'open', browser)

    class Server:
        server_port = 12345
        def __init__(self, address, service):
            pass
        def serve_forever(self):
            assert reopened.wait(5)
        def server_close(self):
            pass

    monkeypatch.setattr(demo, 'FaceHTTPServer', Server)
    assert run(monkeypatch) == 0
    token = json.loads((home / 'config.json').read_text())['api_token']
    assert len(opened) == 2
    assert all(uri == (home / 'open.html').as_uri() and token not in uri for uri, _ in opened)
    assert token in opened[1][1]
    output = capsys.readouterr().out
    assert 'Lost the page? Press Enter here to open it again, already connected.' in output
    assert 'Opened the demo page again.' in output
    assert token not in output


def test_open_missing_and_dead_demo(monkeypatch, tmp_path, capsys):
    import socket

    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    assert run(monkeypatch, '--open') == 1
    home = tmp_path / '.face-inference-demo'
    home.mkdir()
    (home / '.face-inference-demo').touch()
    (home / 'run.json').write_text('{"port":12345}')
    def refused(*args, **kwargs):
        raise ConnectionRefusedError
    monkeypatch.setattr(socket, 'create_connection', refused)
    assert run(monkeypatch, '--open') == 1
    message = 'No demo is running. Start it with: face-inference demo'
    assert capsys.readouterr().out.count(message) == 2


def test_open_live_demo(monkeypatch, tmp_path, capsys):
    import socket

    from face_inference import demo

    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    home = tmp_path / '.face-inference-demo'
    home.mkdir()
    (home / '.face-inference-demo').touch()
    token = 'current-secret-token'
    (home / 'config.json').write_text(json.dumps({'api_token': token}))
    opened = []
    monkeypatch.setattr(demo.webbrowser, 'open', lambda uri: opened.append(uri) or True)
    with socket.socket() as listener:
        try:
            listener.bind(('127.0.0.1', 0))
        except PermissionError:
            pytest.skip('Loopback sockets unavailable')
        listener.listen()
        port = listener.getsockname()[1]
        (home / 'run.json').write_text(json.dumps({'port': port}))
        assert run(monkeypatch, '--open') == 0
    handoff = home / 'open.html'
    assert token in handoff.read_text()
    assert opened == [handoff.as_uri()]
    if sys.platform != 'win32':
        assert handoff.stat().st_mode & 0o777 == 0o600
    output = capsys.readouterr().out
    assert f'Opened the running demo at http://127.0.0.1:{port}/ (already connected).' in output
    assert token not in output


def test_open_uses_current_token(monkeypatch, tmp_path, capsys):
    import socket
    from contextlib import nullcontext

    from face_inference import demo

    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    home = tmp_path / '.face-inference-demo'
    home.mkdir()
    (home / '.face-inference-demo').touch()
    (home / 'run.json').write_text('{"port":12345}')
    (home / 'config.json').write_text('{"api_token":"current-secret-token"}')
    calls = []
    monkeypatch.setattr(socket, 'create_connection',
                        lambda address, timeout: calls.append((address, timeout)) or nullcontext())
    opened = []
    monkeypatch.setattr(demo.webbrowser, 'open', lambda uri: opened.append(uri) or True)
    assert run(monkeypatch, '--open') == 0
    handoff = home / 'open.html'
    assert calls == [(('127.0.0.1', 12345), 1)]
    assert 'current-secret-token' in handoff.read_text()
    assert opened == [handoff.as_uri()]
    assert 'current-secret-token' not in capsys.readouterr().out


@pytest.mark.parametrize('args', [('--open', '--reset'), ('--open', '--port', '1234')])
def test_open_flag_conflicts(monkeypatch, args):
    with pytest.raises(SystemExit) as error:
        run(monkeypatch, *args)
    assert error.value.code == 2
