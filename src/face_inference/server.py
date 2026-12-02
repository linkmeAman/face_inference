"""A bounded same-origin JSON API and explicit static asset server; no PHP."""
import base64
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import math
from pathlib import Path
import sqlite3
import threading
import time
from urllib.parse import unquote, urlsplit
import uuid

from .assets import models_dir
from .config import ROOT
from .matching import FaceError
from .ratelimit import RateLimiter, client_ip
from .service import identifier
from . import tokens

MAX_BODY = 128 * 1024
LOGGER = logging.getLogger('face-standalone')


def strict_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('Duplicate JSON field')
        result[key] = value
    return result


def reject_constant(value):
    raise ValueError('Non-finite JSON number')


def finite_float(value):
    result = float(value)
    if not math.isfinite(result):
        raise ValueError('Non-finite JSON number')
    return result


class FaceHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    launcher = 'serve'  # 'demo' makes the page show the demo launcher's reconnect steps
    allow_reuse_address = True

    def __init__(self, address, service, root=ROOT):
        self.service, self.root = service, Path(root)
        self.slots = threading.BoundedSemaphore(8)
        self.rate_limiter = RateLimiter(limit=service.config['rate_limit_per_minute'], window=60)
        self.assets = {'/': self.root / 'index.html'}
        for file in (self.root).iterdir():
            if file.suffix in ('.mjs', '.css'):
                self.assets['/' + file.name] = file
        for file in (self.root / 'browser-face').iterdir():
            if file.is_file() and not file.is_symlink() and file.suffix in ('.mjs', '.wasm', '.onnx', '.json'):
                self.assets['/browser-face/' + file.name] = file
        vendor_dir = models_dir(getattr(self.service, 'config', None))
        if vendor_dir.is_dir():
            for file in vendor_dir.iterdir():
                if file.is_file() and not file.is_symlink() and file.suffix in ('.mjs', '.wasm', '.onnx', '.json'):
                    self.assets['/vendor/browser-face/' + file.name] = file
        super().__init__(address, Handler)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            try:
                request.sendall(b'HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nRetry-After: 1\r\nConnection: close\r\n\r\n')
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()



class Handler(BaseHTTPRequestHandler):
    server_version = 'FaceStandalone/1'

    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def log_message(self, *_):
        # The default access logger can expose user-supplied URLs/query strings.
        pass

    def send_response(self, code, message=None):
        self._response_status = code if type(code) is int and 100 <= code <= 599 else None
        super().send_response(code, message)

    def headers_safe(self, content_type, length):
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(length))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Permissions-Policy', 'camera=(self), microphone=()')
        origins = self.server.service.config.get('allowed_origins', [])
        ancestors = ' '.join(["'self'", *origins])
        self.send_header('Content-Security-Policy', f"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; worker-src 'self'; connect-src 'self'; img-src 'self' blob:; object-src 'none'; frame-ancestors {ancestors}; base-uri 'none'")
        self.cors_headers()
        self.end_headers()

    def cors_headers(self):
        origin = self.headers.get('Origin')
        if origin is not None:
            self.send_header('Vary', 'Origin')
        if origin in self.server.service.config.get('allowed_origins', []):
            self.send_header('Access-Control-Allow-Origin', origin)
            self.send_header('Access-Control-Expose-Headers', 'Retry-After')
            if self.command == 'OPTIONS' and urlsplit(self.path).path.startswith('/api/'):
                self.send_header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
                self.send_header('Access-Control-Allow-Headers', 'Authorization, Content-Type')
                self.send_header('Access-Control-Max-Age', '600')

    def respond(self, data, status=200, error=None):
        body = json.dumps(dict(error=1 if error else 0, error_msg=str(error) if error else '',
            message=str(error) if error else data.get('message', '') if isinstance(data, dict) else '',
            code=error.code if error else '', data={} if error else data), allow_nan=False).encode()
        self.send_response(status)
        if error and error.code == 'RATE_LIMIT':
            self.send_header('Retry-After', str(error.retry_after))
        self.headers_safe('application/json; charset=utf-8', len(body))
        self.wfile.write(body)

    def authorize(self, parts):
        config = self.server.service.config
        address = client_ip(self.client_address[0], self.headers.get('X-Forwarded-For'), config['trusted_proxies'])
        decision = self.server.rate_limiter.check(address)
        if not decision.allowed:
            error = FaceError('RATE_LIMIT', 'Too many requests; wait a minute', 429)
            error.retry_after = decision.retry_after
            raise error
        expected = 'Bearer ' + self.server.service.config['api_token']
        authorization = self.headers.get('Authorization', '')
        claims = None
        if not hmac.compare_digest(authorization.encode(), expected.encode()):
            if not authorization.startswith('Bearer v1.'):
                raise FaceError('AUTH_REQUIRED', 'A valid API token is required', 401)
            # <face-capture> reads the public model contract before capturing with a session token.
            config_read = self.command == 'GET' and parts == ['api', 'v1', 'config']
            if not config_read and (self.command != 'POST' or len(parts) != 5 or parts[:3] != ['api', 'v1', 'collections']
                    or parts[4] not in ('enrollments', 'recognitions')):
                raise FaceError('TOKEN_SCOPE', 'Session token is not permitted', 403)
            try:
                claims = tokens.verify(base64.urlsafe_b64decode(self.server.service.config['session_secret']),
                    authorization[7:], collection=None if config_read else identifier(parts[3]),
                    scope=None if config_read else {'enrollments': 'enroll', 'recognitions': 'recognize'}[parts[4]],
                    now=self.server.service.clock())
            except tokens.TokenError as error:
                code = 'TOKEN_SCOPE' if error.reason in ('scope', 'collection') else 'TOKEN_EXPIRED' if error.reason == 'expired' else 'TOKEN_INVALID'
                raise FaceError(code, 'Session token is not permitted', 403 if code == 'TOKEN_SCOPE' else 401) from None
        origin = self.headers.get('Origin')
        if origin:
            parsed = urlsplit(origin)
            host = self.headers.get('Host', '')
            local_names = ('localhost', '127.0.0.1', '[::1]', self.server.service.config['host'])
            allowed = {name + ':' + str(self.server.server_port) for name in local_names}
            explicitly_allowed = origin in self.server.service.config.get('allowed_origins', [])
            local_origin = parsed.netloc == host and host in allowed and parsed.scheme in ('http', 'https') and not parsed.path
            if not (explicitly_allowed or local_origin):
                raise FaceError('ORIGIN_REJECTED', 'Use the same-origin face service', 403)
        return claims

    def read_json(self):
        if self.headers.get('Transfer-Encoding'):
            raise FaceError('INVALID_BODY', 'Chunked request bodies are not supported')
        if self.headers.get_content_type() != 'application/json':
            raise FaceError('INVALID_CONTENT_TYPE', 'Use application/json', 415)
        try:
            length = int(self.headers.get('Content-Length', ''))
        except ValueError:
            raise FaceError('INVALID_BODY', 'A valid Content-Length is required', 411)
        if length < 1 or length > MAX_BODY:
            raise FaceError('BODY_LIMIT', 'JSON body must be between 1 byte and 128 KiB', 413)
        try:
            raw = self.rfile.read(length)
            if len(raw) != length:
                raise ValueError('Incomplete request')
            result = json.loads(raw, parse_constant=reject_constant, parse_float=finite_float, object_pairs_hook=strict_object)
            if not isinstance(result, dict):
                raise ValueError('Object required')
            return result
        except (ValueError, UnicodeError, RecursionError):
            raise FaceError('INVALID_JSON', 'A valid finite JSON object is required')

    def route(self):
        path = unquote(urlsplit(self.path).path)
        if '..' in path.split('/') or '\\' in path or '\x00' in path:
            raise FaceError('NOT_FOUND', 'Route not found', 404)
        service = self.server.service
        if self.command == 'GET' and path == '/health':
            self.respond(dict(status='ok', api_version='1', storage='sqlite', launcher=self.server.launcher))
            return
        if path.startswith('/api/'):
            if self.command == 'OPTIONS':
                if self.headers.get('Origin') not in service.config.get('allowed_origins', []):
                    raise FaceError('ORIGIN_REJECTED', 'Use an allowed browser origin', 403)
                self.send_response(204)
                self.headers_safe('application/json; charset=utf-8', 0)
                return
            parts = path.strip('/').split('/')
            claims = self.authorize(parts)
            if self.command == 'POST' and parts == ['api', 'v1', 'session-tokens']:
                body = self.read_json()
                if set(body) - {'collection_id', 'scope', 'ttl', 'person_id'}:
                    raise FaceError('INVALID_BODY', 'Invalid session token request')
                collection = identifier(body.get('collection_id'))
                subject = identifier(body['person_id'], 'Person ID') if 'person_id' in body else None
                now = service.clock()
                try:
                    token = tokens.issue(base64.urlsafe_b64decode(service.config['session_secret']), collection,
                        body.get('scope'), body.get('ttl', 300), subject, now=now)
                except ValueError:
                    raise FaceError('INVALID_BODY', 'Invalid session token request') from None
                with service.repository.transaction() as db:
                    service.collection(db, collection)
                self.respond(dict(token=token, expires_at=int(now) + body.get('ttl', 300)))
                return
            if self.command == 'GET' and parts == ['api', 'v1', 'config']:
                self.respond(service.safe_config())
                return
            if parts[:3] == ['api', 'v1', 'collections']:
                if len(parts) == 3:
                    if self.command == 'GET':
                        self.respond(service.list_collections())
                        return
                    if self.command == 'POST':
                        body = self.read_json()
                        self.respond(service.mutate(identifier(body.get('id')), 'collection', body))
                        return
                if len(parts) >= 5:
                    collection, resource = identifier(parts[3]), parts[4]
                    if self.command == 'GET' and len(parts) == 5:
                        if resource == 'people':
                            self.respond(service.list_people(collection))
                            return
                        if resource == 'events':
                            self.respond(service.events(collection))
                            return
                    actions = {'people': 'person', 'enrollments': 'enroll', 'recognitions': 'recognize', 'observations': 'observe'}
                    if self.command == 'POST' and len(parts) == 5 and resource in actions:
                        body = self.read_json()
                        if claims and claims.subject is not None and resource == 'enrollments' and body.get('person_id') != claims.subject:
                            raise FaceError('TOKEN_SCOPE', 'Session token is not permitted', 403)
                        if claims and claims.subject is not None and resource == 'recognitions':
                            if 'eligible_ids' not in body:
                                body['eligible_ids'] = [claims.subject]
                            elif body['eligible_ids'] != [claims.subject]:
                                raise FaceError('TOKEN_SCOPE', 'Session token is not permitted', 403)
                        self.respond(service.mutate(collection, actions[resource], body))
                        return
                    if self.command == 'DELETE' and len(parts) == 7 and resource == 'people' and parts[6] == 'face':
                        self.respond(service.mutate(collection, 'delete', self.read_json(), identifier(parts[5])))
                        return
            raise FaceError('NOT_FOUND', 'API route not found', 404)
        if self.command == 'GET' and path in self.server.assets:
            file = self.server.assets[path]
            if file.is_symlink():
                raise FaceError('NOT_FOUND', 'File not found', 404)
            content = file.read_bytes()
            mime = {'.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.mjs': 'text/javascript',
                '.json': 'application/json', '.wasm': 'application/wasm'}.get(file.suffix, 'application/octet-stream')
            self.send_response(200)
            self.headers_safe(mime, len(content))
            self.wfile.write(content)
            return
        raise FaceError('NOT_FOUND', 'Route not found', 404)

    def dispatch(self):
        request_id = uuid.uuid4().hex
        started = time.monotonic()
        self._response_status = None
        disconnected = False
        server_error = False
        try:
            self.route()
        except FaceError as error:
            self.respond({}, error.status, error)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True
            disconnected = True
        except sqlite3.OperationalError:
            server_error = True
            self.respond({}, 503, FaceError('STORAGE_BUSY', 'Storage is temporarily unavailable; retry with the same request key', 503))
        except Exception:
            server_error = True
            self.respond({}, 500, FaceError('SERVICE_UNAVAILABLE', 'Face operation unavailable; check private configuration and storage', 500))
        finally:
            status = self._response_status
            outcome = ('server_error' if server_error else 'disconnected' if disconnected or status is None
                       else 'server_error' if status >= 500
                       else 'client_error' if status >= 400 else 'success')
            duration = min(3600000, max(0, int((time.monotonic() - started) * 1000)))
            LOGGER.log(logging.ERROR if outcome == 'server_error' else logging.INFO, json.dumps({
                'request_id': request_id, 'outcome': outcome, 'status': status, 'duration_ms': duration,
            }))

    do_GET = do_POST = do_DELETE = do_OPTIONS = dispatch
