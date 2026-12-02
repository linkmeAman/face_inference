#!/usr/bin/env python3
"""Run the independent face application; uses Python, SQLite and browser WASM."""
import argparse
import json
import logging
import os
import shlex
import sqlite3
import subprocess
import sys
from pathlib import Path

from cryptography.fernet import InvalidToken

from .assets import fetch, models_dir, verify
from .config import contract, load_config


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', nargs='?', default='serve', choices=('init', 'serve', 'check', 'token', 'purge', 'export', 'models', 'backup', 'restore', 'rotate-key', 'demo'))
    parser.add_argument('action', nargs='?', choices=('fetch', 'verify', 'path'))
    parser.add_argument('--config', help='Private standalone JSON configuration path')
    parser.add_argument('--host', help='Override listener IP address or hostname for this run')
    parser.add_argument('--port', help='Override listener port for this run (1–65535)')
    parser.add_argument('--log-level', help='Request log level: DEBUG, INFO, WARNING or ERROR')
    parser.add_argument('--collection', help='Collection to export for calibration')
    parser.add_argument('--output', help='New private export or backup file')
    parser.add_argument('--input', help='Database backup to restore')
    parser.add_argument('--base-url', help='Override base download URL for model assets')
    parser.add_argument('--from-dir', help='Copy model assets from a local directory')
    parser.add_argument('--no-backup', action='store_true', help='Skip the pre-rotation snapshot')
    parser.add_argument('--reset', action='store_true', help='Delete demo data after stopping the demo server')
    parser.add_argument('--yes', action='store_true', help='Confirm demo reset')
    parser.add_argument('--open', action='store_true', help='Reopen the running demo')
    args = parser.parse_args()
    if args.command == 'demo':
        if args.open and (args.reset or args.port is not None):
            parser.error('--open cannot be combined with --reset or --port')
        if any((args.config is not None, args.host is not None, args.action is not None,
                args.log_level is not None, args.collection is not None, args.output is not None,
                args.input is not None, args.base_url is not None, args.from_dir is not None, args.no_backup)):
            parser.error('demo accepts only --port, --reset, --yes and --open')
        from .demo import main as demo_main
        return demo_main(port=args.port, reset=args.reset, yes=args.yes, reopen=args.open)
    if args.reset or args.yes or args.open:
        parser.error('--reset, --yes and --open require demo')
    if args.command in ('init', 'serve', 'check', 'purge', 'export', 'backup', 'restore', 'rotate-key'):
        from .rotation import recover, rotate
        try:
            recover(args.config)
            if args.command == 'rotate-key':
                rotate(args.config, no_backup=args.no_backup)
                return 0
        except (OSError, ValueError, KeyError, TypeError, sqlite3.Error, RuntimeError, InvalidToken) as error:
            print(' '.join(str(error).splitlines()) or 'Rotation failed: invalid encrypted data', file=sys.stderr)
            return 1
    if args.command == 'serve':
        level = (args.log_level if args.log_level is not None else os.environ.get('FACE_INFERENCE_LOG_LEVEL', 'WARNING')).upper()
        if level not in ('DEBUG', 'INFO', 'WARNING', 'ERROR'):
            print('Invalid log level; use DEBUG, INFO, WARNING or ERROR', file=sys.stderr)
            return 1
        logger = logging.getLogger('face-standalone')
        handler = logging.StreamHandler(sys.stderr)
        handler.setFormatter(logging.Formatter('%(message)s'))
        logger.handlers[:] = [handler]
        logger.setLevel(level)
        logger.propagate = False
    if args.command in ('backup', 'restore'):
        filename = args.output if args.command == 'backup' else args.input
        if not filename:
            parser.error(f'{args.command} requires ' + ('--output' if args.command == 'backup' else '--input'))
        from .backup import snapshot
        try:
            snapshot(args.command, args.config, filename)
        except (OSError, ValueError, KeyError, TypeError, sqlite3.Error, RuntimeError) as error:
            print(' '.join(str(error).splitlines()), file=sys.stderr)
            return 1
        return 0
    try:
        config = load_config(args.config, host=args.host, port=args.port)
    except (RuntimeError, ValueError) as error:
        print(' '.join(str(error).splitlines()), file=sys.stderr)
        return 1
    if args.command == 'token':
        print(config['api_token'])
        return 0
    if args.command == 'models':
        target_dir = models_dir(config)
        if args.action == 'path':
            print(str(target_dir))
            return 0
        if args.action == 'verify':
            try:
                result = verify(target_dir)
            except RuntimeError as error:
                print(f"Error: {' '.join(str(error).splitlines())}", file=sys.stderr)
                return 1
            # dict(): VerifyResult is falsy on FAIL and json.dumps renders a falsy dict as {}
            print(json.dumps(dict(result), indent=2))
            return 0 if result['status'] == 'PASS' else 1
        if args.action == 'fetch':
            try:
                fetch(target_dir, base_url=args.base_url, from_dir=args.from_dir)
                return 0
            except RuntimeError as error:
                print(f"Error: {' '.join(str(error).splitlines())}", file=sys.stderr)
                return 1
            except Exception as error:
                print(f'Error fetching models: {error}', file=sys.stderr)
                return 1
        parser.error('models requires an action: fetch, verify, or path')
    target_models = models_dir(config)
    res = verify(target_models)
    if res['status'] != 'PASS':
        if args.command == 'serve':
            print('Run: face-inference models fetch')
            return 1
        if args.command in ('init', 'check'):
            print(json.dumps({'status': 'assets-missing', 'home': str(Path(config['_path']).parent), 'config': config['_path'], 'database': config['database']}))
            return 0
    model = contract()
    from .service import FaceService
    from .storage import SQLiteRepository
    repository = SQLiteRepository(config['database'], config['encryption_key'])
    service = FaceService(repository, config, model)
    if args.command == 'export':
        if not args.collection or not args.output:
            parser.error('export requires --collection and --output')
        destination = Path(args.output).resolve()
        rows = service.export_records(args.collection)
        with open(destination, 'x', opener=lambda p, flags: os.open(p, flags, 0o600)) as stream:
            for row in rows:
                stream.write(json.dumps(row, allow_nan=False) + '\n')
        print(json.dumps({'exported_captures':len(rows), 'output':str(destination)}))
        return 0
    if args.command == 'purge':
        print(json.dumps({'erased_expired_records': service.purge()}))
        return 0
    if args.command in ('init', 'check'):
        print(json.dumps({'status': 'ready', 'home': str(Path(config['_path']).parent), 'config': config['_path'], 'database': config['database'],
            'mode': config['mode'], 'model_version': model['model_version']}))
        return 0
    from .server import FaceHTTPServer
    if config['host'] not in ('127.0.0.1', '::1', 'localhost'):
        print('listening on a non-loopback address: put TLS in front (camera needs HTTPS)', file=sys.stderr)
    server = FaceHTTPServer((config['host'], config['port']), service)
    # A wildcard bind address is not a secure context, so browsers refuse the camera there.
    host = '127.0.0.1' if config['host'] in ('0.0.0.0', '::') else config['host']
    print(f"Face service: http://{f'[{host}]' if ':' in host else host}:{server.server_port}", flush=True)
    quote = subprocess.list2cmdline if os.name == 'nt' else lambda parts: shlex.quote(parts[0])
    hint = 'face-inference token' + (' --config ' + quote([args.config]) if args.config else '')
    if os.path.exists('/.dockerenv'):
        hint = 'docker exec <container> ' + hint
    print(f'Get the private API token with: {hint}', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == '__main__':
    sys.exit(main())
