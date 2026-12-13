import ast
import os
import pathlib
import sys
import unittest
from unittest.mock import patch


SOURCE = pathlib.Path(__file__).resolve().parents[1] / 'apps/worker/src/hermes_bridge.py'
# Execute the actual adapter's stdlib-only helper, without importing a model,
# loading the personal Hermes configuration or reading its credentials.
NODE = next(node for node in ast.parse(SOURCE.read_text(encoding='utf-8')).body
            if isinstance(node, ast.FunctionDef) and node.name == 'inherit_system_proxy')
SCOPE = {'os': os, 'sys': sys}
exec(compile(ast.Module(body=[NODE], type_ignores=[]), str(SOURCE), 'exec'), SCOPE)
inherit_system_proxy = SCOPE['inherit_system_proxy']


class HermesProxyTest(unittest.TestCase):
    def run_with_proxy(self, proxy, *, platform='darwin', env=None, bypass=False):
        with patch.dict(os.environ, env or {}, clear=True), patch.object(sys, 'platform', platform), \
                patch('urllib.request.getproxies', return_value={'https': proxy}) as discover, \
                patch('urllib.request.proxy_bypass', return_value=bypass):
            result = inherit_system_proxy()
            return result, dict(os.environ), discover.call_count

    def test_inherits_only_existing_local_proxy_and_is_idempotent(self):
        for proxy in ('http://127.0.0.1:7897', 'http://[::1]:7897', 'http://localhost:7897/'):
            with self.subTest(proxy=proxy):
                result, env, calls = self.run_with_proxy(proxy)
                self.assertTrue(result)
                self.assertEqual(env, {'HTTPS_PROXY': proxy})
                self.assertEqual(calls, 1)
                result, again, calls = self.run_with_proxy('http://127.0.0.1:8888', env=env)
                self.assertFalse(result)
                self.assertEqual(again, env)
                self.assertEqual(calls, 0)

    def test_preserves_every_explicit_proxy_setting(self):
        for key in ('HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy'):
            with self.subTest(key=key):
                original = {key: 'http://operator.example:3128', 'NO_PROXY': 'private.example'}
                result, env, calls = self.run_with_proxy('http://127.0.0.1:7897', env=original)
                self.assertFalse(result)
                self.assertEqual(env, original)
                self.assertEqual(calls, 0)

    def test_mac_and_operator_bypass_rules_win(self):
        original = {'NO_PROXY': '*', 'no_proxy': '.chatgpt.com'}
        result, env, calls = self.run_with_proxy('http://127.0.0.1:7897', env=original, bypass=True)
        self.assertFalse(result)
        self.assertEqual(env, original)
        self.assertEqual(calls, 0)

    def test_does_not_inherit_remote_credentials_pac_or_malformed_proxy(self):
        for value in ('http://proxy.example:3128', 'http://127.0.0.1:7897@evil.example',
                      'http://user:password@127.0.0.1:7897', 'http://127.0.0.1:7897/path',
                      'http://127.0.0.1:7897?token=x', 'http://127.0.0.1:7897#fragment',
                      'http://127.0.0.1:0', 'http://127.0.0.1:65536',
                      'http://127.0.0.1:invalid', 'socks5://127.0.0.1:7897', '', 'file:///proxy.pac'):
            with self.subTest(proxy=value):
                result, env, _ = self.run_with_proxy(value)
                self.assertFalse(result)
                self.assertEqual(env, {})

    def test_other_systems_do_not_probe_or_change_proxy(self):
        for platform in ('win32', 'linux'):
            result, env, calls = self.run_with_proxy('http://127.0.0.1:7897', platform=platform)
            self.assertFalse(result)
            self.assertEqual(env, {})
            self.assertEqual(calls, 0)

    def test_failed_system_query_does_not_change_environment(self):
        with patch.dict(os.environ, {}, clear=True), patch.object(sys, 'platform', 'darwin'), \
                patch('urllib.request.proxy_bypass', side_effect=OSError('unavailable')):
            self.assertFalse(inherit_system_proxy())
            self.assertEqual(dict(os.environ), {})


if __name__ == '__main__':
    unittest.main()
