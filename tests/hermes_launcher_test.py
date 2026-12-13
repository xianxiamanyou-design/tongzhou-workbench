import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


class HermesLauncherTest(unittest.TestCase):
    def test_isolated_runpy_can_import_platform_siblings(self):
        source = pathlib.Path(__file__).resolve().parents[1] / 'apps/worker/src/hermes_bridge.py'
        # Reproduce the new official launcher's missing script-directory entry,
        # without importing Hermes, its credentials, or any model runtime.
        code = "import pathlib; p=pathlib.Path(%r); exec(p.read_text(encoding='utf-8').split('EFFORTS =')[0], {'__file__':str(p)})" % str(source)
        env = os.environ.copy()
        env.pop('RELAY_HERMES_ROOT', None)
        env.pop('RELAY_HERMES_INTERPRETER_READY', None)
        with tempfile.TemporaryDirectory() as directory:
            result = subprocess.run([sys.executable, '-I', '-B', '-c', code], cwd=directory, env=env, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        with self.subTest('official interpreter restart does not write source caches'):
            with tempfile.TemporaryDirectory() as directory:
                base = pathlib.Path(directory).resolve()
                home = base / 'home'
                root = base / 'official-hermes'
                launcher = root / '.hermes/bin/hermes'
                launcher.parent.mkdir(parents=True)
                launcher.write_text('synthetic official runtime query', encoding='utf-8')
                (root / 'pm').mkdir()
                (root / 'pm/environments.py').touch()
                selected = home / '.hermes/tools/python-fixture'
                selected.parent.mkdir(parents=True)
                selected.touch()
                adapters = base / 'platform-adapters'
                adapters.mkdir()
                for name in ('hermes_models.py', 'hermes_outcome.py'):
                    shutil.copyfile(source.parent / name, adapters / name)
                probe = adapters / 'hermes_bridge.py'
                # Execute the real startup prefix, stopping before Hermes imports.
                # The replacement interpreter below runs a genuine isolated Python
                # child, even on Windows where the synthetic locator is not an exe.
                probe.write_text(source.read_text(encoding='utf-8').split('EFFORTS =')[0] +
                                 "print(json.dumps({'isolated': sys.flags.isolated, 'noCache': sys.dont_write_bytecode}))\n",
                                 encoding='utf-8')
                real_run = subprocess.run
                restart_results = []

                def official_runtime_query(command, **options):
                    self.assertEqual(command, [str(launcher), '--print-runtime-command'])
                    return subprocess.CompletedProcess(command, 0, json.dumps([str(selected)]), '')

                def restart(interpreter, argv):
                    self.assertEqual(interpreter, str(selected.resolve()))
                    self.assertEqual(argv[0], interpreter)
                    self.assertIn('-B', argv[1:])
                    result = real_run([sys.executable, *argv[1:]], cwd=base,
                                      env=os.environ.copy(), capture_output=True, text=True, timeout=10)
                    restart_results.append(result)
                    # os.execv never returns to the original process.
                    raise SystemExit(result.returncode)

                env = {'HOME': str(home), 'USERPROFILE': str(home),
                       'RELAY_HERMES_ROOT': str(root)}
                with patch.dict(os.environ, env), patch('subprocess.run', official_runtime_query), \
                        patch('os.execv', restart):
                    os.environ.pop('RELAY_HERMES_INTERPRETER_READY', None)
                    os.environ.pop('PYTHONDONTWRITEBYTECODE', None)
                    with self.assertRaises(SystemExit) as exited:
                        exec(probe.read_text(encoding='utf-8'), {'__file__': str(probe)})
                self.assertEqual(exited.exception.code, 0)
                self.assertEqual(len(restart_results), 1)
                result = restart_results[0]
                self.assertEqual(result.returncode, 0, result.stderr)
                # Do not rely on an inherited environment flag: the explicit -B
                # must survive the official interpreter transfer.
                self.assertEqual(json.loads(result.stdout), {'isolated': 1, 'noCache': True})
                self.assertEqual(list(adapters.rglob('__pycache__')), [])
                self.assertEqual(list(adapters.rglob('*.pyc')), [])
