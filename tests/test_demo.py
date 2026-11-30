import sys
from pathlib import Path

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
    monkeypatch.setattr(demo.webbrowser, 'open', lambda url: opened.append(url) or True)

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
    assert run(monkeypatch) == 0
    import json
    config = json.loads((tmp_path / '.face-inference-demo' / 'config.json').read_text())
    assert opened == [f"http://127.0.0.1:12345/#demo_token={config['api_token']}"] * 2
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
