"""Public-client SIWC flow. Credentials stay in owner-only backend storage."""
import base64
import hashlib
import json
import os
import secrets
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx
import jwt
from filelock import FileLock

ISSUER = 'https://auth.openai.com'
RESOURCE = 'https://api.openai.com/v1'
TOKEN_URL = ISSUER + '/api/accounts/oauth/token'
PLAN_SCOPE = 'chatgpt.tokens.use.direct'
USAGE_URL = 'https://chatgpt.com/settings/usage'


class ChatGPTError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def require_local(request):
    """Block LAN access, DNS rebinding and browser cross-origin credential use."""
    from fastapi import HTTPException
    local_hosts = ('localhost', '127.0.0.1', '::1', 'testserver')
    if not request.client or request.client.host not in ('127.0.0.1', '::1', 'testclient'):
        raise HTTPException(403, 'ChatGPT hanya tersedia di komputer lokal.')
    if request.url.hostname not in local_hosts:
        raise HTTPException(403, 'Host lokal diperlukan.')
    origin = request.headers.get('origin')
    if origin:
        parsed = urlsplit(origin)
        if parsed.scheme not in ('http', 'https') or parsed.hostname not in local_hosts[:-1]:
            raise HTTPException(403, 'Origin tidak diizinkan.')
    if request.headers.get('sec-fetch-site') == 'cross-site':
        raise HTTPException(403, 'Permintaan lintas situs tidak diizinkan.')


class ChatGPTAuth:
    def __init__(self, directory=None):
        data_root = os.environ.get('CLIPDONS_DATA_DIR', '').strip()
        default_dir = (
            Path(data_root).expanduser() / '.cliploop' / 'auth'
            if data_root
            else Path(__file__).resolve().parents[2] / '.cliploop' / 'auth'
        )
        self.directory = Path(directory or default_dir)
        self._attempt = None
        self._guard = threading.RLock()
        self._jwks = jwt.PyJWKClient(ISSUER + '/.well-known/jwks.json', lifespan=300, timeout=15)

    def _lock(self):
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.directory, 0o700)
        return FileLock(self.directory / 'session.lock', mode=0o600, timeout=30)

    def _read(self):
        path = self.directory / 'accounts.json'
        if not path.exists():
            return {'accounts': {}, 'active': None}
        return json.loads(path.read_text())

    def _write(self, name, value):
        descriptor, temporary = tempfile.mkstemp(dir=self.directory, prefix='.pending-')
        try:
            with os.fdopen(descriptor, 'w') as handle:
                os.chmod(temporary, 0o600)
                json.dump(value, handle)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, self.directory / name)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)

    def _host_id(self):
        path = self.directory / 'host.json'
        if path.exists():
            return json.loads(path.read_text())['id']
        value = 'urn:uuid:' + str(uuid.uuid4())
        self._write('host.json', {'id': value})
        return value

    def status(self):
        with self._lock():
            store = self._read()
        account = store['accounts'].get(store.get('active')) or {}
        with self._guard:
            attempt = self._attempt
            pending = bool(attempt and attempt['expires'] > time.time() and not attempt.get('finished'))
            error = attempt.get('error') if attempt else None
        return {
            'connected': bool(account.get('access_token')),
            'plan_enabled': bool(account.get('access_token') and PLAN_SCOPE in account.get('scopes', [])),
            'account_id': store.get('active'), 'email': account.get('email'),
            'accounts': [{'id': key, 'email': value.get('email'), 'label': f"{value.get('email') or 'ChatGPT'} · {key[:6]}",
                          'connected': bool(value.get('access_token'))} for key, value in store['accounts'].items()],
            'pending': pending, 'error': error, 'usage_url': USAGE_URL,
        }

    def start(self, account_id=None, new_account=False):
        with self._guard:
            if self._attempt and not self._attempt.get('finished') and self._attempt['expires'] > time.time():
                raise ChatGPTError('Login masih berjalan. Selesaikan atau batalkan terlebih dahulu.', 409)
            with self._lock():
                store = self._read()
                selected = store['accounts'].get(account_id) if account_id else None
                if account_id and not selected:
                    raise ChatGPTError('Akun tidak ditemukan.')
                host_id = self._host_id()
            previous = self._attempt or {}
            retry_client = previous.get('client_id') if not account_id and not new_account and previous.get('error') and not previous.get('selected') else None
            attempt = {
                'state': secrets.token_urlsafe(32), 'nonce': secrets.token_urlsafe(32),
                'verifier': secrets.token_urlsafe(64), 'expires': time.time() + 600,
                'selected': selected, 'finished': False, 'consumed': False,
                'client_id': selected['client_id'] if selected else retry_client,
            }
            manager = self

            class Callback(BaseHTTPRequestHandler):
                def log_message(self, *args):
                    pass  # Never log OAuth codes, hints or tokens.

                def do_GET(self):
                    parsed = urlsplit(self.path)
                    if parsed.path != '/auth/callback':
                        self.send_error(404)
                        return
                    try:
                        manager.complete(attempt, parse_qs(parsed.query))
                        text = 'ClipLoop: ChatGPT berhasil dihubungkan. Tutup tab ini dan kembali ke ClipLoop.'
                        status = 200
                    except ChatGPTError as exc:
                        text, status = str(exc), exc.status
                    except Exception:
                        text, status = 'Login gagal. Kembali ke ClipLoop dan coba lagi.', 400
                        with manager._guard:
                            attempt.update(finished=True, error=text)
                    self.send_response(status)
                    self.send_header('Content-Type', 'text/plain; charset=utf-8')
                    self.send_header('Cache-Control', 'no-store')
                    self.send_header('Referrer-Policy', 'no-referrer')
                    self.send_header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
                    self.end_headers()
                    self.wfile.write(text.encode())

            server = ThreadingHTTPServer(('127.0.0.1', 0), Callback)
            server.daemon_threads = True
            attempt['redirect_uri'] = f'http://127.0.0.1:{server.server_port}/auth/callback'
            attempt['server'] = server
            self._attempt = attempt
            threading.Thread(target=server.serve_forever, daemon=True).start()

            def expire():
                with self._guard:
                    if not attempt['finished']:
                        attempt.update(finished=True, error='Login kedaluwarsa. Silakan coba lagi.')
                server.shutdown()
                server.server_close()

            timer = threading.Timer(600, expire)
            timer.daemon = True
            attempt['timer'] = timer
            timer.start()
            challenge = base64.urlsafe_b64encode(hashlib.sha256(attempt['verifier'].encode()).digest()).decode().rstrip('=')
            params = {
                'client_id': attempt['client_id'] or 'dynamic_agent_client',
                'ext_agent_host_id': host_id, 'response_type': 'code',
                'redirect_uri': attempt['redirect_uri'],
                'scope': 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
                'resource': RESOURCE, 'state': attempt['state'], 'nonce': attempt['nonce'],
                'code_challenge_method': 'S256', 'code_challenge': challenge,
            }
            if not attempt['client_id']:
                params['agent_name_hint'] = 'ClipLoop'
            elif selected and selected.get('email'):
                params['login_hint'] = selected['email']
            # No ID-token URL hint: account selector is safer for shared computers.
            return {'url': ISSUER + '/api/accounts/authorize?' + urlencode(params)}

    def _verify(self, token, client_id, nonce=None):
        try:
            key = self._jwks.get_signing_key_from_jwt(token)
            claims = jwt.decode(token, key.key, algorithms=['RS256'], issuer=ISSUER,
                                audience=client_id, leeway=5,
                                options={'require': ['sub', 'exp', 'iat', 'iss', 'aud']})
            if not isinstance(claims['sub'], str) or not claims['sub']:
                raise ValueError('subject')
            if nonce is not None and not secrets.compare_digest(str(claims.get('nonce', '')), nonce):
                raise ValueError('nonce')
            return claims
        except Exception:
            raise ChatGPTError('Identitas OpenAI tidak dapat diverifikasi. Silakan login ulang.', 401) from None

    def _token_request(self, form):
        try:
            response = httpx.post(TOKEN_URL, data=form, timeout=30, follow_redirects=False)
            if response.status_code != 200:
                raise ChatGPTError('Sesi ChatGPT tidak dapat diperbarui. Silakan login ulang.', 401)
            return response.json()
        except httpx.HTTPError:
            raise ChatGPTError('Tidak dapat terhubung ke OpenAI. Periksa koneksi dan coba lagi.', 503) from None

    @staticmethod
    def _credentials(tokens, old=None):
        old = old or {}
        if not tokens.get('access_token') or tokens.get('token_type', '').lower() != 'bearer':
            raise ChatGPTError('Respons token OpenAI tidak valid.', 401)
        return {
            'access_token': tokens['access_token'],
            'refresh_token': tokens.get('refresh_token') or old.get('refresh_token'),
            'id_token': tokens.get('id_token') or old.get('id_token'),
            'token_type': 'Bearer', 'expires_at': time.time() + float(tokens['expires_in']),
            'scopes': tokens['scope'].split() if 'scope' in tokens else old.get('scopes', []),
        }

    def complete(self, attempt, query):
        def field(name):
            values = query.get(name, [])
            if len(values) > 1:
                raise ChatGPTError('Callback login tidak valid.')
            return values[0] if values else ''

        with self._guard:
            if attempt is not self._attempt or attempt['consumed'] or attempt['finished'] or attempt['expires'] <= time.time():
                raise ChatGPTError('Login sudah selesai atau kedaluwarsa.')
            if not secrets.compare_digest(field('state'), attempt['state']):
                raise ChatGPTError('State login tidak cocok.')
            attempt['consumed'] = True
        try:
            if field('error'):
                raise ChatGPTError('Izin ChatGPT dibatalkan. Silakan coba lagi.')
            selected = attempt['selected']
            client_id = field('client_id') or attempt['client_id'] or ''
            if not client_id or client_id == 'dynamic_agent_client' or (attempt['client_id'] and attempt['client_id'] != client_id):
                raise ChatGPTError('Registrasi ChatGPT tidak cocok atau belum lengkap.')
            # Retain an issued registration after invalid_grant/network errors;
            # a retry always gets a fresh code, verifier, state and nonce.
            attempt['client_id'] = client_id
            if not field('code'):
                raise ChatGPTError('Kode login tidak tersedia.')
            tokens = self._token_request({'grant_type': 'authorization_code', 'client_id': client_id,
                                          'code': field('code'), 'code_verifier': attempt['verifier'],
                                          'redirect_uri': attempt['redirect_uri'], 'resource': RESOURCE})
            identity = self._verify(tokens.get('id_token', ''), client_id, attempt['nonce'])
            if selected and identity['sub'] != selected['subject']:
                raise ChatGPTError('Akun berbeda dari akun yang dipilih. Tambahkan sebagai akun baru.', 401)
            record = self._credentials(tokens)
            record.update(client_id=client_id, subject=identity['sub'], issuer=ISSUER, email=identity.get('email'))
            account_id = hashlib.sha256(f"{ISSUER}|{client_id}|{identity['sub']}".encode()).hexdigest()[:24]
            with self._guard:
                if attempt is not self._attempt or attempt['finished']:
                    raise ChatGPTError('Login telah dibatalkan.')
                with self._lock():
                    store = self._read()
                    store['accounts'][account_id] = record
                    store['active'] = account_id
                    self._write('accounts.json', store)
                attempt['finished'] = True
        except ChatGPTError as exc:
            with self._guard:
                attempt.update(finished=True, error=str(exc))
            raise
        finally:
            self._stop_listener(attempt)

    @staticmethod
    def _stop_listener(attempt):
        attempt['timer'].cancel()
        server = attempt['server']
        def stop():
            server.shutdown()
            server.server_close()
        threading.Thread(target=stop, daemon=True).start()

    def cancel(self):
        with self._guard:
            if self._attempt:
                self._attempt.update(finished=True, error=None)
                self._stop_listener(self._attempt)

    def select(self, account_id):
        with self._lock():
            store = self._read()
            if account_id not in store['accounts']:
                raise ChatGPTError('Akun tidak ditemukan.')
            store['active'] = account_id
            self._write('accounts.json', store)
        return self.status()

    def access_token(self, account_id):
        # Serializes rotating refresh tokens across threads and backend processes.
        with self._lock():
            store = self._read()
            record = store['accounts'].get(account_id) or {}
            if not record.get('access_token'):
                raise ChatGPTError('Hubungkan akun ChatGPT terlebih dahulu.', 401)
            if PLAN_SCOPE not in record.get('scopes', []):
                raise ChatGPTError('Izin penggunaan paket ChatGPT belum diberikan. Hubungkan ulang akun.', 403)
            if record['expires_at'] <= time.time() + 60:
                if not record.get('refresh_token'):
                    raise ChatGPTError('Sesi ChatGPT kedaluwarsa. Silakan login ulang.', 401)
                tokens = self._token_request({'grant_type': 'refresh_token', 'client_id': record['client_id'],
                                              'refresh_token': record['refresh_token'], 'resource': RESOURCE})
                if tokens.get('id_token'):
                    identity = self._verify(tokens['id_token'], record['client_id'])
                    if identity['sub'] != record['subject']:
                        raise ChatGPTError('Identitas sesi ChatGPT berubah. Login ulang.', 401)
                record.update(self._credentials(tokens, record))
                self._write('accounts.json', store)
                if PLAN_SCOPE not in record['scopes']:
                    raise ChatGPTError('Izin paket ChatGPT telah dicabut.', 403)
            return record['access_token']

    def logout(self):
        self.cancel()
        confirmed = True
        with self._lock():
            store = self._read()
            record = store['accounts'].get(store.get('active')) or {}
            if record.get('refresh_token'):
                confirmed = False
                try:
                    discovery = httpx.get(ISSUER + '/.well-known/openid-configuration', timeout=15).json()
                    endpoint = discovery['revocation_endpoint']
                    if urlsplit(endpoint).scheme != 'https' or urlsplit(endpoint).hostname != 'auth.openai.com':
                        raise ValueError('Untrusted endpoint')
                    for pause in (0, 1, 2):
                        time.sleep(pause)
                        response = httpx.post(endpoint, data={'token': record['refresh_token'],
                                              'token_type_hint': 'refresh_token', 'client_id': record['client_id']}, timeout=15)
                        confirmed = response.status_code == 200
                        if confirmed or response.status_code < 500:
                            break
                except (httpx.HTTPError, ValueError, KeyError):
                    pass
            for key in ('access_token', 'refresh_token', 'id_token', 'scopes', 'expires_at'):
                record.pop(key, None)
            self._write('accounts.json', store)
        return {'revoked': confirmed, 'message': None if confirmed else 'Sesi lokal telah dihapus. Pencabutan di OpenAI belum terkonfirmasi; putuskan akses melalui pengaturan ChatGPT.'}


chatgpt_auth = ChatGPTAuth()
