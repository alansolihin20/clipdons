import base64
import hashlib
import json
import os
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import HTTPException
from starlette.requests import Request

from backend.services.chatgpt_auth import ChatGPTAuth, ChatGPTError, ISSUER, PLAN_SCOPE, require_local


class AuthTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.auth = ChatGPTAuth(self.temporary.name)
        self.auth._jwks = SimpleNamespace(get_signing_key_from_jwt=lambda _: SimpleNamespace(key=self.key.public_key()))
        server = patch('backend.services.chatgpt_auth.ThreadingHTTPServer').start()
        server.return_value.server_port = 1455
        patch('backend.services.chatgpt_auth.threading.Timer').start()
        self.addCleanup(patch.stopall)
        self.addCleanup(self.auth.cancel)

    def token(self, expected_nonce, **changes):
        claims = {'iss': ISSUER, 'sub': 'verified-user', 'aud': 'oaiapp_test',
                  'exp': time.time() + 3600, 'iat': time.time(), 'nonce': expected_nonce, 'email': 'test@example.com'}
        return jwt.encode(claims | changes, self.key, algorithm='RS256')

    def start(self, account_id=None):
        return parse_qs(urlsplit(self.auth.start(account_id)['url']).query)

    def connect(self, scope=PLAN_SCOPE):
        params = self.start()
        tokens = {'access_token': 'access-private', 'refresh_token': 'refresh-private',
                  'id_token': self.token(params['nonce'][0]), 'expires_in': 3600, 'token_type': 'Bearer', 'scope': scope}
        with patch.object(self.auth, '_token_request', return_value=tokens) as exchange:
            self.auth.complete(self.auth._attempt, {'state': params['state'], 'code': ['code-private'], 'client_id': ['oaiapp_test']})
        return self.auth.status()['account_id'], exchange

    def test_pkce_host_persistence_and_exact_redirect_exchange(self):
        params = self.start()
        self.assertEqual(params['client_id'], ['dynamic_agent_client'])
        self.assertEqual(params['agent_name_hint'], ['ClipLoop'])
        self.assertEqual(params['redirect_uri'], ['http://127.0.0.1:1455/auth/callback'])
        expected = base64.urlsafe_b64encode(hashlib.sha256(self.auth._attempt['verifier'].encode()).digest()).decode().rstrip('=')
        self.assertEqual(params['code_challenge'], [expected])
        self.auth.cancel()
        next_params = self.start()
        self.assertEqual(params['ext_agent_host_id'], next_params['ext_agent_host_id'])
        self.assertNotEqual(params['state'], next_params['state'])

    def test_bad_state_never_exchanges_and_valid_callback_is_single_use(self):
        self.start()
        with patch.object(self.auth, '_token_request') as exchange:
            with self.assertRaises(ChatGPTError):
                self.auth.complete(self.auth._attempt, {'state': ['invalid']})
            exchange.assert_not_called()
        self.auth.cancel()
        account_id, exchange = self.connect()
        form = exchange.call_args.args[0]
        self.assertEqual(form['client_id'], 'oaiapp_test')
        self.assertEqual(form['redirect_uri'], 'http://127.0.0.1:1455/auth/callback')
        self.assertNotIn('client_secret', form)
        with self.assertRaises(ChatGPTError):
            self.auth.complete(self.auth._attempt, {'state': [self.auth._attempt['state']]})
        self.assertEqual(self.auth.access_token(account_id), 'access-private')

    def test_id_token_requires_signature_nonce_issuer_audience_expiry(self):
        for changes in ({'iss': 'https://evil.test'}, {'aud': 'other'}, {'exp': time.time() - 100}, {'nonce': 'wrong'}):
            with self.subTest(changes=changes), self.assertRaises(ChatGPTError):
                self.auth._verify(self.token('nonce', **changes), 'oaiapp_test', 'nonce')
        attacker = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        forged = jwt.encode({'sub': 'x', 'iss': ISSUER, 'aud': 'oaiapp_test', 'iat': time.time(), 'exp': time.time()+60, 'nonce': 'nonce'}, attacker, algorithm='RS256')
        with self.assertRaises(ChatGPTError):
            self.auth._verify(forged, 'oaiapp_test', 'nonce')

    def test_failed_exchange_reuses_issued_client_with_fresh_authorization(self):
        params = self.start()
        with patch.object(self.auth, '_token_request', side_effect=ChatGPTError('invalid_grant', 401)):
            with self.assertRaises(ChatGPTError):
                self.auth.complete(self.auth._attempt, {'state': params['state'], 'code': ['expired-code'], 'client_id': ['oaiapp_test']})
        retry = self.start()
        self.assertEqual(retry['client_id'], ['oaiapp_test'])
        self.assertNotIn('agent_name_hint', retry)
        self.assertNotEqual(retry['state'], params['state'])
        self.assertNotEqual(retry['code_challenge'], params['code_challenge'])

    def test_scopes_from_token_response_not_callback_and_no_token_leaks(self):
        account_id, _ = self.connect(scope='openid email')
        status = self.auth.status()
        self.assertTrue(status['connected'])
        self.assertFalse(status['plan_enabled'])
        with self.assertRaises(ChatGPTError):
            self.auth.access_token(account_id)
        serialized = json.dumps(status)
        for private in ('access-private', 'refresh-private', 'id_token', 'code-private'):
            self.assertNotIn(private, serialized)
        self.assertEqual(os.stat(self.auth.directory / 'accounts.json').st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(self.auth.directory).st_mode & 0o777, 0o700)

    def test_returning_client_and_identity_mismatch_preserve_active_session(self):
        account_id, _ = self.connect()
        params = self.start(account_id)
        self.assertEqual(params['client_id'], ['oaiapp_test'])
        self.assertNotIn('agent_name_hint', params)
        tokens = {'id_token': self.token(params['nonce'][0], sub='someone-else')}
        with patch.object(self.auth, '_token_request', return_value=tokens):
            with self.assertRaises(ChatGPTError):
                self.auth.complete(self.auth._attempt, {'state': params['state'], 'code': ['code']})
        self.assertEqual(self.auth.access_token(account_id), 'access-private')

    def test_refresh_rotates_atomically_and_is_serialized(self):
        account_id, _ = self.connect()
        with self.auth._lock():
            store = self.auth._read()
            store['accounts'][account_id]['expires_at'] = 0
            self.auth._write('accounts.json', store)
        def refresh(form):
            time.sleep(0.02)
            self.assertEqual(form['client_id'], 'oaiapp_test')
            self.assertEqual(form['refresh_token'], 'refresh-private')
            return {'access_token': 'replacement', 'refresh_token': 'rotated', 'expires_in': 3600, 'token_type': 'Bearer'}
        with patch.object(self.auth, '_token_request', side_effect=refresh) as exchange, ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda _: self.auth.access_token(account_id), range(2)))
        self.assertEqual(results, ['replacement', 'replacement'])
        self.assertEqual(exchange.call_count, 1)
        self.assertEqual(self.auth._read()['accounts'][account_id]['refresh_token'], 'rotated')

    def test_logout_clears_tokens_but_retains_registration(self):
        account_id, _ = self.connect()
        with patch('backend.services.chatgpt_auth.httpx.get', return_value=SimpleNamespace(json=lambda: {'revocation_endpoint': ISSUER + '/revoke'})), patch('backend.services.chatgpt_auth.httpx.post', return_value=SimpleNamespace(status_code=200)) as revoke:
            self.assertTrue(self.auth.logout()['revoked'])
        self.assertEqual(revoke.call_args.kwargs['data']['token'], 'refresh-private')
        record = self.auth._read()['accounts'][account_id]
        self.assertEqual(record['client_id'], 'oaiapp_test')
        self.assertNotIn('refresh_token', record)
        self.assertFalse(self.auth.status()['connected'])

    def test_cross_origin_lan_and_rebinding_are_rejected(self):
        def req(client='127.0.0.1', host='localhost:8000', origin='http://localhost:5173'):
            return Request({'type': 'http', 'method': 'POST', 'scheme': 'http', 'path': '/', 'server': ('localhost', 8000),
                            'client': (client, 1234), 'headers': [(b'host', host.encode()), (b'origin', origin.encode())]})
        require_local(req())
        for request in (req(client='192.168.1.2'), req(host='evil.test'), req(origin='https://evil.test'), req(origin='null')):
            with self.assertRaises(HTTPException):
                require_local(request)
